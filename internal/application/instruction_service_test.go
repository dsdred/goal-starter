package application

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/storage"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// newInstructionFixture builds a minimal structurally-valid Definition for
// the service tests (the service enforces the ADR 029 validation contract;
// the fixtures below mutate it field by field).
func newInstructionFixture(name string) *storage.InstructionEntry {
	return &storage.InstructionEntry{
		Name:  name,
		Title: "Title " + name,
		Inputs: []domain.InstructionInput{
			{Name: "model_id", Type: domain.InstructionInputTypeString, Required: true},
		},
		Outputs: []domain.InstructionOutputField{
			{Name: "summary", Type: domain.InstructionInputTypeJSON},
		},
		Blocks: []domain.InstructionBlock{
			{ID: "in1", Type: domain.BlockTypeInput},
			{ID: "q1", Type: domain.BlockTypeQueryResources},
			{ID: "out1", Type: domain.BlockTypeOutput},
		},
		Edges: []domain.InstructionEdge{
			{From: "in1", To: "q1"},
			{From: "q1", To: "out1"},
		},
	}
}

func newInstructionServiceRepo(t *testing.T) (storage.Repository, string) {
	t.Helper()
	dir := t.TempDir()
	repo, err := storage.NewJSONRepository(dir + "/goal_repo.json")
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	return repo, dir
}

// A. Create: validation rejections, ratified defaults, uniqueness, audit.
func TestInstructionService_Create(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	sink := &captureAudit{}
	svc := NewInstructionService(repo).WithAudit(sink)

	// Validation rejections are bounded 400s carrying the reason token.
	bad := []struct {
		name   string
		mutate func(e *storage.InstructionEntry)
		token  string
	}{
		{"invalid name", func(e *storage.InstructionEntry) { e.Name = "Bad Name" }, "invalid_name"},
		{"missing title", func(e *storage.InstructionEntry) { e.Title = "" }, "invalid_title"},
		{"unknown block type", func(e *storage.InstructionEntry) { e.Blocks[0].Type = "goalm.wait.ready" }, "unknown_block_type"},
		{"cycle", func(e *storage.InstructionEntry) {
			e.Edges = append(e.Edges, domain.InstructionEdge{From: "q1", To: "in1"})
		}, "cycle_detected"},
		{"bad execution", func(e *storage.InstructionEntry) { e.Execution.TimeoutSeconds = 99999 }, "invalid_execution_bounds"},
	}
	for _, tc := range bad {
		t.Run(tc.name, func(t *testing.T) {
			e := newInstructionFixture("x_" + tc.name)
			e.Name = "valid_name"
			e.Title = "ok"
			tc.mutate(e)
			err := svc.CreateInstruction(cmdCtx, e)
			assertCode(t, err, apierrors.CodeBadRequest)
			if !strings.Contains(err.Error(), tc.token) {
				t.Fatalf("error = %q, want token %q", err.Error(), tc.token)
			}
		})
	}
	if n := len(sink.byName("instruction.create")); n != 0 {
		t.Fatalf("failed creates must not audit, got %d events", n)
	}

	// Happy path: defaults are ratified (revision 1, format 1, execution
	// 30/128, agent_visible false), the audit carries id+name only.
	e := newInstructionFixture("check_resources")
	if err := svc.CreateInstruction(cmdCtx, e); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	if e.Revision != 1 {
		t.Fatalf("create Revision = %d, want 1", e.Revision)
	}
	if e.FormatVersion != domain.InstructionFormatVersionCurrent {
		t.Fatalf("create FormatVersion = %d, want %d", e.FormatVersion, domain.InstructionFormatVersionCurrent)
	}
	if e.Execution.TimeoutSeconds != domain.InstructionTimeoutDefault || e.Execution.MaxSteps != domain.InstructionMaxStepsDefault {
		t.Fatalf("create did not apply execution defaults: %+v", e.Execution)
	}
	if e.AgentVisible {
		t.Fatal("agent_visible must default to false")
	}
	created := sink.byName("instruction.create")
	if len(created) != 1 || created[0].detail["id"] != e.ID || created[0].detail["name"] != e.Name {
		t.Fatalf("instruction.create audit wrong: %+v", created)
	}
	for k := range created[0].detail {
		if k != "id" && k != "name" {
			t.Fatalf("audit detail must be identifier-only, got key %q", k)
		}
	}

	// Name uniqueness is exact and case-sensitive: a duplicate is a 409.
	dup := newInstructionFixture("dup")
	dup.Name = "check_resources"
	if err := svc.CreateInstruction(cmdCtx, dup); err == nil {
		t.Fatal("duplicate name must be rejected")
	} else {
		assertCode(t, err, apierrors.CodeConflict)
	}

	// A caller-supplied revision is ignored (F: the service owns it).
	e2 := newInstructionFixture("forced")
	e2.Revision = 99
	if err := svc.CreateInstruction(cmdCtx, e2); err != nil {
		t.Fatalf("CreateInstruction forced: %v", err)
	}
	if e2.Revision != 1 {
		t.Fatalf("caller-supplied revision not normalized: %d", e2.Revision)
	}
}

