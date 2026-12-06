package application

import (
	"context"
	"errors"
	"path/filepath"
	"sync"
	"testing"

	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

var cmdCtx = context.Background()

// captureAudit is a fail-open capturing AuditSink for the service tests.
type captureAudit struct {
	mu     sync.Mutex
	events []capturedAuditEvent
}

type capturedAuditEvent struct {
	event  string
	detail map[string]string
	actor  string
	ip     string
}

func (c *captureAudit) Log(ctx context.Context, event string, detail map[string]string) {
	actor, ip := audit.ActorIP(ctx)
	c.mu.Lock()
	defer c.mu.Unlock()
	d := make(map[string]string, len(detail))
	for k, v := range detail {
		d[k] = v
	}
	c.events = append(c.events, capturedAuditEvent{event: event, detail: d, actor: actor, ip: ip})
}

func (c *captureAudit) byName(name string) []capturedAuditEvent {
	c.mu.Lock()
	defer c.mu.Unlock()
	var out []capturedAuditEvent
	for _, e := range c.events {
		if e.event == name {
			out = append(out, e)
		}
	}
	return out
}

func (c *captureAudit) count() int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return len(c.events)
}

func (c *captureAudit) hasName(name string) bool {
	return len(c.byName(name)) > 0
}

// dropAudit represents a failing/unavailable audit sink (fail-open): it discards
// every event. The service must not let this affect a persisted operation.
type dropAudit struct{}

func (dropAudit) Log(context.Context, string, map[string]string) {}

type commandEnv struct {
	repo  storage.Repository
	svc   *CommandService
	audit *captureAudit
}

func newCommandEnv(t *testing.T) *commandEnv {
	t.Helper()
	repo, err := storage.NewJSONRepository(filepath.Join(t.TempDir(), "goal_repo.json"))
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	a := &captureAudit{}
	return &commandEnv{repo: repo, svc: NewCommandService(repo, nil, nil).WithAudit(a), audit: a}
}

func (e *commandEnv) addModel(t *testing.T, name string) string {
	t.Helper()
	m := &storage.ModelEntry{Name: name, RuntimeID: "rt-test"}
	if err := e.repo.CreateModel(m); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}
	return m.ID
}

func (e *commandEnv) addPipeline(t *testing.T, name string) string {
	t.Helper()
	p := &storage.PipelineEntry{Name: name}
	if err := e.repo.CreatePipeline(p); err != nil {
		t.Fatalf("CreatePipeline: %v", err)
	}
	return p.ID
}

// assertCode asserts err is a *apierrors.APIError with the exact code.
func assertCode(t *testing.T, err error, code apierrors.Code) {
	t.Helper()
	if err == nil {
		t.Fatalf("expected error code %q, got nil", code)
		return
	}
	var ae *apierrors.APIError
	if !errors.As(err, &ae) {
		t.Fatalf("expected *apierrors.APIError, got %T: %v", err, err)
	}
	if ae.Code != code {
		t.Fatalf("code = %q, want %q (msg=%s)", ae.Code, code, ae.Message)
	}
}

// A. Successful CRUD: create persists + mints an ID; get/list return it.
func TestCommandService_Create(t *testing.T) {
	e := newCommandEnv(t)
	mid := e.addModel(t, "Whisper")
	cmd := &storage.CommandEntry{Name: "Run Whisper", TargetType: "model", Action: "start", TargetID: mid}
	if err := e.svc.CreateCommand(cmdCtx, cmd); err != nil {
		t.Fatalf("Create: %v", err)
	}
	if cmd.ID == "" {
		t.Fatal("Create must mint a non-empty ID")
	}
	got, err := e.svc.GetCommand(cmdCtx, cmd.ID)
	if err != nil {
		t.Fatalf("Get: %v", err)
	}
	if got.Name != "Run Whisper" || got.TargetType != "model" || got.Action != "start" || got.TargetID != mid {
		t.Fatalf("Get mismatched: %+v", got)
	}
	list, err := e.svc.ListCommands(cmdCtx)
	if err != nil || len(list) != 1 || list[0].ID != cmd.ID {
		t.Fatalf("List = %d (%v), want 1 with the new id: %+v", len(list), err, list)
	}
}

