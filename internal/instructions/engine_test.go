package instructions

import (
	"context"
	"encoding/json"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/resource"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// harness wires an engine over the fake seams.
type harness struct {
	engine *Engine
	reg    *Registry
	store  *fakeStore
	cmds   *fakeCommands
	insts  *fakeInstances
	pipes  *fakePipelines
	res    *fakeResources
	audit  *fakeAudit
}

func newHarness(t *testing.T, limit int) *harness {
	t.Helper()
	reg, err := MVPRegistry()
	if err != nil {
		t.Fatalf("MVPRegistry: %v", err)
	}
	h := &harness{
		reg:   reg,
		store: newFakeStore(),
		cmds:  newFakeCommands(),
		insts: &fakeInstances{},
		pipes: &fakePipelines{pipelines: map[string]*domain.PipelineEntry{}},
		res:   &fakeResources{},
		audit: &fakeAudit{},
	}
	deps := EngineDeps{
		Store:          h.store,
		Commands:       h.cmds,
		Instances:      h.insts,
		Pipelines:      h.pipes,
		Resources:      h.res,
		Audit:          h.audit,
		Registry:       h.reg,
		GlobalRunLimit: limit,
	}
	e, err := NewEngine(deps)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	h.engine = e
	return h
}

func (h *harness) start(t *testing.T, instrID string, args map[string]any, subj *Subject) *RunHandle {
	t.Helper()
	hd, err := h.engine.StartRun(context.Background(), subj, instrID, args)
	if err != nil {
		t.Fatalf("StartRun: %v", err)
	}
	return hd
}

func (h *harness) mustState(t *testing.T, runID, want string) *ExecutionResult {
	t.Helper()
	r, err := h.engine.GetRun(runID)
	if err != nil {
		t.Fatalf("GetRun(%s): %v", runID, err)
	}
	if r.State != want {
		t.Fatalf("run state = %q (error %q), want %q", r.State, r.Error, want)
	}
	return r
}

func assertAPIError(t *testing.T, err error, code apierrors.Code, prefix string) {
	t.Helper()
	var apiErr *apierrors.APIError
	if !errors.As(err, &apiErr) {
		t.Fatalf("want APIError %s, got %v", code, err)
	}
	if apiErr.Code != code {
		t.Fatalf("code = %s, want %s", apiErr.Code, code)
	}
	if prefix != "" && !strings.HasPrefix(apiErr.Message, prefix) {
		t.Fatalf("message = %q, want prefix %q", apiErr.Message, prefix)
	}
}

func TestNewEngine_RequiresStoreAndRegistry(t *testing.T) {
	if _, err := NewEngine(EngineDeps{}); err == nil {
		t.Fatal("nil Store must fail")
	}
	reg, _ := MVPRegistry()
	if _, err := NewEngine(EngineDeps{Store: newFakeStore()}); err == nil {
		t.Fatal("nil Registry must fail")
	}
	if _, err := NewEngine(EngineDeps{Store: newFakeStore(), Registry: reg}); err != nil {
		t.Fatalf("valid deps failed: %v", err)
	}
}

// TestEngine_HappyPathAndAudit is the base end-to-end: input -> query ->
// output with a structured result and the identifier-only admission audit.
func TestEngine_HappyPathAndAudit(t *testing.T) {
	h := newHarness(t, 0)
	ram := int64(8 * 1024 * 1024 * 1024)
	h.res.report = resource.ResourceReport{
		State: resource.StateOK,
		System: &resource.SystemResources{
			RAM: resource.SystemRAM{Total: resource.MeasuredReading(ram, resource.UnitBytes, "sys")},
		},
	}
	def := buildInstruction("i-1", "happy",
		[]domain.InstructionBlock{
			block("in1", domain.BlockTypeInput, nil),
			block("q1", domain.BlockTypeQueryResources, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("in1", "q1"), edge("q1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{{Name: "state", Type: domain.InstructionInputTypeString}}
	h.store.put(def)

	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Result["state"] != "ok" {
		t.Fatalf("result = %v", r.Result)
	}
	if r.InstructionID != "i-1" || r.Revision != 1 {
		t.Fatalf("snapshot identity lost: %v", r)
	}
	if len(r.Steps) != 3 {
		t.Fatalf("expected 3 steps, got %d", len(r.Steps))
	}
	rec, ok := h.audit.last("instruction.run")
	if !ok {
		t.Fatal("instruction.run audit missing")
	}
	if rec.Detail["instruction_id"] != "i-1" || rec.Detail["run_id"] != hd.RunID || rec.Detail["revision"] != "1" {
		t.Fatalf("audit detail = %v", rec.Detail)
	}
	// The settled run is archived and no longer active.
	if active := h.engine.ListActiveRuns(); len(active) != 0 {
		t.Fatalf("active runs after settle: %d", len(active))
	}
	if _, err := h.engine.GetRun(hd.RunID); err != nil {
		t.Fatalf("archived run must be readable: %v", err)
	}
}

func TestEngine_AdmissionRejections(t *testing.T) {
	h := newHarness(t, 0)
	def := buildInstruction("i-1", "adm",
		[]domain.InstructionBlock{block("in1", domain.BlockTypeInput, nil)}, nil)
	h.store.put(def)

	_, err := h.engine.StartRun(context.Background(), nil, "i-1", nil)
	assertAPIError(t, err, apierrors.CodeForbidden, "permission_denied")
	_, err = h.engine.StartRun(context.Background(), testSubject(), "i-1", nil)
	assertAPIError(t, err, apierrors.CodeForbidden, "permission_denied")
	_, err = h.engine.StartRun(context.Background(), runSubject(), "missing", nil)
	assertAPIError(t, err, apierrors.CodeNotFound, "instruction not found")

	// A definition that fails structural validation is rejected with 400.
	bad := buildInstruction("i-2", "bad", []domain.InstructionBlock{{ID: "x", Type: "goalm.nope"}}, nil)
	h.store.put(bad)
	_, err = h.engine.StartRun(context.Background(), runSubject(), "i-2", nil)
	assertAPIError(t, err, apierrors.CodeBadRequest, "unknown_block_type")

	// CancelRun of an unknown run is a bounded 404.
	err = h.engine.CancelRun(context.Background(), runSubject(), "run_nope")
	assertAPIError(t, err, apierrors.CodeNotFound, "run_not_found")
	// GetRun of an unknown run is a bounded 404.
	_, err = h.engine.GetRun("run_nope")
	assertAPIError(t, err, apierrors.CodeNotFound, "run_not_found")
}

func TestEngine_InputValidation(t *testing.T) {
	h := newHarness(t, 0)
	def := buildInstruction("i-1", "inputs_def",
		[]domain.InstructionBlock{
			block("in1", domain.BlockTypeInput, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "model_id", "source": "{{inputs.model_id}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("in1", "out1")},
	)
	def.Inputs = []domain.InstructionInput{
		{Name: "model_id", Type: domain.InstructionInputTypeString, Required: true},
		{Name: "opt", Type: domain.InstructionInputTypeNumber, Default: json.RawMessage(`7`)},
	}
	def.Outputs = []domain.InstructionOutputField{{Name: "model_id", Type: domain.InstructionInputTypeString}}
	h.store.put(def)

	// Missing required input.
	_, err := h.engine.StartRun(context.Background(), runSubject(), "i-1", map[string]any{})
	assertAPIError(t, err, apierrors.CodeBadRequest, "missing_input")
	// Unknown key.
	_, err = h.engine.StartRun(context.Background(), runSubject(), "i-1", map[string]any{"model_id": "m", "nope": 1})
	assertAPIError(t, err, apierrors.CodeBadRequest, "unknown_input")
	// Type mismatch.
	_, err = h.engine.StartRun(context.Background(), runSubject(), "i-1", map[string]any{"model_id": 5})
	assertAPIError(t, err, apierrors.CodeBadRequest, "invalid_input")
	// Oversized string value.
	_, err = h.engine.StartRun(context.Background(), runSubject(), "i-1",
		map[string]any{"model_id": strings.Repeat("x", domain.InstructionMaxArgStringLen+1)})
	assertAPIError(t, err, apierrors.CodeBadRequest, "invalid_input")

	// Happy: the default is applied and visible on the result.
	hd := h.start(t, "i-1", map[string]any{"model_id": "m-1"}, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Inputs["opt"] != float64(7) || r.Inputs["model_id"] != "m-1" {
		t.Fatalf("inputs = %v", r.Inputs)
	}
	if r.Result["model_id"] != "m-1" {
		t.Fatalf("result = %v", r.Result)
	}
}

func TestEngine_PerInstructionAndGlobalAdmission(t *testing.T) {
	h := newHarness(t, 2)
	gate := make(chan struct{})
	h.res.gate = gate
	h.res.report = resource.ResourceReport{State: resource.StateOK}

	mkDef := func(id, name string) {
		def := buildInstruction(id, name,
			[]domain.InstructionBlock{
				block("q1", domain.BlockTypeQueryResources, nil),
				block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
					map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
				}}),
			},
			[]domain.InstructionEdge{edge("q1", "out1")},
		)
		def.Outputs = []domain.InstructionOutputField{{Name: "state", Type: domain.InstructionInputTypeString}}
		h.store.put(def)
	}
	mkDef("i-1", "one")
	mkDef("i-2", "two")
	mkDef("i-3", "three")

	h1 := h.start(t, "i-1", nil, runSubject())
	// Same instruction while active: 409 run_in_flight.
	_, err := h.engine.StartRun(context.Background(), runSubject(), "i-1", nil)
	assertAPIError(t, err, apierrors.CodeConflict, "run_in_flight")
	// Second distinct instruction fits the limit of 2.
	h2 := h.start(t, "i-2", nil, runSubject())
	// Third exceeds the global limit: 409 run_limit_reached.
	_, err = h.engine.StartRun(context.Background(), runSubject(), "i-3", nil)
	assertAPIError(t, err, apierrors.CodeConflict, "run_limit_reached")

	if active := h.engine.ListActiveRuns(); len(active) != 2 {
		t.Fatalf("active = %d, want 2", len(active))
	}
	// While active, GetRun reports the running state.
	r, err := h.engine.GetRun(h1.RunID)
	if err != nil || r.State != RunStateRunning {
		t.Fatalf("active GetRun = %v, %v", r, err)
	}

	close(gate)
	waitForDone(t, h.engine, h1, 10*time.Second)
	waitForDone(t, h.engine, h2, 10*time.Second)
	if active := h.engine.ListActiveRuns(); len(active) != 0 {
		t.Fatalf("active after settle = %d", len(active))
	}
	// Slots are released: a fresh run of the same instruction is admitted.
	h3 := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, h3, 10*time.Second)
	h.mustState(t, h3.RunID, RunStateSucceeded)
}

func TestEngine_SnapshotIsolation(t *testing.T) {
	h := newHarness(t, 0)
	gate := make(chan struct{})
	h.cmds.gate = gate
	h.cmds.savedResult = func(string) (CommandDispatchOutcome, error) {
		return CommandDispatchOutcome{Accepted: true, Status: "accepted"}, nil
	}
	def := buildInstruction("i-1", "snap",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandRunSaved, map[string]any{"command_id": "cmd-1"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "status", "source": "{{blocks.cmd1.output.status}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{{Name: "status", Type: domain.InstructionInputTypeString}}
	h.store.put(def)
	hd := h.start(t, "i-1", nil, runSubject())

	// Mid-run the stored Definition is replaced (a later revision with a
	// different graph). The admitted run must keep executing its snapshot.
	mutated := buildInstruction("i-1", "snap-mutated",
		[]domain.InstructionBlock{
			block("other", domain.BlockTypeInput, nil),
		}, nil)
	mutated.Revision = 99
	h.store.put(mutated)

	close(gate)
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Revision != 1 || r.InstructionName != "snap" {
		t.Fatalf("run must carry the admission snapshot identity: %v", r)
	}
	if len(r.Steps) != 2 || r.Steps[0].BlockID != "cmd1" || r.Steps[1].BlockID != "out1" {
		t.Fatalf("run executed the mutated graph: %v", r.Steps)
	}
	if r.Result["status"] != "accepted" {
		t.Fatalf("result = %v", r.Result)
	}
}

// TestEngine_ConditionalBranchAndORMerge covers the diamond: the condition
// activates exactly one branch, the merge block executes exactly once (after
// its active predecessors finished — sequential topological order), the
// skipped branch produces a skipped step with no output, and no lifecycle
// side effect is duplicated at the merge.
func TestEngine_ConditionalBranchAndORMerge(t *testing.T) {
	h := newHarness(t, 0)
	def := buildInstruction("i-1", "diamond",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryInstances, map[string]any{"model_id": "m-1"}),
			block("cond", domain.BlockTypeLogicCondition, map[string]any{"op": "eq", "left": "{{blocks.q1.output.count}}", "right": float64(1)}),
			block("set_true", domain.BlockTypeLogicSetVar, map[string]any{"name": "branch", "value": "dispatching"}),
			block("act", domain.BlockTypeCommandDispatch, map[string]any{"command": "model.stop", "target_id": "m-1"}),
			block("set_false", domain.BlockTypeLogicSetVar, map[string]any{"name": "branch", "value": "none_running"}),
			block("merge", domain.BlockTypeLogicSetVar, map[string]any{"name": "merged", "value": float64(1)}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "branch", "source": "{{vars.branch}}"},
			}}),
		},
		[]domain.InstructionEdge{
			edge("q1", "cond"),
			portEdge("cond", domain.BlockPortTrue, "set_true"),
			edge("set_true", "act"),
			portEdge("cond", domain.BlockPortFalse, "set_false"),
			edge("act", "merge"),
			edge("set_false", "merge"),
			edge("merge", "out1"),
		},
	)
	def.Outputs = []domain.InstructionOutputField{{Name: "branch", Type: domain.InstructionInputTypeString}}
	h.store.put(def)

	stepIndex := func(r *ExecutionResult, id string) int {
		for i, s := range r.Steps {
			if s.BlockID == id {
				return i
			}
		}
		return -1
	}
	stepState := func(r *ExecutionResult, id string) string {
		for _, s := range r.Steps {
			if s.BlockID == id {
				return s.State
			}
		}
		return ""
	}

	// Leg 1: one matching instance => the condition is TRUE.
	h.insts.list = []*domain.LaunchInstance{instance("i-1", "m-1", domain.InstanceStateRunning, nil, "", nil)}
	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Result["branch"] != "dispatching" {
		t.Fatalf("true branch result = %v", r.Result)
	}
	if stepState(r, "set_false") != StepStateSkipped {
		t.Fatalf("false branch must be skipped: %v", r.Steps)
	}
	if s := r.Steps; stepState(r, "act") != StepStateSucceeded {
		t.Fatalf("true branch dispatch must run: %v", s)
	}
	// The merge ran exactly once, after both branch blocks.
	mergeCount := 0
	for _, s := range r.Steps {
		if s.BlockID == "merge" {
			mergeCount++
		}
	}
	if mergeCount != 1 {
		t.Fatalf("merge must execute exactly once, got %d", mergeCount)
	}
	if stepIndex(r, "merge") < stepIndex(r, "set_true") || stepIndex(r, "merge") < stepIndex(r, "set_false") {
		t.Fatalf("merge must follow its predecessors: %v", r.Steps)
	}
	if n, _ := h.cmds.counts(); n != 1 {
		t.Fatalf("no duplicated side effect at the merge: %d dispatch attempts", n)
	}

	// Leg 2: no matching instance => the condition is FALSE; the merge still
	// runs exactly once (OR-activation from the fired branch only).
	h.insts.list = nil
	hd2 := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd2, 10*time.Second)
	r2 := h.mustState(t, hd2.RunID, RunStateSucceeded)
	if r2.Result["branch"] != "none_running" {
		t.Fatalf("false branch result = %v", r2.Result)
	}
	if stepState(r2, "act") != StepStateSkipped || stepState(r2, "set_true") != StepStateSkipped {
		t.Fatalf("true-branch blocks must be skipped: %v", r2.Steps)
	}
	if stepState(r2, "merge") != StepStateSucceeded {
		t.Fatalf("merge must run via OR-activation: %v", r2.Steps)
	}
	mergeCount = 0
	for _, s := range r2.Steps {
		if s.BlockID == "merge" {
			mergeCount++
		}
	}
	if mergeCount != 1 {
		t.Fatalf("merge must execute exactly once on the false leg too, got %d", mergeCount)
	}
	if n, _ := h.cmds.counts(); n != 1 {
		t.Fatalf("the false leg must not dispatch: %d total attempts", n)
	}
}