// B. Update: revision semantics (+1 per semantic change, computed from the
// STORED revision), layout is never touched by a semantic update, identity
// and created_at are preserved, no-op updates do not audit.
func TestInstructionService_Update(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	sink := &captureAudit{}
	svc := NewInstructionService(repo).WithAudit(sink)

	e := newInstructionFixture("upd")
	if err := svc.CreateInstruction(cmdCtx, e); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	createdID, createdAt := e.ID, e.CreatedAt

	// A semantic change bumps the revision by exactly +1 and audits with
	// changed-field names (never values) + the new revision.
	e.Title = "Renamed"
	e.Name = "upd_renamed" // rename is semantic (F)
	if err := svc.UpdateInstruction(cmdCtx, e); err != nil {
		t.Fatalf("UpdateInstruction: %v", err)
	}
	got, err := svc.GetInstruction(cmdCtx, createdID)
	if err != nil {
		t.Fatalf("GetInstruction: %v", err)
	}
	if got.Revision != 2 {
		t.Fatalf("revision after semantic update = %d, want 2", got.Revision)
	}
	if got.ID != createdID || !got.CreatedAt.Equal(createdAt) {
		t.Fatalf("update did not preserve identity: %+v", got)
	}
	updates := sink.byName("instruction.update")
	if len(updates) != 1 {
		t.Fatalf("instruction.update events = %d, want 1", len(updates))
	}
	if updates[0].detail["title"] != "changed" || updates[0].detail["name"] != "changed" || updates[0].detail["revision"] != "2" {
		t.Fatalf("update audit detail wrong: %+v", updates[0].detail)
	}
	if updates[0].detail["title"] == "Renamed" {
		t.Fatal("audit must carry field names, never values")
	}

	// A caller cannot set the revision arbitrarily: a semantic update from a
	// stale entry still bumps from the STORED revision.
	stale := got.Clone()
	stale.Revision = 100
	stale.Title = "From stale caller"
	if err := svc.UpdateInstruction(cmdCtx, stale); err != nil {
		t.Fatalf("UpdateInstruction stale: %v", err)
	}
	got2, _ := svc.GetInstruction(cmdCtx, createdID)
	if got2.Revision != 3 {
		t.Fatalf("revision from stale caller = %d, want 3 (stored+1)", got2.Revision)
	}

	// A semantic no-op does not bump and does not audit.
	noChange := got2.Clone()
	if err := svc.UpdateInstruction(cmdCtx, noChange); err != nil {
		t.Fatalf("UpdateInstruction no-op: %v", err)
	}
	got3, _ := svc.GetInstruction(cmdCtx, createdID)
	if got3.Revision != 3 {
		t.Fatalf("no-op update bumped revision to %d", got3.Revision)
	}
	if n := len(sink.byName("instruction.update")); n != 2 {
		t.Fatalf("no-op update must not audit, update events = %d", n)
	}

	// Update never touches the layout: a different layout in the incoming
	// entry is ignored (layout travels only through UpdateInstructionLayout).
	someLayout := &domain.InstructionLayout{Blocks: map[string]domain.InstructionBlockLayout{"in1": {X: 42, Y: 42}}}
	before, _ := svc.GetInstruction(cmdCtx, createdID)
	withLayout := before.Clone()
	withLayout.Title = "Title with ignored layout"
	withLayout.Layout = someLayout
	if err := svc.UpdateInstruction(cmdCtx, withLayout); err != nil {
		t.Fatalf("UpdateInstruction with layout: %v", err)
	}
	after, _ := svc.GetInstruction(cmdCtx, createdID)
	if after.Layout != nil {
		t.Fatalf("semantic update applied a layout: %+v", after.Layout)
	}
	if after.Revision != 4 {
		t.Fatalf("revision = %d, want 4", after.Revision)
	}
}