// B. All six supported combinations are accepted.
func TestCommandService_SixSupportedCombos(t *testing.T) {
	e := newCommandEnv(t)
	mid := e.addModel(t, "M")
	pid := e.addPipeline(t, "P")
	combos := []struct {
		targetType, action, target string
	}{
		{"model", "start", mid}, {"model", "stop", mid}, {"model", "restart", mid},
		{"pipeline", "start", pid}, {"pipeline", "stop", pid}, {"pipeline", "restart", pid},
	}
	for _, c := range combos {
		cmd := &storage.CommandEntry{Name: "c", TargetType: c.targetType, Action: c.action, TargetID: c.target}
		if err := e.svc.CreateCommand(cmdCtx, cmd); err != nil {
			t.Fatalf("%s.%s create = %v, want success", c.targetType, c.action, err)
		}
	}
	if list, _ := e.svc.ListCommands(cmdCtx); len(list) != 6 {
		t.Fatalf("six combos = %d, want 6", len(list))
	}
}

// B. Closed-set violations and missing/incorrect targets are rejected 400.
func TestCommandService_Validation(t *testing.T) {
	e := newCommandEnv(t)
	mid := e.addModel(t, "M")
	pid := e.addPipeline(t, "P")

	cases := []struct {
		name string
		e    *storage.CommandEntry
		code apierrors.Code
	}{
		{"empty name", &storage.CommandEntry{Name: "", TargetType: "model", Action: "start", TargetID: mid}, apierrors.CodeBadRequest},
		{"unsupported target type (instance)", &storage.CommandEntry{Name: "x", TargetType: "instance", Action: "start", TargetID: mid}, apierrors.CodeBadRequest},
		{"unsupported action (kill)", &storage.CommandEntry{Name: "x", TargetType: "model", Action: "kill", TargetID: mid}, apierrors.CodeBadRequest},
		{"empty action", &storage.CommandEntry{Name: "x", TargetType: "model", Action: "", TargetID: mid}, apierrors.CodeBadRequest},
		{"empty target id", &storage.CommandEntry{Name: "x", TargetType: "model", Action: "start", TargetID: ""}, apierrors.CodeBadRequest},
		{"missing target", &storage.CommandEntry{Name: "x", TargetType: "model", Action: "start", TargetID: "no-such-model"}, apierrors.CodeBadRequest},
		{"incorrect target type (model id as pipeline)", &storage.CommandEntry{Name: "x", TargetType: "pipeline", Action: "start", TargetID: mid}, apierrors.CodeBadRequest},
		{"incorrect target type (pipeline id as model)", &storage.CommandEntry{Name: "x", TargetType: "model", Action: "stop", TargetID: pid}, apierrors.CodeBadRequest},
	}
	before := e.audit.count()
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := e.svc.CreateCommand(cmdCtx, tc.e)
			assertCode(t, err, tc.code)
		})
	}
	// No audit on any failed validation (D-11 success-only).
	if got := e.audit.count(); got != before {
		t.Fatalf("failed validation must not audit; events %d -> %d", before, got)
	}
	if e.audit.hasName("command.create") {
		t.Fatal("no command.create may be emitted for a rejected create")
	}
}

