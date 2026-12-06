package storage

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/dsdred/goal/internal/domain"
)

// writeCommandFixture writes an arbitrary repository JSON fixture to
// <dir>/goal_repo.json and returns the path. Reused for the v6/v8 shapes that
// have no dedicated helper elsewhere in the package.
func writeCommandFixture(t *testing.T, dir string, fixture map[string]interface{}) string {
	t.Helper()
	data, err := json.MarshalIndent(fixture, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(dir, "goal_repo.json")
	if err := os.WriteFile(path, data, 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

func readRepoCommands(t *testing.T, path string) []interface{} {
	t.Helper()
	var m map[string]interface{}
	if err := json.Unmarshal(mustRead(t, path), &m); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	c, ok := m["commands"]
	if !ok {
		t.Fatalf("saved file must carry the commands key")
	}
	list, ok := c.([]interface{})
	if !ok {
		t.Fatalf("commands is not an array: %#v", c)
	}
	return list
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return b
}

// A. CRUD + stable IDs + timestamps + missing behavior.
func TestCommandEntry_CRUD(t *testing.T) {
	dir := t.TempDir()
	repo, err := NewJSONRepository(filepath.Join(dir, "goal_repo.json"))
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}

	// Create: mints an ID, sets CreatedAt == UpdatedAt.
	created := &domain.CommandEntry{Name: "Run Whisper", TargetType: "model", Action: "start", TargetID: "m1"}
	if err := repo.CreateCommand(created); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	if created.ID == "" {
		t.Fatal("CreateCommand must mint a non-empty ID")
	}
	if created.CreatedAt.IsZero() || created.CreatedAt != created.UpdatedAt {
		t.Fatalf("new command CreatedAt/UpdatedAt wrong: %+v", created)
	}
	if created.Name != "Run Whisper" || created.TargetType != "model" || created.Action != "start" || created.TargetID != "m1" {
		t.Fatalf("create did not preserve fields: %+v", created)
	}

	// Read: returns the stored fields.
	got, err := repo.GetCommand(created.ID)
	if err != nil {
		t.Fatalf("GetCommand: %v", err)
	}
	if got.Name != "Run Whisper" || got.TargetID != "m1" {
		t.Fatalf("GetCommand fields wrong: %+v", got)
	}

	// List: contains the created command.
	list, err := repo.ListCommands()
	if err != nil {
		t.Fatalf("ListCommands: %v", err)
	}
	if len(list) != 1 || list[0].ID != created.ID {
		t.Fatalf("ListCommands = %d entries, want 1 with the new id: %+v", len(list), list)
	}

	// Update: changes a field, keeps the ID, bumps UpdatedAt (not earlier).
	updated := *got
	updated.Name = "Renamed"
	before := updated.UpdatedAt
	if err := repo.UpdateCommand(&updated); err != nil {
		t.Fatalf("UpdateCommand: %v", err)
	}
	again, _ := repo.GetCommand(created.ID)
	if again.Name != "Renamed" || again.ID != created.ID || again.CreatedAt != created.CreatedAt {
		t.Fatalf("UpdateCommand did not apply / did not preserve id+created: %+v", again)
	}
	if again.UpdatedAt.Before(before) {
		t.Fatalf("UpdateCommand moved UpdatedAt backwards: %v -> %v", before, again.UpdatedAt)
	}

	// Delete: removes it; subsequent reads/list are empty.
	if err := repo.DeleteCommand(created.ID); err != nil {
		t.Fatalf("DeleteCommand: %v", err)
	}
	if _, err := repo.GetCommand(created.ID); err == nil {
		t.Fatal("GetCommand after delete must fail")
	}
	if list, _ := repo.ListCommands(); len(list) != 0 {
		t.Fatalf("ListCommands after delete = %d, want 0", len(list))
	}

	// Missing behavior on a non-existent ID.
	if _, err := repo.GetCommand("nope"); err == nil {
		t.Error("GetCommand(nope) must fail")
	}
	if err := repo.UpdateCommand(&domain.CommandEntry{ID: "nope"}); err == nil {
		t.Error("UpdateCommand(nope) must fail")
	}
	if err := repo.DeleteCommand("nope"); err == nil {
		t.Error("DeleteCommand(nope) must fail")
	}
}

// A (stable IDs) + C (persistence): reload keeps the same IDs and content.
func TestCommandEntry_StableIDsAndReload(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repo, err := NewJSONRepository(path)
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	a := &domain.CommandEntry{Name: "a", TargetType: "pipeline", Action: "stop", TargetID: "p1"}
	b := &domain.CommandEntry{Name: "b", TargetType: "model", Action: "restart", TargetID: "m9"}
	if err := repo.CreateCommand(a); err != nil {
		t.Fatalf("CreateCommand a: %v", err)
	}
	if err := repo.CreateCommand(b); err != nil {
		t.Fatalf("CreateCommand b: %v", err)
	}
	if a.ID == b.ID {
		t.Fatalf("two commands must get distinct IDs, both %q", a.ID)
	}

	repo2, err := NewJSONRepository(path)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	list, _ := repo2.ListCommands()
	if len(list) != 2 {
		t.Fatalf("reload ListCommands = %d, want 2", len(list))
	}
	ra, err := repo2.GetCommand(a.ID)
	if err != nil || ra.TargetID != "p1" || ra.TargetType != "pipeline" || ra.Action != "stop" || !ra.CreatedAt.Equal(a.CreatedAt) {
		t.Fatalf("reloaded command a mismatched: %+v (%v)", ra, err)
	}
	rb, err := repo2.GetCommand(b.ID)
	if err != nil || rb.TargetID != "m9" || rb.TargetType != "model" || rb.Action != "restart" {
		t.Fatalf("reloaded command b mismatched: %+v (%v)", rb, err)
	}
}

// B. Snapshot isolation: mutating a returned entry must not mutate repo state.
func TestCommandEntry_SnapshotIsolation(t *testing.T) {
	dir := t.TempDir()
	repo, _ := NewJSONRepository(filepath.Join(dir, "goal_repo.json"))
	created := &domain.CommandEntry{Name: "orig", TargetType: "model", Action: "start", TargetID: "m1"}
	if err := repo.CreateCommand(created); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}

	got, _ := repo.GetCommand(created.ID)
	got.Name = "MUTATED"
	got.TargetID = "hijacked"

	again, _ := repo.GetCommand(created.ID)
	if again.Name != "orig" || again.TargetID != "m1" {
		t.Fatalf("GetCommand snapshot leaked into repo state: %+v", again)
	}

	list, _ := repo.ListCommands()
	list[0].Name = "MUTATED-LIST"
	againList, _ := repo.ListCommands()
	if againList[0].Name != "orig" {
		t.Fatalf("ListCommands snapshot leaked into repo state: %+v", againList[0])
	}
}

// C (empty collection): an empty commands collection must serialize as [] on
// every write the schema-v9 repository performs, never as null. This covers the
// four load/save paths the ADR contract calls out (ADR 028 D-4 / C-9):
//
//	(a) a brand-new repository's first save,
//	(b) a historical (v5/v6/v7/v8) repository loaded and re-saved,
//	(c) an existing v9 repository with an empty commands array,
//	(d) deleting the last remaining command.
func TestCommandEntry_EmptyCommandsSerializeAsArray(t *testing.T) {
	// (a) fresh repository: the very first save (triggered by NewJSONRepository)
	// must emit an empty commands array, not null.
	t.Run("fresh first save", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "goal_repo.json")
		if _, err := NewJSONRepository(path); err != nil {
			t.Fatalf("NewJSONRepository: %v", err)
		}
		if got := readRepoCommands(t, path); len(got) != 0 {
			t.Fatalf("fresh repo commands = %d, want 0 (and an array)", len(got))
		}
	})

	// (b) historical repository: a v7 file has no commands key; after load and a
	// rewrite the empty collection serializes as [].
	t.Run("historical load", func(t *testing.T) {
		dir := t.TempDir()
		path := writeV7(t, dir,
			[]map[string]interface{}{v7Runtime("rt1")},
			[]map[string]interface{}{v7Model("m1")},
			[]map[string]interface{}{},
		)
		repo, err := NewJSONRepository(path)
		if err != nil {
			t.Fatalf("NewJSONRepository: %v", err)
		}
		if list, _ := repo.ListCommands(); len(list) != 0 {
			t.Fatalf("loaded v7 repo must have no commands, got %d", len(list))
		}
		if err := repo.Upgrade(); err != nil {
			t.Fatalf("Upgrade: %v", err)
		}
		if got := readRepoCommands(t, path); len(got) != 0 {
			t.Fatalf("empty commands must serialize as [], got %#v", got)
		}
	})

	// (c) existing v9 repository with an explicit empty commands array.
	t.Run("existing v9", func(t *testing.T) {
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
		if list, _ := repo.ListCommands(); len(list) != 0 {
			t.Fatalf("loaded v9 repo must have no commands, got %d", len(list))
		}
		if err := repo.Upgrade(); err != nil {
			t.Fatalf("Upgrade: %v", err)
		}
		if got := readRepoCommands(t, path); len(got) != 0 {
			t.Fatalf("empty commands must serialize as [], got %#v", got)
		}
	})

	// (d) deleting the last command leaves an empty (array) collection on disk.
	t.Run("delete last", func(t *testing.T) {
		dir := t.TempDir()
		path := filepath.Join(dir, "goal_repo.json")
		repo, err := NewJSONRepository(path)
		if err != nil {
			t.Fatalf("NewJSONRepository: %v", err)
		}
		c := &domain.CommandEntry{Name: "only", TargetType: "model", Action: "start", TargetID: "m1"}
		if err := repo.CreateCommand(c); err != nil {
			t.Fatalf("CreateCommand: %v", err)
		}
		if list, _ := repo.ListCommands(); len(list) != 1 {
			t.Fatalf("after create = %d, want 1", len(list))
		}
		if err := repo.DeleteCommand(c.ID); err != nil {
			t.Fatalf("DeleteCommand: %v", err)
		}
		if got := readRepoCommands(t, path); len(got) != 0 {
			t.Fatalf("after deleting the last command, commands must serialize as [], got %#v", got)
		}
	})

	// (e) load compatibility: a v9 file that literally carries "commands": null
	// must normalize to a valid empty list and a subsequent write must emit [].
	t.Run("explicit null load", func(t *testing.T) {
		dir := t.TempDir()
		path := writeCommandFixture(t, dir, map[string]interface{}{
			"schema_version": 9,
			"runtimes":       []map[string]interface{}{v7Runtime("rt1")},
			"models":         []map[string]interface{}{v7Model("m1")},
			"instances":      []map[string]interface{}{},
			"pipelines":      []map[string]interface{}{},
			"commands":       nil,
		})
		repo, err := NewJSONRepository(path)
		if err != nil {
			t.Fatalf("NewJSONRepository: %v", err)
		}
		if list, _ := repo.ListCommands(); len(list) != 0 {
			t.Fatalf("null commands must load as an empty list, got %d", len(list))
		}
		if err := repo.Upgrade(); err != nil {
			t.Fatalf("Upgrade: %v", err)
		}
		if got := readRepoCommands(t, path); len(got) != 0 {
			t.Fatalf("after normalizing null, a write must emit [], got %#v", got)
		}
	})

	// (f) load compatibility: a schema-v9 file that has the commands key ABSENT
	// entirely (the additive v9 case: a v9 store written before the commands
	// collection was understood) must load as an empty list and re-save as [].
	t.Run("v9 absent commands key", func(t *testing.T) {
		dir := t.TempDir()
		path := writeCommandFixture(t, dir, map[string]interface{}{
			"schema_version": 9,
			"runtimes":       []map[string]interface{}{v7Runtime("rt1")},
			"models":         []map[string]interface{}{v7Model("m1")},
			"instances":      []map[string]interface{}{},
			"pipelines":      []map[string]interface{}{},
		})
		repo, err := NewJSONRepository(path)
		if err != nil {
			t.Fatalf("NewJSONRepository: %v", err)
		}
		if list, _ := repo.ListCommands(); len(list) != 0 {
			t.Fatalf("absent commands key must load as an empty list, got %d", len(list))
		}
		// Existing entities are preserved across the load.
		if models, _ := repo.ListModels(); len(models) != 1 {
			t.Fatalf("models not preserved = %d, want 1", len(models))
		}
		if err := repo.Upgrade(); err != nil {
			t.Fatalf("Upgrade: %v", err)
		}
		if got := readRepoCommands(t, path); len(got) != 0 {
			t.Fatalf("after normalizing an absent key, a write must emit [], got %#v", got)
		}
	})
}

