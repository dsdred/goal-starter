package instructions

import (
	"context"
	"reflect"
	"sync"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
)

// rollback_test.go pins the ADR 029 D-6 «No automatic rollback» clause
// (docs/adr/029-instructions-visual-editor.md:102) as DIRECT evidence rather
// than as an indirect consequence of the dispatch accounting: an external
// effect that a delegated COMMAND already produced MUST still be in place
// after the run reaches a terminal state by cancellation or by timeout.
//
// The proof is deliberately two-part, because either part alone is weak:
//
//   - behavioural: the lifecycle seam receives EXACTLY ONE ordered call for
//     the whole run, and the recorded external effect is still present after
//     the terminal decision and after the run settles. A rollback would have
//     to be expressed as a further seam call, so an unchanged call log plus an
//     unchanged effect is the engine's half of the guarantee;
//   - structural: the CommandDelegate seam's method set is exactly
//     {Dispatch, ExecuteSavedCommand}. No reversal method exists, so the
//     engine has no API through which a rollback could be requested. This leg
//     is what makes the behavioural leg non-circular — a fake that simply
//     never un-starts its own effect would satisfy the first leg by itself.
//
// Together they state the ratified clarification C: a dispatched COMMAND
// cannot be recalled, and the engine never promises an external operation
// stopped.

// rollbackFake is a controlled CommandDelegate that models a persistent
// external side effect: the target it dispatches against becomes "started" and
// stays started until something explicitly stops it. The effect is recorded at
// ATTEMPT time (before the gate wait) so it demonstrably exists while the run
// is still in flight and can be re-observed afterwards.
type rollbackFake struct {
	mu sync.Mutex
	// gate is closed by the test to release the unstoppable delegate.
	gate chan struct{}
	// started is the external-effect registry: target ID -> started.
	started map[string]bool
	// calls is the ordered log of EVERY seam invocation, reversal or not.
	calls []string
}

func newRollbackFake() *rollbackFake {
	return &rollbackFake{gate: make(chan struct{}), started: map[string]bool{}}
}

// block mimics the ratified delegation clarification: once the call has been
// attempted it keeps blocking EVEN AFTER the run context is cancelled, then
// reports the cancellation. The effect is never undone by this path.
func (f *rollbackFake) block(ctx context.Context) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	select {
	case <-f.gate:
		return ctx.Err()
	case <-ctx.Done():
		<-f.gate
		return ctx.Err()
	}
}

func (f *rollbackFake) Dispatch(ctx context.Context, req CommandDispatchRequest) (CommandDispatchOutcome, error) {
	f.mu.Lock()
	f.calls = append(f.calls, "Dispatch:"+req.Token+":"+req.TargetID)
	f.started[req.TargetID] = true
	f.mu.Unlock()
	if err := f.block(ctx); err != nil {
		return CommandDispatchOutcome{}, err
	}
	return CommandDispatchOutcome{Command: req.Token, TargetID: req.TargetID, Accepted: true, Status: "accepted"}, nil
}

func (f *rollbackFake) ExecuteSavedCommand(ctx context.Context, commandID string) (CommandDispatchOutcome, error) {
	f.mu.Lock()
	f.calls = append(f.calls, "ExecuteSavedCommand:"+commandID)
	f.started[commandID] = true
	f.mu.Unlock()
	if err := f.block(ctx); err != nil {
		return CommandDispatchOutcome{}, err
	}
	return CommandDispatchOutcome{Command: commandID, Accepted: true, Status: "accepted"}, nil
}

// startedTarget reports whether the external effect is in place for one target.
func (f *rollbackFake) startedTarget(targetID string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.started[targetID]
}

// callLog returns the ordered seam invocation log.
func (f *rollbackFake) callLog() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]string(nil), f.calls...)
}

// awaitEffect blocks until the delegated block has reached the seam and
// produced its effect (a state-based barrier, never a wall-clock guess).
func (f *rollbackFake) awaitEffect(t *testing.T, targetID string) {
	t.Helper()
	deadline := time.After(10 * time.Second)
	for {
		if f.startedTarget(targetID) {
			return
		}
		select {
		case <-deadline:
			t.Fatalf("the delegated block never reached the lifecycle seam for %q", targetID)
		case <-time.After(5 * time.Millisecond):
		}
	}
}

// newRollbackHarness wires an engine over a test-owned lifecycle seam. The
// shared harness keeps its own *fakeCommands in the cmds field, which this
// proof does not use, so the engine is built directly over the given delegate.
func newRollbackHarness(t *testing.T, cmds CommandDelegate) *harness {
	t.Helper()
	reg, err := MVPRegistry()
	if err != nil {
		t.Fatalf("MVPRegistry: %v", err)
	}
	h := &harness{
		reg:   reg,
		store: newFakeStore(),
		insts: &fakeInstances{},
		pipes: &fakePipelines{pipelines: map[string]*domain.PipelineEntry{}},
		res:   &fakeResources{},
		audit: &fakeAudit{},
	}
	h.engine = requireEngine(t, EngineDeps{
		Store:          h.store,
		Commands:       cmds,
		Instances:      h.insts,
		Pipelines:      h.pipes,
		Resources:      h.res,
		Audit:          h.audit,
		Registry:       h.reg,
		GlobalRunLimit: 0,
	})
	return h
}