// C. Update: stable ID, changed valid target, changed invalid target rejected,
// name-only update with a missing target, no name-based rebinding, rejected
// update preserves state.
func TestCommandService_Update(t *testing.T) {
	t.Run("stable id + changed valid target", func(t *testing.T) {
		e := newCommandEnv(t)
		m1 := e.addModel(t, "One")
		m2 := e.addModel(t, "Two")
		cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "start", TargetID: m1}
		if err := e.svc.CreateCommand(cmdCtx, cmd); err != nil {
			t.Fatalf("create: %v", err)
		}
		originalID := cmd.ID
		origCreatedAt := mustGet(t, e, cmd.ID).CreatedAt

		upd := &storage.CommandEntry{ID: cmd.ID, Name: "c2", TargetType: "model", Action: "stop", TargetID: m2}
		if err := e.svc.UpdateCommand(cmdCtx, upd); err != nil {
			t.Fatalf("update: %v", err)
		}
		got, _ := e.svc.GetCommand(cmdCtx, originalID)
		if got.ID != originalID {
			t.Fatalf("update changed the ID: %s -> %s", originalID, got.ID)
		}
		if !got.CreatedAt.Equal(origCreatedAt) {
			t.Fatalf("update changed created_at: %v -> %v", origCreatedAt, got.CreatedAt)
		}
		if got.TargetID != m2 || got.Action != "stop" || got.Name != "c2" {
			t.Fatalf("update did not apply: %+v", got)
		}
	})

	t.Run("changed invalid target rejected, state preserved", func(t *testing.T) {
		e := newCommandEnv(t)
		m1 := e.addModel(t, "One")
		cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "start", TargetID: m1}
		if err := e.svc.CreateCommand(cmdCtx, cmd); err != nil {
			t.Fatalf("create: %v", err)
		}
		upd := &storage.CommandEntry{ID: cmd.ID, Name: "c", TargetType: "model", Action: "start", TargetID: "ghost"}
		assertCode(t, e.svc.UpdateCommand(cmdCtx, upd), apierrors.CodeBadRequest)
		got, _ := e.svc.GetCommand(cmdCtx, cmd.ID)
		if got.TargetID != m1 || got.Name != "c" {
			t.Fatalf("rejected update must not mutate state: %+v", got)
		}
	})

	t.Run("name-only update with a missing target (no repair required)", func(t *testing.T) {
		e := newCommandEnv(t)
		m1 := e.addModel(t, "One")
		cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "start", TargetID: m1}
		if err := e.svc.CreateCommand(cmdCtx, cmd); err != nil {
			t.Fatalf("create: %v", err)
		}
		// The target goes missing.
		if err := e.repo.DeleteModel(m1); err != nil {
			t.Fatalf("DeleteModel: %v", err)
		}
		// A name-only edit must still succeed (no target re-validation).
		upd := &storage.CommandEntry{ID: cmd.ID, Name: "renamed", TargetType: "model", Action: "start", TargetID: m1}
		if err := e.svc.UpdateCommand(cmdCtx, upd); err != nil {
			t.Fatalf("name-only update on a missing-target command must succeed, got %v", err)
		}
		got, _ := e.svc.GetCommand(cmdCtx, cmd.ID)
		if got.Name != "renamed" {
			t.Fatalf("name-only update did not apply: %+v", got)
		}
	})

	t.Run("no name-based rebinding", func(t *testing.T) {
		e := newCommandEnv(t)
		m1 := e.addModel(t, "Whisper")
		cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "start", TargetID: m1}
		if err := e.svc.CreateCommand(cmdCtx, cmd); err != nil {
			t.Fatalf("create: %v", err)
		}
		// A NEW model with the same name must not capture the command's reference.
		e.addModel(t, "Whisper")
		got, _ := e.svc.GetCommand(cmdCtx, cmd.ID)
		if got.TargetID != m1 {
			t.Fatalf("command must keep its original target ID, never rebind by name: %+v", got)
		}
	})

	t.Run("rejected (closed-set) update preserves state", func(t *testing.T) {
		e := newCommandEnv(t)
		m1 := e.addModel(t, "One")
		cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "start", TargetID: m1}
		if err := e.svc.CreateCommand(cmdCtx, cmd); err != nil {
			t.Fatalf("create: %v", err)
		}
		upd := &storage.CommandEntry{ID: cmd.ID, Name: "c", TargetType: "model", Action: "explode", TargetID: m1}
		assertCode(t, e.svc.UpdateCommand(cmdCtx, upd), apierrors.CodeBadRequest)
		got, _ := e.svc.GetCommand(cmdCtx, cmd.ID)
		if got.Action != "start" {
			t.Fatalf("rejected update must not mutate state: %+v", got)
		}
	})
}

// D. Missing-command behavior: get/update/delete of a non-existent id → 404.
func TestCommandService_MissingCommand(t *testing.T) {
	e := newCommandEnv(t)
	mid := e.addModel(t, "M")

	if _, err := e.svc.GetCommand(cmdCtx, "nope"); err != nil {
		assertCode(t, err, apierrors.CodeNotFound)
	} else {
		t.Fatal("Get(nope) must fail")
	}
	assertCode(t, e.svc.UpdateCommand(cmdCtx, &storage.CommandEntry{ID: "nope", Name: "x", TargetType: "model", Action: "start", TargetID: mid}), apierrors.CodeNotFound)
	assertCode(t, e.svc.DeleteCommand(cmdCtx, "nope"), apierrors.CodeNotFound)
}