// C. Persistence round-trips: create / update / delete survive a reload.
func TestCommandEntry_Persistence(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repo, _ := NewJSONRepository(path)

	// Create + reload.
	repo.CreateCommand(&domain.CommandEntry{Name: "c1", TargetType: "model", Action: "stop", TargetID: "m1"})
	r1, _ := NewJSONRepository(path)
	if l, _ := r1.ListCommands(); len(l) != 1 {
		t.Fatalf("after create+reload = %d, want 1", len(l))
	}

	// Update + reload.
	c, _ := r1.ListCommands()
	c[0].Name = "c1-rewritten"
	r1.UpdateCommand(c[0])
	r2, _ := NewJSONRepository(path)
	if l, _ := r2.ListCommands(); len(l) != 1 || l[0].Name != "c1-rewritten" {
		t.Fatalf("after update+reload mismatched: %+v", l)
	}

	// Multiple + delete + reload.
	r2.CreateCommand(&domain.CommandEntry{Name: "c2", TargetType: "pipeline", Action: "restart", TargetID: "p1"})
	r2.CreateCommand(&domain.CommandEntry{Name: "c3", TargetType: "pipeline", Action: "start", TargetID: "p2"})
	if l, _ := r2.ListCommands(); len(l) != 3 {
		t.Fatalf("want 3 commands, got %d", len(l))
	}
	// Delete the first (c1-rewritten) by its ID.
	r2.DeleteCommand(l0ID(r2, t, 0))
	r3, _ := NewJSONRepository(path)
	if l, _ := r3.ListCommands(); len(l) != 2 {
		t.Fatalf("after delete+reload = %d, want 2", len(l))
	}
}

