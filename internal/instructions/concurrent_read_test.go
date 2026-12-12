package instructions

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
)

// TestExecutionResultConcurrentReadDuringRun is the INST-RACE-01 regression
// for the CI data race (run 48864540590, job «Test (Linux, race)»): the
// engine's skipped-step recording mutated ar.result.Steps WITHOUT holding
// Engine.mu, while GetRun/ListActiveRuns deep-copy the same result UNDER the
// lock — the activeRun contract is "result is mutated only under Engine.mu".
//
// The test holds the run mid-flight deterministically (the gated query-block
// fake records the attempt before waiting on the gate), then reads GetRun
// concurrently while the executor records the SKIP step of the false branch,
// and only then releases the gate. Under -race the pre-fix bytes report a
// DATA RACE (the test fails); with every ar.result mutation under Engine.mu
// the reads are ordered by the mutex and the test passes.
func TestExecutionResultConcurrentReadDuringRun(t *testing.T) {
	h := newHarness(t, 0)
	gate := make(chan struct{})
	h.insts.gate = gate
	var closeGate sync.Once

	def := buildInstruction("i-race", "race",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryInstances, map[string]any{"model_id": "m-1"}),
			block("cond", domain.BlockTypeLogicCondition, map[string]any{"op": "eq", "left": "{{blocks.q1.output.count}}", "right": float64(1)}),
			block("skipbranch", domain.BlockTypeLogicSetVar, map[string]any{"name": "branch", "value": "taken"}),
		},
		[]domain.InstructionEdge{
			edge("q1", "cond"),
			portEdge("cond", domain.BlockPortTrue, "skipbranch"),
		},
	)
	h.store.put(def)

	handle, err := h.engine.StartRun(context.Background(), runSubject(), "i-race", nil)
	if err != nil {
		t.Fatalf("StartRun: %v", err)
	}
	t.Cleanup(func() {
		_ = h.engine.CancelRun(context.Background(), runSubject(), handle.RunID)
		closeGate.Do(func() { close(gate) })
		waitForDone(t, h.engine, handle, 10*time.Second)
	})

	// Wait until the query block is in flight: the fake records the attempt
	// BEFORE waiting on the gate, so calls==1 is a proven precondition, not
	// a timing guess.
	inFlight := false
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		h.insts.mu.Lock()
		n := h.insts.calls
		h.insts.mu.Unlock()
		if n == 1 {
			inFlight = true
			break
		}
		time.Sleep(time.Millisecond)
	}
	if !inFlight {
		t.Fatal("query block never reached the gate")
	}

	// Concurrent reader: spin GetRun (the same deep-copy path the HTTP
	// handler uses) for the whole remaining run window.
	var reads atomic.Int64
	stop := make(chan struct{})
	readerDone := make(chan struct{})
	go func() {
		defer close(readerDone)
		for {
			select {
			case <-stop:
				return
			default:
			}
			if _, err := h.engine.GetRun(handle.RunID); err != nil {
				t.Errorf("GetRun during run: %v", err)
				return
			}
			reads.Add(1)
		}
	}()

	// Precondition (not a race-timing delay): the reader must have observed
	// the run at least once before the release, so the concurrent window
	// covering the skipped-step append is PROVEN non-empty even on a loaded
	// scheduler that does not run the goroutine immediately.
	readDeadline := time.Now().Add(5 * time.Second)
	for reads.Load() == 0 && time.Now().Before(readDeadline) {
		time.Sleep(time.Millisecond)
	}

	// Release the run: q1 reports 0 instances, the condition is false and
	// the executor records the skipped true-branch step while the reader is
	// still spinning.
	closeGate.Do(func() { close(gate) })
	waitForDone(t, h.engine, handle, 10*time.Second)
	close(stop)
	<-readerDone

	if reads.Load() == 0 {
		t.Fatal("reader window was empty — the test proved nothing")
	}

	r, err := h.engine.GetRun(handle.RunID)
	if err != nil {
		t.Fatalf("GetRun after settle: %v", err)
	}
	if r.State != RunStateSucceeded {
		t.Fatalf("state = %q, want %q", r.State, RunStateSucceeded)
	}
	found := false
	for _, s := range r.Steps {
		if s.BlockID == "skipbranch" {
			found = true
			if s.State != StepStateSkipped {
				t.Errorf("skipbranch state = %q, want %q", s.State, StepStateSkipped)
			}
		}
	}
	if !found {
		t.Error("skipped true-branch step was never recorded")
	}
}
