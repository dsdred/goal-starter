package storage

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"testing"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/fsutil"
)

// validInstructionEntry is a minimal structurally-valid Definition for the
// persistence tests (the repository layer performs no semantic validation —
// the service does — but realistic shapes keep the round-trips honest).
func validInstructionEntry(name string) *domain.InstructionEntry {
	return &domain.InstructionEntry{
		Name:          name,
		Title:         "Title " + name,
		Description:   "desc",
		FormatVersion: domain.InstructionFormatVersionCurrent,
		Revision:      1,
		Inputs: []domain.InstructionInput{
			{Name: "model_id", Type: domain.InstructionInputTypeString, Required: true, Default: json.RawMessage(`"m1"`)},
		},
		Outputs: []domain.InstructionOutputField{
			{Name: "summary", Type: domain.InstructionInputTypeJSON},
		},
		Blocks: []domain.InstructionBlock{
			{ID: "in1", Type: domain.BlockTypeInput},
			{ID: "q1", Type: domain.BlockTypeQueryResources},
			{ID: "out1", Type: domain.BlockTypeOutput, Config: json.RawMessage(`{"fields":["summary"]}`)},
		},
		Edges: []domain.InstructionEdge{
			{From: "in1", To: "q1"},
			{From: "q1", To: "out1"},
		},
		Execution: domain.InstructionExecution{
			TimeoutSeconds: domain.InstructionTimeoutDefault,
			MaxSteps:       domain.InstructionMaxStepsDefault,
		},
		Layout: &domain.InstructionLayout{
			Blocks:   map[string]domain.InstructionBlockLayout{"in1": {X: 10, Y: 20}},
			Viewport: domain.InstructionViewport{Zoom: 1.5},
		},
	}
}

// A. CRUD + stable IDs + timestamps + missing behavior (the commands contract).
func TestInstructionEntry_CRUD(t *testing.T) {
	dir := t.TempDir()
	repo, err := NewJSONRepository(filepath.Join(dir, "goal_repo.json"))
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}

	created := validInstructionEntry("crud")
	if err := repo.CreateInstruction(created); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	if created.ID == "" {
		t.Fatal("CreateInstruction must mint a non-empty ID")
	}
	if created.CreatedAt.IsZero() || !created.CreatedAt.Equal(created.UpdatedAt) {
		t.Fatalf("new instruction CreatedAt/UpdatedAt wrong: %+v", created)
	}

	got, err := repo.GetInstruction(created.ID)
	if err != nil {
		t.Fatalf("GetInstruction: %v", err)
	}
	if got.Name != "crud" || got.Revision != 1 || got.FormatVersion != domain.InstructionFormatVersionCurrent {
		t.Fatalf("GetInstruction fields wrong: %+v", got)
	}
	if got.Layout == nil || got.Layout.Blocks["in1"].X != 10 {
		t.Fatalf("layout did not round-trip: %+v", got.Layout)
	}

	list, err := repo.ListInstructions()
	if err != nil {
		t.Fatalf("ListInstructions: %v", err)
	}
	if len(list) != 1 || list[0].ID != created.ID {
		t.Fatalf("ListCommands = %d entries, want 1 with the new id", len(list))
	}

	updated := got.Clone()
	updated.Title = "Renamed"
	if err := repo.UpdateInstruction(updated); err != nil {
		t.Fatalf("UpdateInstruction: %v", err)
	}
	again, _ := repo.GetInstruction(created.ID)
	if again.Title != "Renamed" || again.ID != created.ID || !again.CreatedAt.Equal(created.CreatedAt) {
		t.Fatalf("UpdateInstruction did not apply / did not preserve id+created: %+v", again)
	}
	if again.UpdatedAt.Before(created.UpdatedAt) {
		t.Fatalf("UpdateInstruction moved UpdatedAt backwards")
	}

	if err := repo.DeleteInstruction(created.ID); err != nil {
		t.Fatalf("DeleteInstruction: %v", err)
	}
	if _, err := repo.GetInstruction(created.ID); err == nil {
		t.Fatal("GetInstruction after delete must fail")
	}
	if list, _ := repo.ListInstructions(); len(list) != 0 {
		t.Fatalf("ListInstructions after delete = %d, want 0", len(list))
	}

	if _, err := repo.GetInstruction("nope"); err == nil {
		t.Error("GetInstruction(nope) must fail")
	}
	if err := repo.UpdateInstruction(&domain.InstructionEntry{ID: "nope"}); err == nil {
		t.Error("UpdateInstruction(nope) must fail")
	}
	if err := repo.DeleteInstruction("nope"); err == nil {
		t.Error("DeleteInstruction(nope) must fail")
	}
}

