package instructions

import (
	"sync"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
)

// TestSettleKeepsRunVisibleBetweenStores (owner task 2026-12-08; TEST-FLAKE
// signature 17): an admitted run must stay visible through GetRun for the
// WHOLE of its settle transition — the active→history handover must never
// open a window where the record exists in neither store. Deterministic
// RED/GREEN: settleHook freezes the settling goroutine exactly at the
// observation point. Pre-fix the hook runs after delete(active) but before
// history.Add, so GetRun answers 404 run_not_found; post-fix the archive
// happens under the engine lock before the hook, so GetRun answers 200.
func TestSettleKeepsRunVisibleBetweenStores(t *testing.T) {
	h := newHarness(t, 8)
	def := buildInstruction("i-settle-vis", "settle-vis",
		[]domain.InstructionBlock{
			block("in1", domain.BlockTypeInput, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "result", "source": "{{blocks.in1.output.values}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("in1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{{Name: "result", Type: domain.InstructionInputTypeJSON}}
	h.store.put(def)

	hookEntered := make(chan string, 1)
	hookRelease := make(chan struct{})
	var releaseOnce sync.Once
	release := func() { releaseOnce.Do(func() { close(hookRelease) }) }
	settleHook = func(runID string) {
		hookEntered <- runID
		<-hookRelease
	}
	hd := h.start(t, "i-settle-vis", nil, runSubject())
	t.Cleanup(func() {
		release()
		<-hd.Done
		settleHook = nil
	})

	select {
	case got := <-hookEntered:
		if got != hd.RunID {
			t.Fatalf("settle hook observed %q, want %q", got, hd.RunID)
		}
	case <-time.After(10 * time.Second):
		t.Fatalf("settle hook never fired for %s", hd.RunID)
	}
	// The record must be visible mid-settle, in every state.
	if _, err := h.engine.GetRun(hd.RunID); err != nil {
		t.Fatalf("GetRun mid-settle = %v (run_not_found window between active and history)", err)
	}
	release()
	waitForDone(t, h.engine, hd, 10*time.Second)
	if r := h.mustState(t, hd.RunID, RunStateSucceeded); r.RunID != hd.RunID {
		t.Fatalf("archived record identity lost: %v", r)
	}
}
