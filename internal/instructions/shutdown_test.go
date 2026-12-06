package instructions

import (
	"context"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
)

// shutdownHarness builds two runs held in an unrecallable gated delegated
// call (holdAfterCancel — the ratified delegation clarification): the
// deterministic fixture for "delegated work in flight at shutdown", where a
// cancelled context must NOT free the run before the delegate drains.
func shutdownHarness(t *testing.T) (*harness, chan struct{}, *RunHandle, *RunHandle) {
	t.Helper()
	h := newHarness(t, 0)
	gate := make(chan struct{})
	h.cmds.gate = gate
	h.cmds.holdAfterCancel = true

	mkDef := func(id, name string) {
		def := buildInstruction(id, name,
			[]domain.InstructionBlock{
				block("cmd1", domain.BlockTypeCommandRunSaved, map[string]any{"command_id": "cmd-" + id}),
				block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
					map[string]any{"name": "accepted", "source": "{{blocks.cmd1.output.accepted}}"},
				}}),
			},
			[]domain.InstructionEdge{edge("cmd1", "out1")})
		h.store.put(def)
	}
	mkDef("i-1", "shutdown-one")
	mkDef("i-2", "shutdown-two")

	h1 := h.start(t, "i-1", nil, runSubject())
	h2 := h.start(t, "i-2", nil, runSubject())

	// Barrier: both runs must be INSIDE the gated delegate call before the
	// shutdown leg — poll the fake's attempt counter, never a wall-clock
	// sleep (the settled run must never be a timing artifact).
	deadline := time.After(10 * time.Second)
	for {
		_, saved := h.cmds.counts()
		if saved == 2 {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("gated saved-command calls never reached 2 (got %d)", saved)
		case <-time.After(5 * time.Millisecond):
		}
	}
	return h, gate, h1, h2
}

// TestEngine_ShutdownCancelsActiveAndDrainsBounded: Shutdown marks every
// non-terminal run cancelled (first-wins), cancels their contexts and waits
// for the settle — bounded by the caller's ctx. A run whose goroutine is
// still draining keeps its admission slot until settle; Shutdown must return
// at the deadline instead of hanging.
func TestEngine_ShutdownCancelsActiveAndDrainsBounded(t *testing.T) {
	h, gate, h1, h2 := shutdownHarness(t)

	// Bounded leg: a 100 ms deadline while both runs drain. Shutdown must
	// return (never hang) and both runs must already report `cancelled`.
	ctx, cancel := context.WithTimeout(context.Background(), 100*time.Millisecond)
	defer cancel()
	start := time.Now()
	h.engine.Shutdown(ctx)
	if elapsed := time.Since(start); elapsed > 5*time.Second {
		t.Fatalf("Shutdown returned after %s, want bounded by the 100ms ctx", elapsed)
	}
	for _, hd := range []*RunHandle{h1, h2} {
		r := h.mustState(t, hd.RunID, RunStateCancelled)
		if r.Error != "run_cancelled" {
			t.Fatalf("shutdown reason = %q, want run_cancelled", r.Error)
		}
	}
	// Slots are held while the goroutines drain (settle releases them).
	if active := h.engine.ListActiveRuns(); len(active) != 2 {
		t.Fatalf("active during drain = %d, want 2", len(active))
	}

	// Releasing the gate lets the blocked Report return; the runs settle as
	// cancelled and the slots are released.
	close(gate)
	waitForDone(t, h.engine, h1, 10*time.Second)
	waitForDone(t, h.engine, h2, 10*time.Second)
	for _, hd := range []*RunHandle{h1, h2} {
		h.mustState(t, hd.RunID, RunStateCancelled)
	}
	if active := h.engine.ListActiveRuns(); len(active) != 0 {
		t.Fatalf("active after settle = %d, want 0", len(active))
	}
	// The archived record keeps the first-wins terminal state.
	for _, hd := range []*RunHandle{h1, h2} {
		r, err := h.engine.GetRun(hd.RunID)
		if err != nil || r.State != RunStateCancelled {
			t.Fatalf("archived run = %v, %v", r, err)
		}
	}
}

// TestEngine_ShutdownEmitsNoAuditAndIsIdempotent: application exit is a
// lifecycle action, not a user cancellation — Shutdown must never write an
// `instruction.run.cancel` audit record, and repeat/empty calls are no-ops.
func TestEngine_ShutdownEmitsNoAuditAndIsIdempotent(t *testing.T) {
	h, gate, h1, h2 := shutdownHarness(t)

	// Release the blocked calls after a short delay so the deadline-less
	// Shutdown drain can complete; Shutdown itself stays synchronous.
	go func() { time.Sleep(20 * time.Millisecond); close(gate) }()
	h.engine.Shutdown(context.Background())

	waitForDone(t, h.engine, h1, 10*time.Second)
	waitForDone(t, h.engine, h2, 10*time.Second)
	h.mustState(t, h1.RunID, RunStateCancelled)
	h.mustState(t, h2.RunID, RunStateCancelled)

	// Repeat shutdown (no active runs) and shutdown of an idle engine are
	// no-ops; neither emits a cancellation audit event.
	h.engine.Shutdown(context.Background())
	idle := newHarness(t, 0)
	idle.engine.Shutdown(context.Background())

	for _, ev := range h.audit.events() {
		if ev == "instruction.run.cancel" {
			t.Fatal("Shutdown must not emit instruction.run.cancel")
		}
	}
	for _, ev := range idle.audit.events() {
		if ev == "instruction.run.cancel" {
			t.Fatal("idle Shutdown must not emit instruction.run.cancel")
		}
	}
}