func TestEngine_FailurePropagation(t *testing.T) {
	h := newHarness(t, 0)
	h.cmds.savedResult = func(string) (CommandDispatchOutcome, error) {
		return CommandDispatchOutcome{Accepted: false, ErrReason: "launch_in_flight"}, nil
	}
	def := buildInstruction("i-1", "fail",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandRunSaved, map[string]any{"command_id": "cmd-1"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "x", "source": "1"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "out1")},
	)
	h.store.put(def)
	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateFailed)
	if r.Error != "launch_in_flight" {
		t.Fatalf("error = %q", r.Error)
	}
	if len(r.Steps) != 1 || r.Steps[0].State != StepStateFailed {
		t.Fatalf("steps = %v", r.Steps)
	}
	if r.Result != nil {
		t.Fatalf("failed run must not carry a result: %v", r.Result)
	}
}

func TestEngine_BlockPermissionDenied(t *testing.T) {
	h := newHarness(t, 0)
	def := buildInstruction("i-1", "perm",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandDispatch, map[string]any{"command": "model.stop", "target_id": "m-1"}),
		}, nil)
	h.store.put(def)
	// Subject may run instructions but NOT execute commands.
	subj := testSubject(PermInstructionsRun)
	hd := h.start(t, "i-1", nil, subj)
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateFailed)
	if !strings.HasPrefix(r.Error, "permission_denied") {
		t.Fatalf("error = %q", r.Error)
	}
	if n, _ := h.cmds.counts(); n != 0 {
		t.Fatalf("denied block must not delegate: %d calls", n)
	}
}