// C. UpdateInstructionLayout: the dedicated non-semantic path. It never
// bumps the revision, never validates content, and audits instruction.layout.
func TestInstructionService_UpdateLayout(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	sink := &captureAudit{}
	svc := NewInstructionService(repo).WithAudit(sink)

	e := newInstructionFixture("layout")
	if err := svc.CreateInstruction(cmdCtx, e); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	rev := e.Revision

	l := &domain.InstructionLayout{
		Blocks:   map[string]domain.InstructionBlockLayout{"in1": {X: 100, Y: 200}, "ghost": {X: 1, Y: 1}},
		Viewport: domain.InstructionViewport{Zoom: 2},
	}
	if err := svc.UpdateInstructionLayout(cmdCtx, e.ID, l); err != nil {
		t.Fatalf("UpdateInstructionLayout: %v", err)
	}
	got, _ := svc.GetInstruction(cmdCtx, e.ID)
	if got.Revision != rev {
		t.Fatalf("layout-only change bumped revision to %d", got.Revision)
	}
	if got.Layout == nil || got.Layout.Blocks["in1"].X != 100 || got.Layout.Viewport.Zoom != 2 {
		t.Fatalf("layout not stored: %+v", got.Layout)
	}
	// Stale/unknown layout keys are never validated (non-semantic, D-4):
	// "ghost" does not reference a block and the write succeeded.
	events := sink.byName("instruction.layout")
	if len(events) != 1 || events[0].detail["id"] != e.ID {
		t.Fatalf("instruction.layout audit wrong: %+v", events)
	}

	// A nil layout clears it; the revision still does not move.
	if err := svc.UpdateInstructionLayout(cmdCtx, e.ID, nil); err != nil {
		t.Fatalf("UpdateInstructionLayout nil: %v", err)
	}
	got2, _ := svc.GetInstruction(cmdCtx, e.ID)
	if got2.Layout != nil {
		t.Fatalf("nil layout must clear, got %+v", got2.Layout)
	}
	if got2.Revision != rev {
		t.Fatalf("layout clear bumped revision to %d", got2.Revision)
	}

	// Missing instruction is a bounded 404.
	assertCode(t, svc.UpdateInstructionLayout(cmdCtx, "nope", l), apierrors.CodeNotFound)
}

// D. Delete: bounded 404 on missing, hard delete without cascade, audit.
func TestInstructionService_Delete(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	sink := &captureAudit{}
	svc := NewInstructionService(repo).WithAudit(sink)

	assertCode(t, svc.DeleteInstruction(cmdCtx, "nope"), apierrors.CodeNotFound)
	if _, err := svc.GetInstruction(cmdCtx, "nope"); err != nil {
		assertCode(t, err, apierrors.CodeNotFound)
	}

	e := newInstructionFixture("del")
	if err := svc.CreateInstruction(cmdCtx, e); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	if err := svc.DeleteInstruction(cmdCtx, e.ID); err != nil {
		t.Fatalf("DeleteInstruction: %v", err)
	}
	if _, err := svc.GetInstruction(cmdCtx, e.ID); err != nil {
		assertCode(t, err, apierrors.CodeNotFound)
	}
	deletes := sink.byName("instruction.delete")
	if len(deletes) != 1 || deletes[0].detail["id"] != e.ID {
		t.Fatalf("instruction.delete audit wrong: %+v", deletes)
	}
}

// E. Aliasing through the service: mutating the entry passed to Create, or
// everything a Get returned, must never reach stored state.
func TestInstructionService_Aliasing(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	svc := NewInstructionService(repo)

	e := newInstructionFixture("alias")
	e.Blocks[2].Config = json.RawMessage(`{"fields":["summary"]}`)
	if err := svc.CreateInstruction(cmdCtx, e); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	e.Blocks[2].Config[12] = '9'
	e.Title = "MUTATED"

	got, _ := svc.GetInstruction(cmdCtx, e.ID)
	if got.Title != "Title alias" {
		t.Fatalf("create aliased through the service: %q", got.Title)
	}
	if string(got.Blocks[2].Config) != `{"fields":["summary"]}` {
		t.Fatalf("config aliased through the service: %s", got.Blocks[2].Config)
	}

	got.Title = "MUTATED-READ"
	again, _ := svc.GetInstruction(cmdCtx, e.ID)
	if again.Title != "Title alias" {
		t.Fatalf("read aliased into stored state: %q", again.Title)
	}
}

// F. List passes through deep copies.
func TestInstructionService_List(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	svc := NewInstructionService(repo)
	if err := svc.CreateInstruction(cmdCtx, newInstructionFixture("one")); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	list, err := svc.ListInstructions(cmdCtx)
	if err != nil || len(list) != 1 {
		t.Fatalf("ListInstructions = %d (%v), want 1", len(list), err)
	}
	list[0].Title = "MUTATED"
	again, _ := svc.ListInstructions(cmdCtx)
	if again[0].Title != "Title one" {
		t.Fatalf("list aliased into stored state: %q", again[0].Title)
	}
}