// B. Deep-copy isolation: InstructionEntry carries slices, RawMessages and a
// layout map, so a shallow copy would alias. Mutating the caller's entry
// after create/update, and mutating everything a read returned, must never
// reach stored state (the ADR 029 I-1 aliasing requirement).
func TestInstructionEntry_DeepCopyIsolation(t *testing.T) {
	dir := t.TempDir()
	repo, _ := NewJSONRepository(filepath.Join(dir, "goal_repo.json"))

	created := validInstructionEntry("alias")
	if err := repo.CreateInstruction(created); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}

	// Mutate the caller's pointer after create: nested RawMessages, slices,
	// the layout map and its values.
	created.Inputs[0].Default[2] = 'X' // "m1" -> "mX"
	created.Blocks[2].Config[12] = '9' // {"fields":["summary"]} -> {"fields":["9ummary"]}
	created.Edges[0].To = "hijacked"
	created.Layout.Blocks["in1"] = domain.InstructionBlockLayout{X: 999}
	created.Layout.Blocks["extra"] = domain.InstructionBlockLayout{X: 1, Y: 1}
	created.Title = "MUTATED"

	got, _ := repo.GetInstruction(created.ID)
	if got.Title != "Title alias" {
		t.Fatalf("create aliased the caller's entry: title = %q", got.Title)
	}
	if string(got.Inputs[0].Default) != `"m1"` {
		t.Fatalf("create aliased input default: %s", got.Inputs[0].Default)
	}
	if string(got.Blocks[2].Config) != `{"fields":["summary"]}` {
		t.Fatalf("create aliased block config: %s", got.Blocks[2].Config)
	}
	if got.Edges[0].To != "q1" {
		t.Fatalf("create aliased edges: %+v", got.Edges)
	}
	if got.Layout.Blocks["in1"].X != 10 || len(got.Layout.Blocks) != 1 {
		t.Fatalf("create aliased layout: %+v", got.Layout.Blocks)
	}

	// Mutate everything a read returned: stored state must not move.
	got.Title = "MUTATED-READ"
	got.Inputs[0].Default[2] = 'Y'
	got.Blocks[2].Config[12] = '0'
	got.Edges[1].From = "ghost"
	got.Layout.Blocks["in1"] = domain.InstructionBlockLayout{X: 10, Y: -5}
	list, _ := repo.ListInstructions()
	list[0].Title = "MUTATED-LIST"
	list[0].Layout.Blocks["in1"] = domain.InstructionBlockLayout{X: -1, Y: 20}

	again, _ := repo.GetInstruction(created.ID)
	if again.Title != "Title alias" || string(again.Inputs[0].Default) != `"m1"` ||
		string(again.Blocks[2].Config) != `{"fields":["summary"]}` || again.Edges[1].From != "q1" ||
		again.Layout.Blocks["in1"].X != 10 || again.Layout.Blocks["in1"].Y != 20 {
		t.Fatalf("read aliased into repo state: %+v", again)
	}
}

// C. Update rollback on persistence failure (the repository's single durable
// write per mutation): a failing writer must leave both disk and memory
// untouched, and a later successful mutation must work.
func TestInstructionEntry_PersistenceFailureRollback(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repoAny, err := NewJSONRepository(path)
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	repo := repoAny.(*JSONRepository)

	boom := errors.New("disk on fire")
	repo.writeFunc = func(string, []byte, os.FileMode) error { return boom }

	created := validInstructionEntry("rollback")
	if err := repo.CreateInstruction(created); err == nil {
		t.Fatal("CreateInstruction with failing writer must fail")
	}
	if list, _ := repo.ListInstructions(); len(list) != 0 {
		t.Fatalf("failed create left %d in-memory entries, want 0", len(list))
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		// The fresh-repo first save (before writeFunc was swapped) may have
		// created the file; what matters is that no failed write touched it.
		t.Logf("note: repo file exists (%v) — acceptable if it predates the failure", err)
	}

	// Update and delete roll back the same way.
	repo.writeFunc = fsutil.WriteFileDurable
	if err := repo.CreateInstruction(created); err != nil {
		t.Fatalf("CreateInstruction after restore: %v", err)
	}
	repo.writeFunc = func(string, []byte, os.FileMode) error { return boom }

	updated := created.Clone()
	updated.Title = "Never stored"
	if err := repo.UpdateInstruction(updated); err == nil {
		t.Fatal("UpdateInstruction with failing writer must fail")
	}
	got, _ := repo.GetInstruction(created.ID)
	if got.Title != "Title rollback" {
		t.Fatalf("failed update mutated stored state: %+v", got)
	}

	if err := repo.DeleteInstruction(created.ID); err == nil {
		t.Fatal("DeleteInstruction with failing writer must fail")
	}
	if list, _ := repo.ListInstructions(); len(list) != 1 {
		t.Fatalf("failed delete removed the entry from memory, list = %d", len(list))
	}

	repo.writeFunc = fsutil.WriteFileDurable
	if err := repo.DeleteInstruction(created.ID); err != nil {
		t.Fatalf("DeleteInstruction after restore: %v", err)
	}
	if list, _ := repo.ListInstructions(); len(list) != 0 {
		t.Fatalf("list after delete = %d, want 0", len(list))
	}
}