func TestEngine_TimeoutAndSlotNotReleasedEarly(t *testing.T) {
	h := newHarness(t, 0)
	gate := make(chan struct{})
	h.cmds.gate = gate
	// The delegated call is UNSTOPPABLE (the ratified delegation
	// clarification): it keeps draining after the timeout so the test can
	// observe the slot-held window deterministically.
	h.cmds.holdAfterCancel = true
	def := buildInstruction("i-1", "slow",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandRunSaved, map[string]any{"command_id": "cmd-1"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "x", "source": "1"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{{Name: "x", Type: domain.InstructionInputTypeString}}
	def.Execution.TimeoutSeconds = 1
	h.store.put(def)

	hd := h.start(t, "i-1", nil, runSubject())
	// Wait for the timeout to mark the terminal state (the executor is still
	// inside the gated delegate call).
	deadline := time.After(10 * time.Second)
	for {
		r, err := h.engine.GetRun(hd.RunID)
		if err == nil && r.State == RunStateTimeout {
			break
		}
		select {
		case <-deadline:
			t.Fatalf("run never reached timeout state (last %v %v)", r, err)
		case <-time.After(20 * time.Millisecond):
		}
	}
	// The admission slot is NOT released while the goroutine still works:
	// a second run of the same instruction is still rejected, and the run is
	// still listed as active.
	_, err := h.engine.StartRun(context.Background(), runSubject(), "i-1", nil)
	assertAPIError(t, err, apierrors.CodeConflict, "run_in_flight")
	if active := h.engine.ListActiveRuns(); len(active) != 1 {
		t.Fatalf("active during drain = %d, want 1", len(active))
	}
	// Releasing the gate lets the unstoppable delegate report the
	// cancellation; the run settles as timeout with the step's truthfulness.
	close(gate)
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateTimeout)
	if r.Error != "run_timeout" {
		t.Fatalf("error = %q", r.Error)
	}
	if len(r.Steps) != 1 || r.Steps[0].State != StepStateFailed {
		t.Fatalf("the dispatched step must survive the run state: %v", r.Steps)
	}
	if active := h.engine.ListActiveRuns(); len(active) != 0 {
		t.Fatal("slot must be released after settle")
	}
	// A repeat terminal decision never rewrites the state, and a fresh run
	// of the same instruction is admitted now.
	h2 := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, h2, 10*time.Second)
	h.mustState(t, h2.RunID, RunStateSucceeded)
}

