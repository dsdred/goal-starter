package instructions

import (
	"context"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/resource"
)

// PROCESS-STOP-CANCEL-01 P8 — cancel != rollback.
//
// An instruction that successfully started a model and is then cancelled must
// NOT stop that model. The construction follows the ratified clarification C: a
// dispatched COMMAND cannot be recalled, and the engine never promises an
// external operation stopped, so a cancellation leaves every effect the run
// already produced in place.
//
// The Definition is deliberately shaped so the cancellation lands BETWEEN a
// completed start and a later stop of the SAME target:
//
//	cmd1 (model.start target) → q1 (query.resources, gated) → cmd2 (model.stop
//	target) → out1
//
// Both barriers are state-based, never a wall-clock guess:
//   - the engine has finished cmd1 and entered q1 once the fake resource
//     provider recorded a call (q1 is only scheduled after cmd1 completed);
//   - the run is cancelled while the executor is parked inside the gated q1, so
//     cmd2 can only be reached after the gate is released;
//   - after the release the engine must not schedule cmd2, because the run is
//     already terminal.
//
// The assertion is the seam call log: exactly one model.start for the target and
// ZERO model.stop. A rollback would have to appear as a further seam call.
func TestEngine_CancelDoesNotStopAnAlreadyStartedModel(t *testing.T) {
	const target = "m-p01-hold"

	h := newHarness(t, 0)
	gate := make(chan struct{})
	h.res.gate = gate
	h.res.report = resource.ResourceReport{State: resource.StateOK}

	def := buildInstruction("i-p01-cancel", "p01-cancel-no-rollback",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandDispatch, map[string]any{
				"command":   "model.start",
				"target_id": target,
			}),
			block("q1", domain.BlockTypeQueryResources, nil),
			block("cmd2", domain.BlockTypeCommandDispatch, map[string]any{
				"command":   "model.stop",
				"target_id": target,
			}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "q1"), edge("q1", "cmd2"), edge("cmd2", "out1")})
	h.store.put(def)

	hd := h.start(t, "i-p01-cancel", nil, runSubject())

	// Barrier 1: cmd1 completed and the executor reached the gated query block.
	p01AwaitResourceCall(t, h)

	// Barrier 2 is the cancellation itself, issued while the executor is parked.
	if err := h.engine.CancelRun(context.Background(), runSubject(), hd.RunID); err != nil {
		t.Fatalf("CancelRun: %v", err)
	}
	h.mustState(t, hd.RunID, RunStateCancelled)

	close(gate) // release the query block; cmd2 must never be scheduled
	waitForDone(t, h.engine, hd, 10*time.Second)

	r := h.mustState(t, hd.RunID, RunStateCancelled)
	if r.Error != "run_cancelled" {
		t.Fatalf("error = %q, want run_cancelled", r.Error)
	}

	// The start really did complete before the cancellation: its step is
	// recorded as succeeded, so "the run already started this model" is a fact
	// of the record, not an assumption of the test.
	cmd1 := p01FindStep(t, r, "cmd1")
	if cmd1.State != StepStateSucceeded {
		t.Fatalf("cmd1 step state = %q (error %q), want %q: the start must have completed before the cancel",
			cmd1.State, cmd1.Error, StepStateSucceeded)
	}

	// The seam saw the start and NO stop.
	starts, stops := p01CountDispatches(t, h.cmds, target)
	if starts != 1 {
		t.Errorf("model.start dispatches for %q = %d, want 1", target, starts)
	}
	if stops != 0 {
		t.Errorf("model.stop dispatches for %q = %d, want 0: cancelling a run must not "+
			"roll back a model the run had already started successfully", target, stops)
	}
}

// p01AwaitResourceCall blocks until the fake resource provider recorded a call,
// which proves the executor finished cmd1 and entered the gated q1.
func p01AwaitResourceCall(t *testing.T, h *harness) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		h.res.mu.Lock()
		calls := h.res.calls
		h.res.mu.Unlock()
		if calls >= 1 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("the executor never reached the gated query block: cmd1 did not complete")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// p01CountDispatches counts the seam attempts for one command token and target.
func p01CountDispatches(t *testing.T, f *fakeCommands, target string) (starts int, stops int) {
	t.Helper()
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.dispatchAttempts {
		if c.TargetID != target {
			continue
		}
		switch c.Token {
		case "model.start":
			starts++
		case "model.stop":
			stops++
		}
	}
	return starts, stops
}

// p01FindStep returns the recorded step for one block id.
func p01FindStep(t *testing.T, r *ExecutionResult, blockID string) StepResult {
	t.Helper()
	for _, s := range r.Steps {
		if s.BlockID == blockID {
			return s
		}
	}
	t.Fatalf("no step recorded for block %q: %v", blockID, r.Steps)
	return StepResult{}
}