// rollbackDefinition builds a one-delegation Definition: a COMMAND block that
// dispatches model.start against target, then an output block that never runs
// once the terminal decision lands.
func rollbackDefinition(t *testing.T, id, name, target string) *domain.InstructionEntry {
	t.Helper()
	def := buildInstruction(id, name,
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandDispatch, map[string]any{
				"command":   "model.start",
				"target_id": target,
			}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "target", "source": "{{blocks.cmd1.output.target_id}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{{Name: "target", Type: domain.InstructionInputTypeString}}
	return def
}

// assertNoRollbackSeamExists is the structural half of the proof.
func assertNoRollbackSeamExists(t *testing.T) {
	t.Helper()
	iface := reflect.TypeOf((*CommandDelegate)(nil)).Elem()
	got := map[string]bool{}
	for i := 0; i < iface.NumMethod(); i++ {
		got[iface.Method(i).Name] = true
	}
	want := map[string]bool{"Dispatch": true, "ExecuteSavedCommand": true}
	if len(got) != len(want) {
		t.Fatalf("CommandDelegate seam = %v, want exactly %v: a reversal method would make an implicit rollback expressible", got, want)
	}
	for name := range want {
		if !got[name] {
			t.Fatalf("CommandDelegate seam = %v, want exactly %v", got, want)
		}
	}
}

// assertEffectSurvived asserts the three observable halves of the guarantee for
// one settled run: the external effect is still in place, the seam saw exactly
// the single acceptance, and the run carries no success claim.
func assertEffectSurvived(t *testing.T, f *rollbackFake, r *ExecutionResult, target string) {
	t.Helper()
	if !f.startedTarget(target) {
		t.Fatalf("implicit rollback: the external effect for %q was undone after the terminal decision", target)
	}
	want := "Dispatch:model.start:" + target
	if log := f.callLog(); len(log) != 1 || log[0] != want {
		t.Fatalf("seam call log = %v, want exactly one acceptance [%q]: a rollback would appear as a further call", log, want)
	}
	if len(r.Steps) != 1 || r.Steps[0].BlockID != "cmd1" {
		t.Fatalf("the dispatched step must survive the terminal state: %v", r.Steps)
	}
	if len(r.Result) != 0 {
		t.Fatalf("a terminal run that never reached the output block must carry no result: %v", r.Result)
	}
	assertNoRollbackSeamExists(t)
}

// TestEngine_NoImplicitRollbackOnCancel is the direct cancel leg: the effect a
// dispatched COMMAND already produced survives the cancellation, the seam is
// never called again, and the dispatched step keeps its truthful record.
func TestEngine_NoImplicitRollbackOnCancel(t *testing.T) {
	const target = "m-i6-rollback-cancel"
	f := newRollbackFake()
	h := newRollbackHarness(t, f)
	h.store.put(rollbackDefinition(t, "i-rb-cancel", "rollback-cancel", target))

	hd := h.start(t, "i-rb-cancel", nil, runSubject())
	f.awaitEffect(t, target)

	if err := h.engine.CancelRun(context.Background(), runSubject(), hd.RunID); err != nil {
		t.Fatalf("CancelRun: %v", err)
	}
	// The terminal decision is immediate and first-wins, while the executor is
	// still inside the unstoppable delegate call.
	h.mustState(t, hd.RunID, RunStateCancelled)

	close(f.gate)
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateCancelled)
	if r.Error != "run_cancelled" {
		t.Fatalf("error = %q, want run_cancelled", r.Error)
	}

	assertEffectSurvived(t, f, r, target)
}

// TestEngine_NoImplicitRollbackOnTimeout is the timeout leg: the same
// guarantee when the terminal decision comes from the per-run timeout instead
// of a cancellation.
func TestEngine_NoImplicitRollbackOnTimeout(t *testing.T) {
	const target = "m-i6-rollback-timeout"
	f := newRollbackFake()
	h := newRollbackHarness(t, f)

	def := rollbackDefinition(t, "i-rb-timeout", "rollback-timeout", target)
	def.Execution.TimeoutSeconds = 1
	h.store.put(def)

	hd := h.start(t, "i-rb-timeout", nil, runSubject())
	f.awaitEffect(t, target)

	// Wait for the timeout to mark the terminal state while the executor is
	// still inside the gated, unstoppable delegate call.
	deadline := time.After(15 * time.Second)
	for {
		r, err := h.engine.GetRun(hd.RunID)
		if err == nil && r.State == RunStateTimeout {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("run never reached the timeout state (last %v %v)", r, err)
		case <-time.After(20 * time.Millisecond):
		}
	}

	close(f.gate)
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateTimeout)
	if r.Error != "run_timeout" {
		t.Fatalf("error = %q, want run_timeout", r.Error)
	}

	assertEffectSurvived(t, f, r, target)
}