func TestEngine_Cancellation(t *testing.T) {
	h := newHarness(t, 0)
	gate := make(chan struct{})
	h.res.gate = gate
	h.res.report = resource.ResourceReport{State: resource.StateOK}
	def := buildInstruction("i-1", "cancel-me",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryResources, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("q1", "out1")},
	)
	h.store.put(def)

	hd := h.start(t, "i-1", nil, runSubject())
	if err := h.engine.CancelRun(context.Background(), runSubject(), hd.RunID); err != nil {
		t.Fatalf("CancelRun: %v", err)
	}
	// The terminal decision is immediate: the state is cancelled while the
	// executor is still draining inside the gated read.
	r := h.mustState(t, hd.RunID, RunStateCancelled)
	if r.Error != "run_cancelled" {
		t.Fatalf("error = %q", r.Error)
	}
	if active := h.engine.ListActiveRuns(); len(active) != 1 {
		t.Fatal("the slot must stay held while the executor drains")
	}
	// Repeat cancel is a no-op (idempotent), not an error.
	if err := h.engine.CancelRun(context.Background(), runSubject(), hd.RunID); err != nil {
		t.Fatalf("repeat CancelRun must be a no-op: %v", err)
	}
	close(gate)
	waitForDone(t, h.engine, hd, 10*time.Second)
	// After settle the run is archived and no longer cancellable.
	h.mustState(t, hd.RunID, RunStateCancelled)
	err := h.engine.CancelRun(context.Background(), runSubject(), hd.RunID)
	assertAPIError(t, err, apierrors.CodeNotFound, "run_not_found")
	rec, ok := h.audit.last("instruction.run.cancel")
	if !ok || rec.Detail["run_id"] != hd.RunID || rec.Detail["instruction_id"] != "i-1" {
		t.Fatalf("cancel audit = %v (found %v)", rec, ok)
	}
}

// TestEngine_NoBlocksAfterTerminal ensures cancellation stops scheduling:
// the second gated block never runs.
func TestEngine_NoBlocksAfterTerminal(t *testing.T) {
	h := newHarness(t, 0)
	gate := make(chan struct{})
	h.cmds.gate = gate
	h.cmds.savedResult = func(string) (CommandDispatchOutcome, error) {
		return CommandDispatchOutcome{Accepted: true, Status: "accepted"}, nil
	}
	def := buildInstruction("i-1", "chain",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandRunSaved, map[string]any{"command_id": "cmd-1"}),
			block("cmd2", domain.BlockTypeCommandRunSaved, map[string]any{"command_id": "cmd-2"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "x", "source": "1"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "cmd2"), edge("cmd2", "out1")},
	)
	h.store.put(def)
	hd := h.start(t, "i-1", nil, runSubject())
	// Deterministic barrier: wait until the first block is IN FLIGHT inside
	// the gated delegate (state-based, not wall-clock), then cancel.
	deadline := time.After(10 * time.Second)
	for {
		_, saved := h.cmds.counts()
		if saved == 1 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("first block never reached the delegate")
		case <-time.After(5 * time.Millisecond):
		}
	}
	if err := h.engine.CancelRun(context.Background(), runSubject(), hd.RunID); err != nil {
		t.Fatalf("CancelRun: %v", err)
	}
	close(gate)
	waitForDone(t, h.engine, hd, 10*time.Second)
	h.mustState(t, hd.RunID, RunStateCancelled)
	// Exactly the in-flight block was attempted; cmd2 and out1 never start.
	if _, saved := h.cmds.counts(); saved != 1 {
		t.Fatalf("no next block after the terminal decision, got %d saved-command attempts", saved)
	}
}