func l0ID(repo Repository, t *testing.T, idx int) string {
	t.Helper()
	l, err := repo.ListCommands()
	if err != nil || len(l) <= idx {
		t.Fatalf("ListCommands: %v (%d)", err, len(l))
	}
	return l[idx].ID
}

// D. Every supported historical load path (v5, v6, v7, v8) loads with an empty
// command list and preserves existing entities; a subsequent write is v9.
func TestCommandEntry_HistoricalLoadPaths(t *testing.T) {
	const ts = "2025-06-01T00:00:00Z"

	v6Fixture := map[string]interface{}{
		"schema_version": 6,
		"runtimes": []map[string]interface{}{{
			"id": "rt1", "name": "RT", "executable": "rt.exe",
			"default_args": []string{"--host", "127.0.0.1"},
			"created_at":   ts, "updated_at": ts,
		}},
		"models": []map[string]interface{}{{
			"id": "m1", "name": "M1", "runtime_id": "rt1", "args": []string{"-m", "x.gguf"},
			"host": "127.0.0.1", "port": 8080, "active": true,
			"created_at": ts, "updated_at": ts,
		}},
		"instances": []map[string]interface{}{},
	}
	v8Fixture := map[string]interface{}{
		"schema_version": 8,
		"runtimes":       []map[string]interface{}{v7Runtime("rt1")},
		"models":         []map[string]interface{}{v7Model("m1")},
		"instances":      []map[string]interface{}{v7Instance("i1", "m1", "exited")},
		"pipelines":      []map[string]interface{}{},
	}

	cases := []struct {
		name     string
		setup    func(t *testing.T, dir string) string
		wantMods int
	}{
		{"v5", func(t *testing.T, dir string) string {
			return writeV5(t, dir, baseFixture(
				[]map[string]interface{}{rtFixture("rt1")},
				[]map[string]interface{}{mFixture("m1", nil)},
				[]map[string]interface{}{pFixture("p1", nil)},
				[]map[string]interface{}{},
			))
		}, 1}, // v5 profiles -> models
		{"v6", func(t *testing.T, dir string) string {
			return writeCommandFixture(t, dir, v6Fixture)
		}, 1},
		{"v7", func(t *testing.T, dir string) string {
			return writeV7(t, dir,
				[]map[string]interface{}{v7Runtime("rt1")},
				[]map[string]interface{}{v7Model("m1")},
				[]map[string]interface{}{v7Instance("i1", "m1", "exited")},
			)
		}, 1},
		{"v8", func(t *testing.T, dir string) string {
			return writeCommandFixture(t, dir, v8Fixture)
		}, 1},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			path := tc.setup(t, dir)
			repo, err := NewJSONRepository(path)
			if err != nil {
				t.Fatalf("load %s: %v", tc.name, err)
			}
			cmds, err := repo.ListCommands()
			if err != nil {
				t.Fatalf("ListCommands: %v", err)
			}
			if len(cmds) != 0 {
				t.Fatalf("%s file must load with an empty command list, got %d", tc.name, len(cmds))
			}
			if got, _ := repo.ListModels(); len(got) != tc.wantMods {
				t.Fatalf("%s: models not preserved = %d, want %d", tc.name, len(got), tc.wantMods)
			}

			// A command mutation rewrites the store at schema v10 with a commands array.
			repo.CreateCommand(&domain.CommandEntry{Name: "c", TargetType: "model", Action: "start", TargetID: "m1"})
			var m map[string]interface{}
			if err := json.Unmarshal(mustRead(t, path), &m); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			if m["schema_version"] != float64(10) {
				t.Fatalf("%s -> write schema_version = %v, want 10", tc.name, m["schema_version"])
			}
			if got := readRepoCommands(t, path); len(got) != 1 {
				t.Fatalf("%s -> commands array = %d, want 1", tc.name, len(got))
			}
		})
	}
}

