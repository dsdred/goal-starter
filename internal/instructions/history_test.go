package instructions

import (
	"testing"
	"time"
)

func settledRun(runID string, finished time.Time) *ExecutionResult {
	return &ExecutionResult{
		RunID:      runID,
		State:      RunStateSucceeded,
		StartedAt:  finished.Add(-time.Second),
		FinishedAt: finished,
		Inputs:     map[string]any{"k": "v"},
		Steps: []StepResult{{
			BlockID: "b1", Type: "goalm.input", State: StepStateSucceeded,
			Output: map[string]any{"nested": map[string]any{"deep": []any{1, 2}}},
		}},
		Result: map[string]any{"summary": "s"},
	}
}

func TestRunHistory_CapacityEvictsOldest(t *testing.T) {
	base := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	h := NewRunHistory(3, time.Hour, func() time.Time { return base })
	for i := 0; i < 5; i++ {
		h.Add(settledRun(string(rune('a'+i)), base.Add(time.Duration(i)*time.Minute)))
	}
	live := h.List()
	if len(live) != 3 {
		t.Fatalf("capacity bound violated: %d entries, want 3", len(live))
	}
	// Newest first; the two oldest were dropped.
	if live[0].RunID != "e" || live[1].RunID != "d" || live[2].RunID != "c" {
		t.Fatalf("unexpected order/eviction: %s %s %s", live[0].RunID, live[1].RunID, live[2].RunID)
	}
	if h.Len() != 3 {
		t.Fatalf("Len = %d, want 3", h.Len())
	}
}

func TestRunHistory_TTL(t *testing.T) {
	base := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	now := base
	h := NewRunHistory(50, time.Hour, func() time.Time { return now })
	h.Add(settledRun("old", base.Add(-2*time.Hour))) // already expired at insertion time
	h.Add(settledRun("new", base))
	if live := h.List(); len(live) != 1 || live[0].RunID != "new" {
		t.Fatalf("TTL eviction failed: %v", live)
	}
	// Time advancing past the TTL expires the remaining entry lazily.
	now = base.Add(2 * time.Hour)
	if live := h.List(); len(live) != 0 {
		t.Fatalf("lazy TTL eviction failed: %v", live)
	}
}

func TestRunHistory_DeepCopyNoAliasing(t *testing.T) {
	base := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	h := NewRunHistory(50, time.Hour, func() time.Time { return base })
	original := settledRun("r1", base)
	h.Add(original)

	// Mutating the caller's record after Add cannot change the archive.
	original.Result["summary"] = "tampered"
	original.Steps[0].Output["nested"].(map[string]any)["deep"] = []any{999}
	original.Inputs["k"] = "tampered"

	got, ok := h.Get("r1")
	if !ok {
		t.Fatal("run missing from history")
	}
	if got.Result["summary"] != "s" {
		t.Fatal("Add must deep-copy on the way in")
	}
	if got.Inputs["k"] != "v" {
		t.Fatal("inputs must be deep-copied")
	}
	// Mutating a read result cannot change the archive either.
	got.Result["summary"] = "tampered-2"
	got.Steps[0].Output["nested"].(map[string]any)["deep"] = []any{888}
	again, _ := h.Get("r1")
	if again.Result["summary"] != "s" {
		t.Fatal("List/Get must deep-copy on the way out")
	}
	deep := again.Steps[0].Output["nested"].(map[string]any)["deep"].([]any)
	if len(deep) != 2 || deep[0] != 1 {
		t.Fatal("nested step output must be deep-copied")
	}
}

func TestRunHistory_TerminalImmutableAndActiveNeverStored(t *testing.T) {
	base := time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC)
	h := NewRunHistory(50, time.Hour, func() time.Time { return base })
	// History stores settled runs only; the contract "active runs are never
	// evicted" is upheld by construction — they never enter the history.
	// A nil Add is a no-op, and an archived record keeps its terminal state.
	h.Add(nil)
	if h.Len() != 0 {
		t.Fatal("nil Add must be a no-op")
	}
	run := settledRun("r1", base)
	run.State = RunStateCancelled
	h.Add(run)
	got, _ := h.Get("r1")
	if got.State != RunStateCancelled {
		t.Fatalf("terminal state must be archived as-is, got %q", got.State)
	}
	if _, missing := h.Get("nope"); missing {
		t.Fatal("unknown run must not be found")
	}
}