func TestEngine_RuntimeUnresolvedReferenceOnSkippedBranch(t *testing.T) {
	h := newHarness(t, 0)
	// count==0 so the condition is false; the true path (which sets the var
	// the output references) is skipped => the output reference is
	// unresolved at run time, never a silent null.
	def := buildInstruction("i-1", "skipref",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryInstances, map[string]any{"model_id": "m-1"}),
			block("cond", domain.BlockTypeLogicCondition, map[string]any{"op": "gt", "left": "{{blocks.q1.output.count}}", "right": float64(0)}),
			block("setter", domain.BlockTypeLogicSetVar, map[string]any{"name": "found", "value": true}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "found", "source": "{{vars.found}}"},
			}}),
		},
		[]domain.InstructionEdge{
			edge("q1", "cond"),
			portEdge("cond", domain.BlockPortTrue, "setter"),
			edge("setter", "out1"),
			// The false branch reaches out1 directly, so the output block is
			// ACTIVE while its referenced variable was never set.
			portEdge("cond", domain.BlockPortFalse, "out1"),
		},
	)
	h.insts.list = nil // count 0 => cond false => setter skipped
	h.store.put(def)
	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateFailed)
	if !strings.HasPrefix(r.Error, "unresolved_reference") {
		t.Fatalf("error = %q", r.Error)
	}
	states := map[string]string{}
	for _, s := range r.Steps {
		states[s.BlockID] = s.State
	}
	if states["setter"] != StepStateSkipped {
		t.Fatalf("skipped branch must be recorded as skipped: %v", states)
	}
	if states["out1"] != StepStateFailed {
		t.Fatalf("the referencing block must fail: %v", states)
	}
}

func TestEngine_MaxStepsExceeded(t *testing.T) {
	h := newHarness(t, 0)
	def := buildInstruction("i-1", "steps",
		[]domain.InstructionBlock{
			block("in1", domain.BlockTypeInput, nil),
			block("q1", domain.BlockTypeQueryResources, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "x", "source": "1"},
			}}),
		},
		[]domain.InstructionEdge{edge("in1", "q1"), edge("q1", "out1")},
	)
	def.Execution.MaxSteps = 1
	h.store.put(def)
	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateFailed)
	if r.Error != "max_steps_exceeded" {
		t.Fatalf("error = %q", r.Error)
	}
	if h.res.calls != 0 {
		t.Fatalf("max_steps must stop before the next block, resources called %d", h.res.calls)
	}
}

func TestEngine_OutputContractRules(t *testing.T) {
	h := newHarness(t, 0)
	h.res.report = resource.ResourceReport{State: resource.StateOK}

	// 1. Declared contract but no output block -> missing_output_contract
	//    (a declared contract is never masked by a successful execution).
	noOut := buildInstruction("i-1", "no_out",
		[]domain.InstructionBlock{block("q1", domain.BlockTypeQueryResources, nil)}, nil)
	noOut.Outputs = []domain.InstructionOutputField{{Name: "state", Type: domain.InstructionInputTypeString}}
	h.store.put(noOut)
	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateFailed)
	if !strings.HasPrefix(r.Error, "missing_output_contract") {
		t.Fatalf("error = %q", r.Error)
	}

	// 2. Declared contract, output block present, but a field type mismatches
	//    -> output_contract_unmet.
	mismatch := buildInstruction("i-2", "mismatch",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryResources, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("q1", "out1")},
	)
	mismatch.Outputs = []domain.InstructionOutputField{{Name: "state", Type: domain.InstructionInputTypeBoolean}}
	h.store.put(mismatch)
	hd = h.start(t, "i-2", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r = h.mustState(t, hd.RunID, RunStateFailed)
	if !strings.HasPrefix(r.Error, "output_contract_unmet") {
		t.Fatalf("error = %q", r.Error)
	}

	// 3. No contract and no output block -> succeeded with result null.
	bare := buildInstruction("i-3", "bare",
		[]domain.InstructionBlock{block("q1", domain.BlockTypeQueryResources, nil)}, nil)
	h.store.put(bare)
	hd = h.start(t, "i-3", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r = h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Result != nil {
		t.Fatalf("result must be null without an output block, got %v", r.Result)
	}
}

func TestEngine_StepOutputBound(t *testing.T) {
	h := newHarness(t, 0)
	// A large instance list makes the step output exceed the 16 KiB cap.
	big := make([]*domain.LaunchInstance, 0, 600)
	for i := 0; i < 600; i++ {
		big = append(big, instance("i-pad", "m-1", domain.InstanceStateRunning, nil, "", nil))
	}
	h.insts.list = big
	def := buildInstruction("i-1", "bigstep",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryInstances, map[string]any{"model_id": "m-1"}),
		}, nil)
	h.store.put(def)
	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateFailed)
	if !strings.HasPrefix(r.Error, "step_output_too_large") {
		t.Fatalf("error = %q", r.Error)
	}
}

func TestEngine_VariablesBound(t *testing.T) {
	h := newHarness(t, 0)
	// Five chained set_variable blocks, each below the 16 KiB step cap but
	// together above the 64 KiB cumulative variables cap.
	chunk := strings.Repeat("v", 14*1024)
	var blocks []domain.InstructionBlock
	var edges []domain.InstructionEdge
	for i := 0; i < 5; i++ {
		id := "set" + string(rune('a'+i))
		blocks = append(blocks, block(id, domain.BlockTypeLogicSetVar, map[string]any{"name": "v" + string(rune('a'+i)), "value": chunk}))
		if i > 0 {
			edges = append(edges, edge("set"+string(rune('a'+i-1)), id))
		}
	}
	def := buildInstruction("i-1", "vars", blocks, edges)
	h.store.put(def)
	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateFailed)
	if !strings.HasPrefix(r.Error, "variables_too_large") {
		t.Fatalf("error = %q", r.Error)
	}
}