// D (compat) explicit: the .bak fallback path also loads a v9 store. The durable
// writer keeps .bak as the previous generation, so after two writes the backup
// carries the first command; corrupting the main file must recover it.
func TestCommandEntry_BackupFallbackLoads(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repo, _ := NewJSONRepository(path)
	c1 := &domain.CommandEntry{Name: "keep", TargetType: "model", Action: "stop", TargetID: "m1"}
	if err := repo.CreateCommand(c1); err != nil {
		t.Fatalf("CreateCommand c1: %v", err)
	}
	if err := repo.CreateCommand(&domain.CommandEntry{Name: "second", TargetType: "pipeline", Action: "start", TargetID: "p1"}); err != nil {
		t.Fatalf("CreateCommand second: %v", err)
	}

	// Corrupt the main file; the .bak (previous generation) carries c1 only.
	if err := os.WriteFile(path, []byte("{corrupted"), 0o600); err != nil {
		t.Fatal(err)
	}
	repo2, err := NewJSONRepository(path)
	if err != nil {
		t.Fatalf("reload via backup: %v", err)
	}
	l, _ := repo2.ListCommands()
	if len(l) != 1 || l[0].Name != "keep" || l[0].ID != c1.ID {
		t.Fatalf("backup fallback must recover the previous-generation command: %+v", l)
	}
}