// E. Audit: success-only, identifier-only, correct names, no audit on failed
// validation/persistence, and a failing audit sink never invalidates the op.
func TestCommandService_Audit(t *testing.T) {
	e := newCommandEnv(t)
	mid := e.addModel(t, "Whisper")

	// create → command.create with identifier-only detail.
	cmd := &storage.CommandEntry{Name: "Run", TargetType: "model", Action: "start", TargetID: mid}
	if err := e.svc.CreateCommand(cmdCtx, cmd); err != nil {
		t.Fatalf("create: %v", err)
	}
	creates := e.audit.byName("command.create")
	if len(creates) != 1 {
		t.Fatalf("command.create events = %d, want 1", len(creates))
	}
	if creates[0].detail["id"] != cmd.ID {
		t.Fatalf("command.create detail id = %q, want %q", creates[0].detail["id"], cmd.ID)
	}
	if len(creates[0].detail) != 1 {
		t.Fatalf("command.create detail must be identifier-only {id}, got %#v", creates[0].detail)
	}

	// update (action + target change) → command.update with changed field names.
	m2 := e.addModel(t, "Other")
	if err := e.svc.UpdateCommand(cmdCtx, &storage.CommandEntry{ID: cmd.ID, Name: "Run", TargetType: "model", Action: "stop", TargetID: m2}); err != nil {
		t.Fatalf("update: %v", err)
	}
	updates := e.audit.byName("command.update")
	if len(updates) != 1 {
		t.Fatalf("command.update events = %d, want 1", len(updates))
	}
	wantDetail := map[string]string{"id": cmd.ID, "action": "changed", "target_id": "changed"}
	if !detailEquals(updates[0].detail, wantDetail) {
		t.Fatalf("command.update detail = %#v, want %#v", updates[0].detail, wantDetail)
	}

	// delete → command.delete with identifier-only detail.
	if err := e.svc.DeleteCommand(cmdCtx, cmd.ID); err != nil {
		t.Fatalf("delete: %v", err)
	}
	deletes := e.audit.byName("command.delete")
	if len(deletes) != 1 || deletes[0].detail["id"] != cmd.ID || len(deletes[0].detail) != 1 {
		t.Fatalf("command.delete events = %#v, want one with detail {id}", deletes)
	}

	// No command.execute event is ever emitted (D-11).
	if e.audit.hasName("command.execute") {
		t.Fatal("command.execute must never be emitted")
	}
}

func TestCommandService_AuditNoExecuteOnValidationOrPersistenceFailure(t *testing.T) {
	t.Run("no audit on failed validation", func(t *testing.T) {
		e := newCommandEnv(t)
		e.addModel(t, "M")
		before := e.audit.count()
		assertCode(t, e.svc.CreateCommand(cmdCtx, &storage.CommandEntry{Name: "x", TargetType: "function", Action: "start", TargetID: "ghost"}), apierrors.CodeBadRequest)
		if got := e.audit.count(); got != before {
			t.Fatalf("failed validation must not audit: %d -> %d", before, got)
		}
	})

	t.Run("no audit on failed persistence", func(t *testing.T) {
		e := newCommandEnv(t)
		mid := e.addModel(t, "M")
		// A duplicate-ID create makes the repository persistence fail.
		if err := e.svc.CreateCommand(cmdCtx, &storage.CommandEntry{ID: "dup", Name: "a", TargetType: "model", Action: "start", TargetID: mid}); err != nil {
			t.Fatalf("first create: %v", err)
		}
		createsBefore := len(e.audit.byName("command.create"))
		err := e.svc.CreateCommand(cmdCtx, &storage.CommandEntry{ID: "dup", Name: "b", TargetType: "model", Action: "start", TargetID: mid})
		if err == nil {
			t.Fatal("duplicate-ID create must fail")
		}
		if got := len(e.audit.byName("command.create")); got != createsBefore {
			t.Fatalf("failed persistence must not audit: %d -> %d", createsBefore, got)
		}
	})
}

func TestCommandService_AuditFailureDoesNotInvalidate(t *testing.T) {
	repo, err := storage.NewJSONRepository(filepath.Join(t.TempDir(), "goal_repo.json"))
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	// A failing (dropping) audit sink must not invalidate a persisted create.
	svc := NewCommandService(repo, nil, nil).WithAudit(dropAudit{})
	m := &storage.ModelEntry{Name: "M", RuntimeID: "rt-test"}
	if err := repo.CreateModel(m); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}
	cmd := &storage.CommandEntry{Name: "Run", TargetType: "model", Action: "start", TargetID: m.ID}
	if err := svc.CreateCommand(cmdCtx, cmd); err != nil {
		t.Fatalf("create with a failing audit sink must still succeed, got %v", err)
	}
	if list, _ := repo.ListCommands(); len(list) != 1 || list[0].ID != cmd.ID {
		t.Fatalf("the command must persist despite the audit failure: %+v", list)
	}
}