// ── the three ratified end-to-end scenarios (owner task §12) ─────────────

// Scenario A: execute a saved Command -> structured result.
func TestScenarioA_ExecuteSavedCommand(t *testing.T) {
	h := newHarness(t, 0)
	h.cmds.savedResult = func(id string) (CommandDispatchOutcome, error) {
		if id != "cmd-42" {
			return CommandDispatchOutcome{Accepted: false, ErrReason: "command_missing"}, nil
		}
		return CommandDispatchOutcome{Command: id, TargetID: "m-9", Accepted: true, Status: "accepted"}, nil
	}
	def := buildInstruction("i-a", "scenario_a",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandRunSaved, map[string]any{"command_id": "cmd-42"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "status", "source": "{{blocks.cmd1.output.status}}"},
				map[string]any{"name": "accepted", "source": "{{blocks.cmd1.output.accepted}}"},
				map[string]any{"name": "target", "source": "{{blocks.cmd1.output.target_id}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{
		{Name: "status", Type: domain.InstructionInputTypeString},
		{Name: "accepted", Type: domain.InstructionInputTypeBoolean},
		{Name: "target", Type: domain.InstructionInputTypeString},
	}
	h.store.put(def)
	hd := h.start(t, "i-a", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Result["status"] != "accepted" || r.Result["accepted"] != true || r.Result["target"] != "m-9" {
		t.Fatalf("scenario A result = %v", r.Result)
	}
	if _, saved := h.cmds.counts(); saved != 1 {
		t.Fatalf("saved command must execute exactly once, got %d", saved)
	}
	// accepted ≠ completed: the result claims acceptance only.
	if r.Steps[0].Output["accepted"] != true {
		t.Fatalf("step output = %v", r.Steps[0].Output)
	}
}

// Scenario B: query resources -> structured result, with unavailable
// readings preserved as null (never 0).
func TestScenarioB_QueryResources(t *testing.T) {
	h := newHarness(t, 0)
	ram := int64(32 * 1024 * 1024 * 1024)
	h.res.report = resource.ResourceReport{
		State: resource.StatePartial,
		System: &resource.SystemResources{
			RAM: resource.SystemRAM{
				Total:     resource.MeasuredReading(ram, resource.UnitBytes, "sys"),
				Available: resource.UnavailableReading(resource.UnitBytes, "sys", "provider_offline"),
			},
			CPU: resource.SystemCPU{
				Utilization: resource.MeasuredReading(37, resource.UnitPercent, "sys"),
			},
		},
	}
	def := buildInstruction("i-b", "scenario_b",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryResources, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
				map[string]any{"name": "summary", "source": "{{blocks.q1.output.summary}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("q1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{
		{Name: "state", Type: domain.InstructionInputTypeString},
		{Name: "summary", Type: domain.InstructionInputTypeJSON},
	}
	h.store.put(def)
	hd := h.start(t, "i-b", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Result["state"] != "partial" {
		t.Fatalf("state = %v", r.Result["state"])
	}
	summary := r.Result["summary"].(map[string]any)
	ramMap := summary["system"].(map[string]any)["ram"].(map[string]any)
	avail := ramMap["available"].(map[string]any)
	if v, present := avail["value"]; !present || v != nil {
		t.Fatalf("unavailable RAM must stay null, got %v (present %v)", v, present)
	}
	if avail["reason"] != "provider_offline" {
		t.Fatalf("bounded reason must survive: %v", avail)
	}
}

// Scenario C: query instances -> condition -> command dispatch on the true
// branch, alternative result on the false branch.
func TestScenarioC_QueryConditionDispatch(t *testing.T) {
	h := newHarness(t, 0)
	h.insts.list = []*domain.LaunchInstance{instance("i-1", "m-1", domain.InstanceStateRunning, nil, "", nil)}
	def := buildInstruction("i-c", "scenario_c",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryInstances, map[string]any{"model_id": "m-1"}),
			block("cond", domain.BlockTypeLogicCondition, map[string]any{"op": "eq", "left": "{{blocks.q1.output.count}}", "right": "{{inputs.expected}}"}),
			block("set_true", domain.BlockTypeLogicSetVar, map[string]any{"name": "branch", "value": "dispatching"}),
			block("act", domain.BlockTypeCommandDispatch, map[string]any{"command": "model.stop", "target_id": "m-1"}),
			block("set_false", domain.BlockTypeLogicSetVar, map[string]any{"name": "branch", "value": "none_running"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "branch", "source": "{{vars.branch}}"},
				map[string]any{"name": "count", "source": "{{blocks.q1.output.count}}"},
			}}),
		},
		[]domain.InstructionEdge{
			edge("q1", "cond"),
			portEdge("cond", domain.BlockPortTrue, "set_true"),
			edge("set_true", "act"),
			portEdge("cond", domain.BlockPortFalse, "set_false"),
			edge("act", "out1"),
			edge("set_false", "out1"),
		},
	)
	def.Inputs = []domain.InstructionInput{{Name: "expected", Type: domain.InstructionInputTypeNumber, Required: true}}
	def.Outputs = []domain.InstructionOutputField{
		{Name: "branch", Type: domain.InstructionInputTypeString},
		{Name: "count", Type: domain.InstructionInputTypeNumber},
	}
	h.store.put(def)

	// True branch: expected == 1 == count -> dispatch runs once.
	hd := h.start(t, "i-c", map[string]any{"expected": float64(1)}, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Result["branch"] != "dispatching" || !numEqual(r.Result["count"], 1) {
		t.Fatalf("true-branch result = %v", r.Result)
	}
	if n, _ := h.cmds.counts(); n != 1 {
		t.Fatalf("dispatch must run exactly once, got %d", n)
	}

	// False branch: expected == 2 != count -> no dispatch, alternative result.
	hd2 := h.start(t, "i-c", map[string]any{"expected": float64(2)}, runSubject())
	waitForDone(t, h.engine, hd2, 10*time.Second)
	r2 := h.mustState(t, hd2.RunID, RunStateSucceeded)
	if r2.Result["branch"] != "none_running" {
		t.Fatalf("false-branch result = %v", r2.Result)
	}
	if n, _ := h.cmds.counts(); n != 1 {
		t.Fatalf("false branch must not dispatch, total calls %d", n)
	}
	skipped := 0
	for _, s := range r2.Steps {
		if s.State == StepStateSkipped {
			skipped++
		}
	}
	if skipped != 2 {
		t.Fatalf("set_true and act must be recorded skipped, got %d skipped of %v", skipped, r2.Steps)
	}
}

// ── I-6 evidence legs (Stage 0 gap probe, G2/G3/G5) ────────────────────────
//
// These three tests strengthen the proof of already-correct behaviour; they do
// not change production code and none of them is expected to fail.

// TestEngine_CancelRequiresInstructionsRun pins the cancel authorization leg
// (ADR 029 D-13 and I-2 addendum item 6: instructions.run is required at run
// admission AND at cancel). A denied cancel changes NOTHING: the run keeps
// executing, its admission slot stays held, no cancellation is audited, and a
// later legitimate cancel still works.
func TestEngine_CancelRequiresInstructionsRun(t *testing.T) {
	h := newHarness(t, 0)
	gate := make(chan struct{})
	h.cmds.gate = gate
	h.cmds.savedResult = func(string) (CommandDispatchOutcome, error) {
		return CommandDispatchOutcome{Accepted: true, Status: "accepted"}, nil
	}
	def := buildInstruction("i-cancel-auth", "cancel-auth",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandRunSaved, map[string]any{"command_id": "cmd-1"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "x", "source": "1"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "out1")},
	)
	h.store.put(def)

	hd := h.start(t, "i-cancel-auth", nil, runSubject())
	// Deterministic barrier: the run is genuinely in flight inside the gated
	// delegate before any denied cancel is attempted.
	deadline := time.After(10 * time.Second)
	for {
		_, saved := h.cmds.counts()
		if saved == 1 {
			break
		}
		select {
		case <-deadline:
			t.Fatal("the run never reached the lifecycle seam")
		case <-time.After(5 * time.Millisecond):
		}
	}

	// Both a nil subject and a subject that holds commands.execute but NOT
	// instructions.run are refused with the same bounded token.
	assertAPIError(t, h.engine.CancelRun(context.Background(), nil, hd.RunID),
		apierrors.CodeForbidden, "permission_denied")
	assertAPIError(t, h.engine.CancelRun(context.Background(), testSubject(PermCommandsExecute), hd.RunID),
		apierrors.CodeForbidden, "permission_denied")

	// The execution state is unchanged and the cancel was NOT performed.
	h.mustState(t, hd.RunID, RunStateRunning)
	if active := h.engine.ListActiveRuns(); len(active) != 1 {
		t.Fatalf("active runs after denied cancels = %d, want 1", len(active))
	}
	// The admission slot is still held, proving the run was never settled.
	_, inflightErr := h.engine.StartRun(context.Background(), runSubject(), "i-cancel-auth", nil)
	assertAPIError(t, inflightErr, apierrors.CodeConflict, "run_in_flight")
	// A denied cancel is not a cancellation, so it is never audited as one.
	for _, ev := range h.audit.events() {
		if ev == "instruction.run.cancel" {
			t.Fatal("a denied cancel must not emit instruction.run.cancel")
		}
	}

	// The denial did not corrupt the run: a legitimate cancel still works.
	if err := h.engine.CancelRun(context.Background(), runSubject(), hd.RunID); err != nil {
		t.Fatalf("CancelRun after denials: %v", err)
	}
	h.mustState(t, hd.RunID, RunStateCancelled)
	close(gate)
	waitForDone(t, h.engine, hd, 10*time.Second)
	if _, ok := h.audit.last("instruction.run.cancel"); !ok {
		t.Fatal("the legitimate cancel must be audited")
	}
}

// putRunnableDefinition stores a minimal Definition that SUCCEEDS against an OK
// resources report (input -> query.resources -> output), with the given
// agent_visible value.
func putRunnableDefinition(t *testing.T, h *harness, id, name string, visible bool) {
	t.Helper()
	h.res.report = resource.ResourceReport{
		State: resource.StateOK,
		System: &resource.SystemResources{
			RAM: resource.SystemRAM{Total: resource.MeasuredReading(int64(8*1024*1024*1024), resource.UnitBytes, "sys")},
		},
	}
	def := buildInstruction(id, name,
		[]domain.InstructionBlock{
			block("in1", domain.BlockTypeInput, nil),
			block("q1", domain.BlockTypeQueryResources, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("in1", "q1"), edge("q1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{{Name: "state", Type: domain.InstructionInputTypeString}}
	def.AgentVisible = visible
	h.store.put(def)
}

// TestEngine_AgentVisibleIsNotAPermission proves BOTH sides of the ratified
// contract (ADR 029 clarification E: agent_visible governs discovery visibility
// ONLY, never the right to execute): a visible Definition grants no execution
// right to a subject without instructions.run, and a hidden Definition
// withholds no execution right from a subject that holds it.
func TestEngine_AgentVisibleIsNotAPermission(t *testing.T) {
	// Side 1 — visibility grants nothing.
	h := newHarness(t, 0)
	putRunnableDefinition(t, h, "i-vis", "vis-def", true)
	_, visErr := h.engine.StartRun(context.Background(), testSubject(PermCommandsExecute), "i-vis", nil)
	assertAPIError(t, visErr, apierrors.CodeForbidden, "permission_denied")
	_, nilErr := h.engine.StartRun(context.Background(), nil, "i-vis", nil)
	assertAPIError(t, nilErr, apierrors.CodeForbidden, "permission_denied")
	if active := h.engine.ListActiveRuns(); len(active) != 0 {
		t.Fatalf("a visible Definition must not admit a run for an unauthorized subject, active = %d", len(active))
	}
	for _, ev := range h.audit.events() {
		if ev == "instruction.run" {
			t.Fatal("a denied admission must not emit instruction.run")
		}
	}

	// Side 2 — hiddenness withholds nothing from an authorized subject. The
	// engine never reads AgentVisible, so the hidden Definition runs exactly
	// like a visible one.
	h2 := newHarness(t, 0)
	putRunnableDefinition(t, h2, "i-hid", "hid-def", false)
	hd := h2.start(t, "i-hid", nil, runSubject())
	waitForDone(t, h2.engine, hd, 10*time.Second)
	r := h2.mustState(t, hd.RunID, RunStateSucceeded)
	if r.InstructionID != "i-hid" {
		t.Fatalf("a hidden Definition must still execute for an authorized subject: %v", r)
	}
	if r.Result["state"] != "ok" {
		t.Fatalf("hidden Definition result = %v", r.Result)
	}
}

// TestEngine_TargetMissingIsBoundedAndNeverSuccess pins the engine leg of the
// bounded target_missing path: a COMMAND delegation whose target no longer
// exists fails the step AND the run with the bounded token, the downstream
// block produces nothing, and the run never carries a success claim.
func TestEngine_TargetMissingIsBoundedAndNeverSuccess(t *testing.T) {
	const gone = "m-gone"
	h := newHarness(t, 0)
	h.cmds.dispatchResult = func(req CommandDispatchRequest) (CommandDispatchOutcome, error) {
		return CommandDispatchOutcome{
			Command:   req.Token,
			TargetID:  req.TargetID,
			Accepted:  false,
			ErrReason: "target_missing",
		}, nil
	}
	def := buildInstruction("i-target-missing", "target-missing",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandDispatch, map[string]any{
				"command":   "model.stop",
				"target_id": gone,
			}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "x", "source": "1"},
			}}),
		},
		[]domain.InstructionEdge{edge("cmd1", "out1")},
	)
	def.Outputs = []domain.InstructionOutputField{{Name: "x", Type: domain.InstructionInputTypeString}}
	h.store.put(def)

	hd := h.start(t, "i-target-missing", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)

	r := h.mustState(t, hd.RunID, RunStateFailed)
	if r.Error != "target_missing" {
		t.Fatalf("run error = %q, want the bounded target_missing token", r.Error)
	}
	if len(r.Steps) != 1 {
		t.Fatalf("steps = %v, want exactly the one failed delegation", r.Steps)
	}
	step := r.Steps[0]
	if step.BlockID != "cmd1" || step.State != StepStateFailed || step.Error != "target_missing" {
		t.Fatalf("step = %+v, want cmd1/failed/target_missing", step)
	}
	// No false success anywhere: no step succeeded and no result is carried.
	for _, s := range r.Steps {
		if s.State == StepStateSucceeded {
			t.Fatalf("a target_missing run must not record a succeeded step: %v", r.Steps)
		}
	}
	if len(r.Result) != 0 {
		t.Fatalf("a failed run must carry no structured result: %v", r.Result)
	}
}