// E. Missing-target preservation: deleting a target never cascade-deletes its
// commands, and there is no name-based rebinding.
func TestCommandEntry_MissingTargetPreservation(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repo, _ := NewJSONRepository(path)

	m := &domain.ModelEntry{Name: "Whisper", RuntimeID: "rt-x"}
	repo.CreateModel(m) // mints m.ID
	repo.CreateCommand(&domain.CommandEntry{Name: "Run Whisper", TargetType: "model", Action: "start", TargetID: m.ID})

	// Delete the target model: the command must survive with the same target ID.
	if err := repo.DeleteModel(m.ID); err != nil {
		t.Fatalf("DeleteModel: %v", err)
	}
	cmds, _ := repo.ListCommands()
	if len(cmds) != 1 || cmds[0].TargetID != m.ID {
		t.Fatalf("deleting the target must not remove/rebind the command: %+v", cmds)
	}

	// Persist + reload: still present, still pointing at the (now absent) ID.
	repo2, _ := NewJSONRepository(path)
	cmds2, _ := repo2.ListCommands()
	if len(cmds2) != 1 || cmds2[0].TargetID != m.ID {
		t.Fatalf("command lost or rebound across reload: %+v", cmds2)
	}

	// No name-based rebinding: a NEW model with the same name does not capture
	// the command's reference.
	repo2.CreateModel(&domain.ModelEntry{Name: "Whisper", RuntimeID: "rt-x"})
	cmds3, _ := repo2.ListCommands()
	if len(cmds3) != 1 || cmds3[0].TargetID != m.ID {
		t.Fatalf("command must keep its original target ID, never rebind by name: %+v", cmds3)
	}
}