// The service forwards the operation-scoped audit attribution (the actor + source
// IP carried on the context by the HTTP adapter) to its sink (ADR 028 D-11): it
// holds no per-request state, so concurrent requests are isolated by their contexts.
func TestCommandService_AuditCarriesOperationScopedContext(t *testing.T) {
	repo, err := storage.NewJSONRepository(filepath.Join(t.TempDir(), "goal_repo.json"))
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	a := &captureAudit{}
	svc := NewCommandService(repo, nil, nil).WithAudit(a)
	m := &storage.ModelEntry{Name: "M", RuntimeID: "rt-test"}
	if err := repo.CreateModel(m); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}
	ctx := audit.WithActorIP(context.Background(), "alice", "7.6.5.4")
	if err := svc.CreateCommand(ctx, &storage.CommandEntry{Name: "c", TargetType: "model", Action: "start", TargetID: m.ID}); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	creates := a.byName(audit.EventCommandCreate)
	if len(creates) != 1 {
		t.Fatalf("command.create events = %d, want 1", len(creates))
	}
	if creates[0].actor != "alice" || creates[0].ip != "7.6.5.4" {
		t.Fatalf("the service must forward the operation-scoped actor/ip to the sink: actor %q ip %q, want alice/7.6.5.4", creates[0].actor, creates[0].ip)
	}
}

// F. Repository integration: the service persists through the real repository
// (survives a reload, schema v9) and preserves the I-1 missing-target behavior —
// deleting a target through the repository never cascade-deletes or rebinds the
// command (D-7). Portable compatibility (export excludes commands) is asserted
// by the I-1 portable test, not duplicated here.
func TestCommandService_RepositoryIntegration(t *testing.T) {
	dir := t.TempDir()
	repo, err := storage.NewJSONRepository(filepath.Join(dir, "goal_repo.json"))
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	svc := NewCommandService(repo, nil, nil)
	m := &storage.ModelEntry{Name: "M", RuntimeID: "rt-test"}
	if err := repo.CreateModel(m); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}
	cmd := &storage.CommandEntry{Name: "Run", TargetType: "model", Action: "start", TargetID: m.ID}
	if err := svc.CreateCommand(cmdCtx, cmd); err != nil {
		t.Fatalf("Create: %v", err)
	}

	// A fresh repository over the same file sees the command (durable, v10).
	repo2, err := storage.NewJSONRepository(filepath.Join(dir, "goal_repo.json"))
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if repo2.SchemaVersion() != 10 {
		t.Fatalf("SchemaVersion = %d, want 10", repo2.SchemaVersion())
	}
	if list, _ := repo2.ListCommands(); len(list) != 1 || list[0].ID != cmd.ID {
		t.Fatalf("command did not persist across reload: %+v", list)
	}

	// Missing-target preservation: deleting the target leaves the command intact
	// with the same target_id (no cascade, no rebind), and it survives a reload.
	if err := repo.DeleteModel(m.ID); err != nil {
		t.Fatalf("DeleteModel: %v", err)
	}
	if list, _ := repo.ListCommands(); len(list) != 1 || list[0].TargetID != m.ID {
		t.Fatalf("deleting the target must not remove/rebind the command: %+v", list)
	}
	repo3, _ := storage.NewJSONRepository(filepath.Join(dir, "goal_repo.json"))
	if list, _ := repo3.ListCommands(); len(list) != 1 || list[0].TargetID != m.ID {
		t.Fatalf("missing-target command lost or rebound across reload: %+v", list)
	}
}

func detailEquals(got, want map[string]string) bool {
	if len(got) != len(want) {
		return false
	}
	for k, v := range want {
		if got[k] != v {
			return false
		}
	}
	return true
}

func mustGet(t *testing.T, e *commandEnv, id string) *storage.CommandEntry {
	t.Helper()
	got, err := e.svc.GetCommand(cmdCtx, id)
	if err != nil {
		t.Fatalf("GetCommand(%s): %v", id, err)
	}
	return got
}