// --- MMRR-06 Cycle F2 / ARB-07: the execution gate never counts Layout ---

// largeBoundedLayoutForEngine mirrors the domain fixture builder: `entries`
// maximum-length comments satisfy every standalone Layout bound while pushing
// the FULL serialized entry past the 256 KiB Definition limit.
func largeBoundedLayoutForEngine(entries int) *domain.InstructionLayout {
	blocks := make(map[string]domain.InstructionBlockLayout, entries)
	comment := strings.Repeat("я", domain.InstructionLayoutCommentMaxRunes)
	for i := 0; i < entries; i++ {
		blocks["pad"+strconv.Itoa(i)] = domain.InstructionBlockLayout{X: float64(i), Y: 1, Comment: comment}
	}
	return &domain.InstructionLayout{Blocks: blocks, Viewport: domain.InstructionViewport{X: 1, Y: 0, Zoom: 1}}
}

// TestEngine_StartRunLargeBoundedLayoutDoesNotBlockExecution is the ARB-07
// execution-path leg: StartRun validates the CLONED stored entry, so on the
// pre-fix bytes the size check marshalled Layout too and a Definition with an
// admissible but large decoration was "saved but not executable"
// (definition_too_large at admission). The decoration must never block the run.
func TestEngine_StartRunLargeBoundedLayoutDoesNotBlockExecution(t *testing.T) {
	h := newHarness(t, 0)
	def := buildInstruction("i-1", "layout_big",
		[]domain.InstructionBlock{
			block("in1", domain.BlockTypeInput, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "model_id", "source": "{{inputs.model_id}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("in1", "out1")},
	)
	def.Inputs = []domain.InstructionInput{{Name: "model_id", Type: domain.InstructionInputTypeString, Required: true}}
	def.Outputs = []domain.InstructionOutputField{{Name: "model_id", Type: domain.InstructionInputTypeString}}
	def.Layout = largeBoundedLayoutForEngine(100)
	if err := domain.ValidateInstructionLayout(def.Layout); err != nil {
		t.Fatalf("fixture defect: the decoration is not admissible on its own: %v", err)
	}
	h.store.put(def)

	hd := h.start(t, "i-1", map[string]any{"model_id": "m-1"}, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)

	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Result["model_id"] != "m-1" {
		t.Fatalf("result = %v", r.Result)
	}
}

// TestEngine_StartRunDefinitionOverLimitStillRejected is the ARB-07
// preservation leg: an OVERSIZED DEFINITION stays rejected at the execution
// gate (bounded 400 definition_too_large) exactly as before the fix - the
// semantic projection removes Layout from the measurement, never the limit
// itself. GREEN on both runs.
func TestEngine_StartRunDefinitionOverLimitStillRejected(t *testing.T) {
	h := newHarness(t, 0)
	def := buildInstruction("i-1", "huge_def",
		[]domain.InstructionBlock{block("in1", domain.BlockTypeInput, nil)}, nil)
	def.Blocks[0].Config = json.RawMessage("{\"blob\":\"" + strings.Repeat("x", domain.InstructionMaxDefinitionBytes) + "\"}")
	h.store.put(def)

	_, err := h.engine.StartRun(context.Background(), runSubject(), "i-1", nil)
	assertAPIError(t, err, apierrors.CodeBadRequest, "definition_too_large")
}