// F. Persistence failure: a failed durable write rolls back in-memory state and
// does not leave an inconsistent repository.
func TestCommandEntry_SaveFailureRollback(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repo, _ := NewJSONRepository(path)
	jr := repo.(*JSONRepository)

	// Establish a good baseline (one command persisted).
	seed := &domain.CommandEntry{Name: "seed", TargetType: "model", Action: "start", TargetID: "m1"}
	if err := repo.CreateCommand(seed); err != nil {
		t.Fatalf("seed CreateCommand: %v", err)
	}

	// Inject a failing durable write.
	boom := errors.New("injected durable write failure")
	jr.writeFunc = func(string, []byte, os.FileMode) error { return boom }

	if err := repo.CreateCommand(&domain.CommandEntry{Name: "doomed", TargetType: "model", Action: "stop", TargetID: "m2"}); !errors.Is(err, boom) && err != boom {
		t.Fatalf("CreateCommand must return the write failure, got %v", err)
	}

	// In-memory state rolled back: exactly the seed command remains.
	list, _ := repo.ListCommands()
	if len(list) != 1 || list[0].ID != seed.ID {
		t.Fatalf("after failed save, in-memory state must roll back to the seed command: %+v", list)
	}

	// A subsequent UpdateCommand (writeFunc still failing) also rolls back cleanly.
	seedName := "renamed"
	se := *list[0]
	se.Name = seedName
	if err := repo.UpdateCommand(&se); !errors.Is(err, boom) && err != boom {
		t.Fatalf("UpdateCommand must return the write failure, got %v", err)
	}
	again, _ := repo.GetCommand(seed.ID)
	if again.Name == seedName {
		t.Fatalf("UpdateCommand after failed save must not apply: %+v", again)
	}
}

// F (delete path): a failed durable write on DeleteCommand rolls back in-memory
// state AND leaves the on-disk file unchanged, so the command survives in both.
func TestCommandEntry_DeleteSaveFailureRollback(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "goal_repo.json")
	repo, _ := NewJSONRepository(path)
	jr := repo.(*JSONRepository)

	// Persist the command first so the on-disk file actually carries it.
	seed := &domain.CommandEntry{Name: "seed", TargetType: "model", Action: "stop", TargetID: "m1"}
	if err := repo.CreateCommand(seed); err != nil {
		t.Fatalf("seed CreateCommand: %v", err)
	}

	// Inject a failing durable write.
	boom := errors.New("injected durable write failure")
	jr.writeFunc = func(string, []byte, os.FileMode) error { return boom }

	if err := repo.DeleteCommand(seed.ID); !errors.Is(err, boom) && err != boom {
		t.Fatalf("DeleteCommand must return the write failure, got %v", err)
	}

	// In-memory rollback: the command is still present.
	if list, _ := repo.ListCommands(); len(list) != 1 || list[0].ID != seed.ID {
		t.Fatalf("after failed delete, in-memory state must keep the command: %+v", list)
	}

	// On-disk preservation: a fresh repository over the same file still sees it.
	repo2, err := NewJSONRepository(path)
	if err != nil {
		t.Fatalf("reload: %v", err)
	}
	if list, _ := repo2.ListCommands(); len(list) != 1 || list[0].ID != seed.ID {
		t.Fatalf("after failed delete, the on-disk file must keep the command: %+v", list)
	}
}