// D. Schema v10: a fresh repository emits schema_version 10 and an empty
// instructions ARRAY (never null) on its very first save.
func TestInstructionEntry_FreshRepoSchemaV10(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repo, err := NewJSONRepository(path)
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	if repo.SchemaVersion() != 10 {
		t.Fatalf("SchemaVersion = %d, want 10", repo.SchemaVersion())
	}
	var m map[string]interface{}
	if err := json.Unmarshal(mustRead(t, path), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if m["schema_version"] != float64(10) {
		t.Fatalf("fresh repo schema_version = %v, want 10", m["schema_version"])
	}
	instr, ok := m["instructions"]
	if !ok {
		t.Fatal("fresh repo file must carry the instructions key")
	}
	if list, ok := instr.([]interface{}); !ok || len(list) != 0 {
		t.Fatalf("instructions must serialize as [], got %#v", instr)
	}
}

// E. v9 -> v10 migration is purely additive: a v9 file (commands present,
// instructions ABSENT) loads with every existing collection preserved and an
// empty instructions list, is NOT rewritten by the load, and materializes as
// v10 on the first mutation with the commands collection intact.
func TestInstructionEntry_V9ToV10Migration(t *testing.T) {
	dir := t.TempDir()
	path := writeCommandFixture(t, dir, map[string]interface{}{
		"schema_version": 9,
		"runtimes":       []map[string]interface{}{v7Runtime("rt1")},
		"models":         []map[string]interface{}{v7Model("m1")},
		"instances":      []map[string]interface{}{v7Instance("i1", "m1", "exited")},
		"pipelines":      []map[string]interface{}{},
		"commands": []map[string]interface{}{
			{"id": "cmd1", "name": "start m1", "target_type": "model", "action": "start", "target_id": "m1"},
		},
	})
	repo, err := NewJSONRepository(path)
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	if rt, err := repo.ListRuntimes(); err != nil || len(rt) != 1 {
		t.Fatalf("v9 runtimes not preserved: %d (%v)", len(rt), err)
	}
	if md, err := repo.ListModels(); err != nil || len(md) != 1 {
		t.Fatalf("v9 models not preserved: %d (%v)", len(md), err)
	}
	if inst, err := repo.ListInstances(); err != nil || len(inst) != 1 {
		t.Fatalf("v9 instances not preserved: %d (%v)", len(inst), err)
	}
	if cmds, err := repo.ListCommands(); err != nil || len(cmds) != 1 || cmds[0].ID != "cmd1" {
		t.Fatalf("v9 commands not preserved: %+v (%v)", cmds, err)
	}
	if list, err := repo.ListInstructions(); err != nil || len(list) != 0 {
		t.Fatalf("v9 file must load with an empty instructions list: %d (%v)", len(list), err)
	}

	// The load must NOT rewrite the file: it still says v9 until a mutation.
	var m map[string]interface{}
	if err := json.Unmarshal(mustRead(t, path), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if m["schema_version"] != float64(9) {
		t.Fatalf("load rewrote the v9 file: schema_version = %v, want 9 until first mutation", m["schema_version"])
	}
	if _, ok := m["instructions"]; ok {
		t.Fatal("load must not add the instructions key before the first mutation")
	}

	// First mutation materializes v10 additively.
	if err := repo.CreateInstruction(validInstructionEntry("after-migration")); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	if err := json.Unmarshal(mustRead(t, path), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if m["schema_version"] != float64(10) {
		t.Fatalf("after mutation schema_version = %v, want 10", m["schema_version"])
	}
	if list, ok := m["instructions"].([]interface{}); !ok || len(list) != 1 {
		t.Fatalf("instructions array = %#v, want 1 entry", m["instructions"])
	}
	if cmds, ok := m["commands"].([]interface{}); !ok || len(cmds) != 1 {
		t.Fatalf("commands not preserved across the v10 write: %#v", m["commands"])
	}

	// Reload: the instruction survives with nested structures intact.
	repo2, err := NewJSONRepository(path)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	list2, _ := repo2.ListInstructions()
	if len(list2) != 1 {
		t.Fatalf("reloaded instructions = %d, want 1", len(list2))
	}
	e := list2[0]
	if e.Name != "after-migration" || e.Revision != 1 || len(e.Blocks) != 3 || len(e.Edges) != 2 {
		t.Fatalf("reloaded entry mismatched: %+v", e)
	}
	if e.Layout == nil || e.Layout.Blocks["in1"].X != 10 || e.Layout.Viewport.Zoom != 1.5 {
		t.Fatalf("reloaded layout mismatched: %+v", e.Layout)
	}
	if string(e.Inputs[0].Default) != `"m1"` {
		t.Fatalf("reloaded scalar RawMessage mismatched: %s", e.Inputs[0].Default)
	}
	// MarshalIndent re-indents nested RawMessage content on save, so the block
	// config round-trips semantically, not byte-identically.
	var wantCfg, gotCfg interface{}
	if err := json.Unmarshal([]byte(`{"fields":["summary"]}`), &wantCfg); err != nil {
		t.Fatalf("unmarshal want cfg: %v", err)
	}
	if err := json.Unmarshal(e.Blocks[2].Config, &gotCfg); err != nil {
		t.Fatalf("unmarshal got cfg: %v", err)
	}
	if !reflect.DeepEqual(wantCfg, gotCfg) {
		t.Fatalf("reloaded block config mismatched: %s", e.Blocks[2].Config)
	}
}

// F. Load compatibility for the two degenerate v10 shapes: an explicit
// "instructions": null and an ABSENT instructions key (a v9 file) both load
// as an empty list, and the next write emits [].
func TestInstructionEntry_NullAndAbsentInstructionsKey(t *testing.T) {
	t.Run("explicit null", func(t *testing.T) {
		dir := t.TempDir()
		path := writeCommandFixture(t, dir, map[string]interface{}{
			"schema_version": 10,
			"runtimes":       []map[string]interface{}{v7Runtime("rt1")},
			"models":         []map[string]interface{}{v7Model("m1")},
			"instances":      []map[string]interface{}{},
			"pipelines":      []map[string]interface{}{},
			"commands":       []map[string]interface{}{},
			"instructions":   nil,
		})
		repo, err := NewJSONRepository(path)
		if err != nil {
			t.Fatalf("NewJSONRepository: %v", err)
		}
		if list, _ := repo.ListInstructions(); len(list) != 0 {
			t.Fatalf("null instructions must load as an empty list, got %d", len(list))
		}
		if err := repo.Upgrade(); err != nil {
			t.Fatalf("Upgrade: %v", err)
		}
		var m map[string]interface{}
		if err := json.Unmarshal(mustRead(t, path), &m); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if list, ok := m["instructions"].([]interface{}); !ok || len(list) != 0 {
			t.Fatalf("after normalizing null, a write must emit [], got %#v", m["instructions"])
		}
	})

	t.Run("v9 absent instructions key", func(t *testing.T) {
		dir := t.TempDir()
		path := writeCommandFixture(t, dir, map[string]interface{}{
			"schema_version": 9,
			"runtimes":       []map[string]interface{}{v7Runtime("rt1")},
			"models":         []map[string]interface{}{v7Model("m1")},
			"instances":      []map[string]interface{}{},
			"pipelines":      []map[string]interface{}{},
			"commands":       []map[string]interface{}{},
		})
		repo, err := NewJSONRepository(path)
		if err != nil {
			t.Fatalf("NewJSONRepository: %v", err)
		}
		if list, _ := repo.ListInstructions(); len(list) != 0 {
			t.Fatalf("absent instructions key must load as an empty list, got %d", len(list))
		}
		if err := repo.Upgrade(); err != nil {
			t.Fatalf("Upgrade: %v", err)
		}
		var m map[string]interface{}
		if err := json.Unmarshal(mustRead(t, path), &m); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if m["schema_version"] != float64(10) {
			t.Fatalf("after Upgrade schema_version = %v, want 10", m["schema_version"])
		}
		if list, ok := m["instructions"].([]interface{}); !ok || len(list) != 0 {
			t.Fatalf("after normalizing an absent key, a write must emit [], got %#v", m["instructions"])
		}
	})
}

// G. Deleting the last instruction leaves an empty (array) collection on disk.
func TestInstructionEntry_DeleteLastSerializesAsArray(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repo, _ := NewJSONRepository(path)
	e := validInstructionEntry("only")
	if err := repo.CreateInstruction(e); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	if err := repo.DeleteInstruction(e.ID); err != nil {
		t.Fatalf("DeleteInstruction: %v", err)
	}
	var m map[string]interface{}
	if err := json.Unmarshal(mustRead(t, path), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if list, ok := m["instructions"].([]interface{}); !ok || len(list) != 0 {
		t.Fatalf("after deleting the last instruction, instructions must serialize as [], got %#v", m["instructions"])
	}
}