// G. Concurrency: mixed CRUD + reads are race-safe and land in a consistent state.
func TestCommandEntry_Concurrency(t *testing.T) {
	dir := t.TempDir()
	repo, _ := NewJSONRepository(filepath.Join(dir, "goal_repo.json"))

	// Pre-create 8 commands; exactly these will be deleted by the deleter goroutines.
	pre := make([]string, 8)
	for i := range pre {
		c := &domain.CommandEntry{Name: "pre" + string(rune('a'+i)), TargetType: "model", Action: "start", TargetID: "m" + string(rune('0'+i))}
		if err := repo.CreateCommand(c); err != nil {
			t.Fatalf("pre-create %d: %v", i, err)
		}
		pre[i] = c.ID
	}

	const workers = 8
	var wg sync.WaitGroup
	errCh := make(chan error, workers*3)

	// Creators: each adds one command.
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			if err := repo.CreateCommand(&domain.CommandEntry{Name: "new" + string(rune('0'+n)), TargetType: "pipeline", Action: "stop", TargetID: "p" + string(rune('0'+n))}); err != nil {
				errCh <- err
			}
		}(i)
	}
	// Deleters: each deletes one distinct pre-created command.
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(id string) {
			defer wg.Done()
			if err := repo.DeleteCommand(id); err != nil {
				errCh <- err
			}
		}(pre[i])
	}
	// Readers: hammer ListCommands and GetCommand on a fixed surviving ID (none of
	// the pre-ids is read here; read the seed-independent new set after join).
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for j := 0; j < 25; j++ {
				if _, err := repo.ListCommands(); err != nil {
					errCh <- err
					return
				}
				if _, err := repo.GetCommand(pre[0]); err != nil {
					// May legitimately be gone if the deleter won the race; that is a
					// valid not-found, not a failure. Any other error is a failure.
					if !isNotFound(err) {
						errCh <- err
						return
					}
				}
			}
		}()
	}

	wg.Wait()
	close(errCh)
	for err := range errCh {
		t.Fatalf("concurrent operation error: %v", err)
	}

	// Final consistent state: 8 (pre) - 8 (deleted) + 8 (created) = 8.
	list, _ := repo.ListCommands()
	if len(list) != 8 {
		t.Fatalf("final command count = %d, want 8: %+v", len(list), list)
	}
	// Exactly the 8 created commands remain; none of the pre-ids.
	seen := make(map[string]bool, len(list))
	for _, c := range list {
		seen[c.ID] = true
	}
	for _, id := range pre {
		if seen[id] {
			t.Fatalf("pre-created command %s should have been deleted", id)
		}
	}
}

func isNotFound(err error) bool {
	if err == nil {
		return false
	}
	return bytes.Contains([]byte(err.Error()), []byte("not found"))
}

// H. Portable import (the ImportGraph path) must not remove existing saved
// commands: it operates only on runtimes/models/pipelines.
func TestCommandEntry_ImportLeavesCommandsIntact(t *testing.T) {
	dir := t.TempDir()
	repo, _ := NewJSONRepository(filepath.Join(dir, "goal_repo.json"))

	repo.CreateCommand(&domain.CommandEntry{Name: "survives", TargetType: "model", Action: "start", TargetID: "m-target"})

	// Import a graph that does not mention any command.
	plan, err := repo.ImportGraph(
		[]*domain.RuntimeEntry{{ID: "rt-import", Name: "RT", Executable: "rt.exe"}},
		[]*domain.ModelEntry{{ID: "m-import", Name: "M", RuntimeID: "rt-import"}},
		[]*domain.PipelineEntry{},
	)
	if err != nil {
		t.Fatalf("ImportGraph: %v", err)
	}
	if plan == nil {
		t.Fatal("ImportGraph returned nil plan")
	}

	l, _ := repo.ListCommands()
	if len(l) != 1 || l[0].Name != "survives" || l[0].TargetID != "m-target" {
		t.Fatalf("import must leave existing commands intact: %+v", l)
	}
}
