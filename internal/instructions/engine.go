package instructions

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"sync"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/webui/audit"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// Run states (owner task §9): a run is exactly one of these once terminal;
// the terminal decision is first-wins and never rewritten.
const (
	RunStateRunning   = "running"
	RunStateSucceeded = "succeeded"
	RunStateFailed    = "failed"
	RunStateCancelled = "cancelled"
	RunStateTimeout   = "timeout"
)

// Step states: a block either executed (succeeded/failed) or was not
// activated by its predecessors (skipped — it produces no output and never a
// fictitious result, clarification B).
const (
	StepStateSucceeded = "succeeded"
	StepStateFailed    = "failed"
	StepStateSkipped   = "skipped"
)

// Ratified execution limits (ADR 029 clarification A) plus the bounded
// intermediate-data caps: the bounds cover step outputs, accumulated
// variables and the final result, not only the result (owner task §5).
const (
	// RunLimitGlobal is the global cap of simultaneously active runs.
	RunLimitGlobal = 8
	// HistoryMaxRuns and HistoryTTL bound the in-memory completed-run
	// history (ratified Q-2). Active runs are never evicted.
	HistoryMaxRuns = 50
	HistoryTTL     = 24 * time.Hour
	// MaxStepOutputBytes caps one block's recorded output.
	MaxStepOutputBytes = 16 * 1024
	// MaxVariablesBytes caps the cumulative {{vars.*}} value space of one
	// run.
	MaxVariablesBytes = 64 * 1024
	// MaxResultBytes caps the structured run result (ratified).
	MaxResultBytes = 64 * 1024
)

// EngineDeps wires the engine to the existing read/delegation surfaces.
// Store and Registry are required; the reader/delegate seams may be nil — a
// block that needs an unwired seam fails with its bounded `*_unavailable` /
// `*_missing` reason instead of panicking.
type EngineDeps struct {
	Store          InstructionStore
	Commands       CommandDelegate
	Instances      InstanceReader
	Pipelines      PipelineReader
	Resources      ResourceReader
	Audit          AuditSink
	Registry       *Registry
	GlobalRunLimit int              // <= 0 uses RunLimitGlobal
	Now            func() time.Time // nil uses time.Now (injectable for tests)
}

// Engine is the single server-side Instruction executor (ADR 029 D-2):
// transport-independent, sequential, deterministic. It owns admission
// (global + per-instruction caps), the snapshot, the DAG execution, the
// timeout/cancellation lifecycle and the bounded history. It never touches
// exec.Cmd, the Supervisor or arbitration — lifecycle effects happen only
// through CommandDelegate (D-9).
type Engine struct {
	deps    EngineDeps
	limit   int
	now     func() time.Time
	history *RunHistory

	mu      sync.Mutex
	active  map[string]*activeRun
	byInstr map[string]string // instructionID -> runID (1 per instruction)
	seq     uint64
}

// activeRun is the engine-side state of a run that has not settled yet.
// result is mutated only under Engine.mu; terminal is first-wins.
type activeRun struct {
	runID         string
	instructionID string
	result        *ExecutionResult
	cancel        context.CancelFunc
	timer         *time.Timer
	terminal      bool
	done          chan struct{}
	subject       *Subject
}

// RunHandle is the admission receipt: the run ID and a channel closed when
// the run goroutine has settled (terminal state recorded AND the admission
// slot released AND the result archived). Closing Done after settle is what
// makes "no goroutine leaks" and "the slot is not released while the
// executor still works" both true.
type RunHandle struct {
	RunID string
	Done  <-chan struct{}
}

// StepResult is one block's bounded record inside a run.
type StepResult struct {
	BlockID    string         `json:"block_id"`
	Type       string         `json:"type"`
	State      string         `json:"state"`
	StartedAt  time.Time      `json:"started_at,omitempty"`
	FinishedAt time.Time      `json:"finished_at,omitempty"`
	Output     map[string]any `json:"output,omitempty"`
	Error      string         `json:"error,omitempty"`
}

// ExecutionResult is the full run record. Result is the structured output
// (nil when no output block executed and no contract is declared); Error is
// the bounded failure reason of a failed/timed-out run.
type ExecutionResult struct {
	RunID           string         `json:"run_id"`
	InstructionID   string         `json:"instruction_id"`
	InstructionName string         `json:"instruction_name"`
	Revision        int            `json:"revision"`
	State           string         `json:"state"`
	Inputs          map[string]any `json:"inputs,omitempty"`
	Steps           []StepResult   `json:"steps,omitempty"`
	Result          map[string]any `json:"result,omitempty"`
	Error           string         `json:"error,omitempty"`
	StartedAt       time.Time      `json:"started_at"`
	FinishedAt      time.Time      `json:"finished_at,omitempty"`
}

// NewEngine builds an engine. Store and Registry are required.
func NewEngine(deps EngineDeps) (*Engine, error) {
	if deps.Store == nil {
		return nil, fmt.Errorf("engine requires a Store")
	}
	if deps.Registry == nil {
		return nil, fmt.Errorf("engine requires a Registry")
	}
	e := &Engine{
		deps:    deps,
		limit:   deps.GlobalRunLimit,
		now:     deps.Now,
		history: NewRunHistory(HistoryMaxRuns, HistoryTTL, deps.Now),
		active:  map[string]*activeRun{},
		byInstr: map[string]string{},
	}
	if e.limit <= 0 {
		e.limit = RunLimitGlobal
	}
	if e.now == nil {
		e.now = time.Now
	}
	return e, nil
}

// History exposes the bounded completed-run history (read-only deep copies).
func (e *Engine) History() *RunHistory { return e.history }

// WithAudit attaches the audit sink used for run admission and cancellation
// events. It is a WIRING-TIME call (the composition root installs the real
// logger after construction): the engine must have no concurrently running
// runs when it is replaced, so no additional synchronization is taken.
// Returns the engine for chaining.
func (e *Engine) WithAudit(sink AuditSink) *Engine {
	e.deps.Audit = sink
	return e
}

// StartRun admits and launches one run of the stored Definition. Every
// failure is a bounded *apierrors.APIError: 403 permission_denied, 404
// instruction not found, 400 for definition/input violations, 409 for
// run_in_flight / run_limit_reached. The run executes against an admission-
// time SNAPSHOT: later Definition edits never affect it (D-6 snapshot
// semantics; the snapshot is not an infrastructure snapshot either — a
// delegated target may change mid-run and the delegate's own semantics
// decide the outcome).
func (e *Engine) StartRun(ctx context.Context, subject *Subject, instructionID string, args map[string]any) (*RunHandle, error) {
	if subject == nil || !subject.Has(PermInstructionsRun) {
		return nil, apierrors.NewAPIError(apierrors.CodeForbidden, "permission_denied: instructions.run is required")
	}
	entry, err := e.deps.Store.GetInstruction(instructionID)
	if err != nil || entry == nil {
		return nil, apierrors.NewAPIError(apierrors.CodeNotFound, "instruction not found: "+instructionID)
	}
	snap := entry.Clone()

	// Defensive normalization: a snapshot must satisfy the ratified bounds
	// even if it was stored before a default changed.
	if snap.Execution.TimeoutSeconds == 0 {
		snap.Execution.TimeoutSeconds = domain.InstructionTimeoutDefault
	}
	if snap.Execution.MaxSteps == 0 {
		snap.Execution.MaxSteps = domain.InstructionMaxStepsDefault
	}
	if err := domain.ValidateInstruction(snap); err != nil {
		return nil, apierrors.NewAPIError(apierrors.CodeBadRequest, err.Error())
	}
	if err := ValidateAgainstRegistry(snap, e.deps.Registry); err != nil {
		return nil, apierrors.NewAPIError(apierrors.CodeBadRequest, err.Error())
	}
	inputs, err := validateInputs(snap, args)
	if err != nil {
		return nil, err
	}

	now := e.now()
	runCtx, cancel := context.WithCancel(context.Background())
	// The run context is admission-independent (a run outlives its request),
	// but the admission request's audit attribution is captured ONCE and
	// carried into it: delegated lifecycle actions keep producing their
	// existing audit events attributed to the run's initiator (ADR 029 D-5;
	// ARB-16). The attribution is an immutable value the transport already
	// resolved — it never widens a permission or an execution right.
	actor, ip := audit.ActorIP(ctx)
	runCtx = audit.WithActorIP(runCtx, actor, ip)

	e.mu.Lock()
	if _, busy := e.byInstr[snap.ID]; busy {
		e.mu.Unlock()
		cancel()
		return nil, apierrors.NewAPIError(apierrors.CodeConflict, "run_in_flight: this instruction already has an active run")
	}
	if len(e.active) >= e.limit {
		e.mu.Unlock()
		cancel()
		return nil, apierrors.NewAPIError(apierrors.CodeConflict, "run_limit_reached: the global active run limit is reached")
	}
	e.seq++
	runID := fmt.Sprintf("run_%d_%d", now.UnixNano(), e.seq)
	ar := &activeRun{
		runID:         runID,
		instructionID: snap.ID,
		result: &ExecutionResult{
			RunID:           runID,
			InstructionID:   snap.ID,
			InstructionName: snap.Name,
			Revision:        snap.Revision,
			State:           RunStateRunning,
			Inputs:          copyAnyMap(inputs),
			StartedAt:       now,
		},
		cancel:  cancel,
		subject: subject,
		done:    make(chan struct{}),
	}
	e.active[runID] = ar
	e.byInstr[snap.ID] = runID
	e.mu.Unlock()

	e.audit(ctx, "instruction.run", map[string]string{
		"instruction_id": snap.ID,
		"run_id":         runID,
		"revision":       strconv.Itoa(snap.Revision),
	})

	timeout := time.Duration(snap.Execution.TimeoutSeconds) * time.Second
	ar.timer = time.AfterFunc(timeout, func() { e.onTimeout(ar) })

	go e.execute(ar, runCtx, snap, inputs)

	return &RunHandle{RunID: runID, Done: ar.done}, nil
}

// CancelRun requests cancellation of an active run. It is idempotent: an
// unknown run is a bounded 404 run_not_found; an already terminal run is a
// no-op. Cancellation never waits for the executor and never claims an
// external operation was stopped — a delegated command that CommandService
// cannot stop keeps running (owner task §9).
func (e *Engine) CancelRun(ctx context.Context, subject *Subject, runID string) error {
	if subject == nil || !subject.Has(PermInstructionsRun) {
		return apierrors.NewAPIError(apierrors.CodeForbidden, "permission_denied: instructions.run is required")
	}
	e.mu.Lock()
	ar, ok := e.active[runID]
	if !ok {
		e.mu.Unlock()
		return apierrors.NewAPIError(apierrors.CodeNotFound, "run_not_found: "+runID)
	}
	if ar.terminal {
		e.mu.Unlock()
		return nil
	}
	instrID := ar.instructionID
	e.markTerminalLocked(ar, RunStateCancelled, "run_cancelled")
	e.mu.Unlock()
	ar.cancel()
	e.audit(ctx, "instruction.run.cancel", map[string]string{
		"run_id":         runID,
		"instruction_id": instrID,
	})
	return nil
}

// Shutdown bounds the application-exit window for the runs the engine holds
// (bounded I-2 review C). Every non-terminal run is marked cancelled with the
// same first-wins terminal vocabulary as a user cancellation
// (state `cancelled`, reason `run_cancelled`) and its context is cancelled;
// Shutdown then waits only until ctx's deadline for the run goroutines to
// settle. It is BOUNDED, never unbounded, and it makes no recall promise: a
// delegated COMMAND that already dispatched cannot be recalled (ratified
// clarification C), so a draining handler keeps the run's Done channel open
// until it returns — after the deadline Shutdown returns regardless and those
// goroutines finish on their own (Go cannot kill a goroutine). A still-
// draining run stays in the active map (its slot is held until settle) but
// already reports the cancelled state. Shutdown emits no audit event:
// application exit is a lifecycle action, not a user cancellation.
func (e *Engine) Shutdown(ctx context.Context) {
	e.mu.Lock()
	pending := make([]*activeRun, 0, len(e.active))
	for _, ar := range e.active {
		if !ar.terminal {
			e.markTerminalLocked(ar, RunStateCancelled, "run_cancelled")
		}
		pending = append(pending, ar)
	}
	e.mu.Unlock()
	for _, ar := range pending {
		ar.cancel()
	}
	for _, ar := range pending {
		select {
		case <-ar.done:
		case <-ctx.Done():
			return
		}
	}
}

// GetRun returns a deep copy of one run record: the live record of an active
// run, or the archived record of a settled one. Unknown/expired IDs are a
// bounded 404 run_not_found.
func (e *Engine) GetRun(runID string) (*ExecutionResult, error) {
	e.mu.Lock()
	if ar, ok := e.active[runID]; ok {
		cp := copyExecutionResult(ar.result)
		e.mu.Unlock()
		return cp, nil
	}
	e.mu.Unlock()
	if r, ok := e.history.Get(runID); ok {
		return r, nil
	}
	return nil, apierrors.NewAPIError(apierrors.CodeNotFound, "run_not_found: "+runID)
}

// ListActiveRuns returns deep copies of all active runs, sorted by run ID.
// Active runs are the admission map itself — never evicted, never archived
// before settle.
func (e *Engine) ListActiveRuns() []*ExecutionResult {
	e.mu.Lock()
	defer e.mu.Unlock()
	out := make([]*ExecutionResult, 0, len(e.active))
	for _, ar := range e.active {
		out = append(out, copyExecutionResult(ar.result))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].RunID < out[j].RunID })
	return out
}

// onTimeout marks the terminal timeout state immediately (the run status is
// timeout from that instant) and cancels the run context. The admission slot
// is NOT released here: settle releases it when the goroutine has actually
// exited (owner task §9: no premature slot release while the executor still
// works, e.g. inside a delegated call that cannot be interrupted).
func (e *Engine) onTimeout(ar *activeRun) {
	e.mu.Lock()
	if !ar.terminal {
		e.markTerminalLocked(ar, RunStateTimeout, "run_timeout")
	}
	e.mu.Unlock()
	ar.cancel()
}

// markTerminalLocked records the first terminal decision for a run.
func (e *Engine) markTerminalLocked(ar *activeRun, state, reason string) {
	ar.terminal = true
	ar.result.State = state
	ar.result.Error = reason
	ar.result.FinishedAt = e.now()
}

func (e *Engine) audit(ctx context.Context, event string, detail map[string]string) {
	if e.deps.Audit != nil {
		e.deps.Audit.Log(ctx, event, detail)
	}
}

// execute is the run goroutine: sequential, deterministic, one pass over the
// topological order. Every block executes at most once (no re-execution, no
// duplicate lifecycle side effect at a branch merge); a terminal decision
// (cancel/timeout) stops the loop before the next block starts.
func (e *Engine) execute(ar *activeRun, runCtx context.Context, snap *domain.InstructionEntry, inputs map[string]any) {
	defer e.settle(ar)

	bc := &BindContext{
		Inputs:  inputs,
		Outputs: map[string]map[string]any{},
		Vars:    map[string]any{},
	}
	order, err := topoOrder(snap.Blocks, snap.Edges)
	if err != nil {
		// Unreachable for an admitted snapshot (admission validated the
		// DAG); fail closed instead of executing a partial graph.
		e.failRun(ar, "cycle_detected")
		return
	}

	typeByID := make(map[string]string, len(snap.Blocks))
	blockByID := make(map[string]*domain.InstructionBlock, len(snap.Blocks))
	for i := range snap.Blocks {
		typeByID[snap.Blocks[i].ID] = snap.Blocks[i].Type
		blockByID[snap.Blocks[i].ID] = &snap.Blocks[i]
	}
	inEdges := map[string][]domain.InstructionEdge{}
	for _, ed := range snap.Edges {
		inEdges[ed.To] = append(inEdges[ed.To], ed)
	}

	executed := map[string]bool{}
	takenPort := map[string]string{}
	stepsExecuted := 0
	var result map[string]any
	outputBlockRan := false

	for _, blockID := range order {
		if e.isTerminal(ar) || runCtx.Err() != nil {
			return
		}
		block := blockByID[blockID]
		if !blockActive(blockID, typeByID, inEdges, executed, takenPort) {
			// INST-RACE-01: ar.result is mutated ONLY under Engine.mu (the
			// activeRun contract) — an unlocked skipped-step append races
			// with the GetRun/ListActiveRuns deep copies taken under the
			// same lock.
			e.mu.Lock()
			ar.result.Steps = append(ar.result.Steps, StepResult{
				BlockID: blockID,
				Type:    typeByID[blockID],
				State:   StepStateSkipped,
			})
			e.mu.Unlock()
			continue
		}
		if stepsExecuted >= snap.Execution.MaxSteps {
			e.failRun(ar, "max_steps_exceeded")
			return
		}
		bt, ok := e.deps.Registry.Lookup(block.Type)
		if !ok {
			e.failRun(ar, "unknown_block_type: "+block.Type)
			return
		}
		if !ar.subject.HasAll(bt.Permissions) {
			e.failRun(ar, "permission_denied: block "+blockID+" requires commands.execute")
			return
		}

		var rawCfg any
		if len(block.Config) > 0 {
			if err := json.Unmarshal(block.Config, &rawCfg); err != nil {
				e.recordStepFailure(ar, block, "invalid_block_config: config is not valid JSON")
				e.failRun(ar, "invalid_block_config")
				return
			}
		}
		cfg, rerr := ResolveConfig(toMap(rawCfg), bc)
		if rerr != nil {
			e.recordStepFailure(ar, block, rerr.Error())
			e.failRun(ar, rerr.Error())
			return
		}

		bctx := &BlockContext{
			RunID:         ar.runID,
			InstructionID: ar.instructionID,
			BlockID:       blockID,
			Config:        cfg,
			Inputs:        bc.Inputs,
			Vars:          bc.Vars,
			Commands:      e.deps.Commands,
			Instances:     e.deps.Instances,
			Pipelines:     e.deps.Pipelines,
			Resources:     e.deps.Resources,
		}
		started := e.now()
		out, xerr := bt.Execute(runCtx, bctx)
		finished := e.now()
		if xerr != nil {
			e.recordStepFailure(ar, block, xerr.Error())
			e.failRun(ar, xerr.Error())
			return
		}
		if out == nil {
			out = map[string]any{}
		}
		if size := jsonSize(out); size > MaxStepOutputBytes {
			reason := fmt.Sprintf("step_output_too_large: block %s output is %d bytes (limit %d)", blockID, size, MaxStepOutputBytes)
			e.recordStepFailure(ar, block, reason)
			e.failRun(ar, reason)
			return
		}

		// Record the successful step and make the output resolvable for
		// later blocks ONLY (a skipped or failed block is never in
		// BindContext.Outputs — no silent null, no fictitious result).
		e.mu.Lock()
		ar.result.Steps = append(ar.result.Steps, StepResult{
			BlockID:    blockID,
			Type:       block.Type,
			State:      StepStateSucceeded,
			StartedAt:  started,
			FinishedAt: finished,
			Output:     copyAnyMap(out),
		})
		e.mu.Unlock()
		bc.Outputs[blockID] = out
		executed[blockID] = true
		stepsExecuted++

		switch block.Type {
		case domain.BlockTypeLogicCondition:
			if v, ok := out["value"].(bool); ok {
				if v {
					takenPort[blockID] = domain.BlockPortTrue
				} else {
					takenPort[blockID] = domain.BlockPortFalse
				}
			}
		case domain.BlockTypeLogicSetVar:
			if size := jsonSize(bc.Vars); size > MaxVariablesBytes {
				reason := fmt.Sprintf("variables_too_large: cumulative variables are %d bytes (limit %d)", size, MaxVariablesBytes)
				e.failRun(ar, reason)
				return
			}
		case domain.BlockTypeOutput:
			if m, ok := out["result"].(map[string]any); ok {
				result = m
				outputBlockRan = true
			}
		}
	}

	// Completion rules (ADR 029 clarification B-10 + owner task §2D
	// refinement): the declared output contract is never masked by a
	// successful execution.
	if e.isTerminal(ar) || runCtx.Err() != nil {
		return
	}
	if outputBlockRan {
		if err := checkOutputContract(snap.Outputs, result); err != nil {
			e.failRun(ar, err.Error())
			return
		}
		if size := jsonSize(result); size > MaxResultBytes {
			e.failRun(ar, fmt.Sprintf("result_too_large: %d bytes exceeds the %d byte limit", size, MaxResultBytes))
			return
		}
		e.finishRun(ar, RunStateSucceeded, "", result)
		return
	}
	if len(snap.Outputs) > 0 {
		e.failRun(ar, "missing_output_contract: the output contract is declared but no output block executed")
		return
	}
	e.finishRun(ar, RunStateSucceeded, "", nil)
}

// blockActive implements the OR-activation merge (clarification B): a block
// with no incoming edges is an entry (always active); otherwise it activates
// when ANY incoming edge comes from a successfully executed block whose
// branch matches (a condition block fires only its taken port; a skipped
// predecessor never fires its edges).
func blockActive(blockID string, typeByID map[string]string, inEdges map[string][]domain.InstructionEdge, executed map[string]bool, takenPort map[string]string) bool {
	ins := inEdges[blockID]
	if len(ins) == 0 {
		return true
	}
	for _, ed := range ins {
		if !executed[ed.From] {
			continue
		}
		if typeByID[ed.From] == domain.BlockTypeLogicCondition {
			if takenPort[ed.From] != ed.FromPort {
				continue
			}
		}
		return true
	}
	return false
}

// checkOutputContract verifies the produced result against the declared
// output contract: exactly the declared fields, each with a value of the
// declared type (json accepts any value). A mismatch is the bounded
// `output_contract_unmet` token — a declared contract is never silently
// dropped or type-loose.
func checkOutputContract(declared []domain.InstructionOutputField, result map[string]any) error {
	if len(result) != len(declared) {
		return fmt.Errorf("output_contract_unmet: result carries %d fields, contract declares %d", len(result), len(declared))
	}
	for _, f := range declared {
		v, ok := result[f.Name]
		if !ok {
			return fmt.Errorf("output_contract_unmet: field %q is missing", f.Name)
		}
		if !matchesDeclaredType(f.Type, v) {
			return fmt.Errorf("output_contract_unmet: field %q is %T, contract declares %s", f.Name, v, f.Type)
		}
	}
	return nil
}

func matchesDeclaredType(declared string, v any) bool {
	switch declared {
	case domain.InstructionInputTypeString:
		_, ok := v.(string)
		return ok
	case domain.InstructionInputTypeNumber:
		switch normalizeNumber(v).(type) {
		case float64:
			return true
		}
		return false
	case domain.InstructionInputTypeBoolean:
		_, ok := v.(bool)
		return ok
	case domain.InstructionInputTypeJSON:
		return true
	}
	return false
}

func (e *Engine) isTerminal(ar *activeRun) bool {
	e.mu.Lock()
	defer e.mu.Unlock()
	return ar.terminal
}

func (e *Engine) recordStepFailure(ar *activeRun, block *domain.InstructionBlock, reason string) {
	now := e.now()
	e.mu.Lock()
	defer e.mu.Unlock()
	ar.result.Steps = append(ar.result.Steps, StepResult{
		BlockID:    block.ID,
		Type:       block.Type,
		State:      StepStateFailed,
		StartedAt:  now,
		FinishedAt: now,
		Error:      reason,
	})
}

func (e *Engine) failRun(ar *activeRun, reason string) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if ar.terminal {
		return
	}
	e.markTerminalLocked(ar, RunStateFailed, reason)
}

func (e *Engine) finishRun(ar *activeRun, state, reason string, result map[string]any) {
	e.mu.Lock()
	defer e.mu.Unlock()
	if ar.terminal {
		return
	}
	ar.result.Result = result
	e.markTerminalLocked(ar, state, reason)
}

// settle releases the admission slot exactly once, when the run goroutine
// has exited: the slot was never released earlier (a timeout marks the
// terminal state but the slot stays held while a delegated call drains), and
// the archived history record is the terminal-state snapshot — never
// rewritten afterwards.
func (e *Engine) settle(ar *activeRun) {
	if ar.timer != nil {
		ar.timer.Stop()
	}
	e.mu.Lock()
	if !ar.terminal {
		// The goroutine exited without a terminal decision (cancellation
		// observed between blocks): record it as cancelled so the state is
		// never "running" in the archive.
		e.markTerminalLocked(ar, RunStateCancelled, "run_cancelled")
	}
	archived := copyExecutionResult(ar.result)
	// Archive BEFORE dropping the active entry, both under this single lock:
	// GetRun must never observe a run that exists in neither store. Pre-fix
	// the archive ran after e.mu.Unlock(), opening a window where a settled
	// fast run answered 404 run_not_found (owner task 2026-12-08, TEST-FLAKE
	// signature 17). Lock order e.mu -> history.mu is the only direction in
	// the package, so the nesting is deadlock-free.
	e.history.Add(archived)
	delete(e.active, ar.runID)
	if cur, ok := e.byInstr[ar.instructionID]; ok && cur == ar.runID {
		delete(e.byInstr, ar.instructionID)
	}
	e.mu.Unlock()

	if settleHook != nil {
		settleHook(ar.runID)
	}
	close(ar.done)
}

// settleHook is a test-only observation point (nil in production): it runs
// after the engine lock is released and before the history archive and the
// handle close, letting a deterministic test observe the store state
// mid-settle (owner task 2026-12-08 regression). Production never sets it.
var settleHook func(runID string)

// validateInputs checks the run arguments against the Definition's declared
// input contract: unknown keys are rejected, missing required inputs are
// rejected, declared types are strictly enforced (number normalizes to
// float64), defaults are parsed and type-checked, and every value is bounded
// (strings ≤ InstructionMaxArgStringLen runes, any value ≤
// InstructionMaxArgJSONBytes marshaled). Issues are reported sorted by input
// name — deterministic regardless of map iteration.
func validateInputs(snap *domain.InstructionEntry, args map[string]any) (map[string]any, error) {
	declared := map[string]domain.InstructionInput{}
	for _, in := range snap.Inputs {
		declared[in.Name] = in
	}
	var issues []string
	for name := range args {
		if _, ok := declared[name]; !ok {
			issues = append(issues, fmt.Sprintf("unknown_input: %q is not a declared input", name))
		}
	}
	out := map[string]any{}
	for _, in := range snap.Inputs {
		v, ok := args[in.Name]
		if !ok {
			if in.Required {
				issues = append(issues, fmt.Sprintf("missing_input: %q is required", in.Name))
				continue
			}
			if len(in.Default) > 0 {
				var dv any
				if err := json.Unmarshal(in.Default, &dv); err != nil {
					issues = append(issues, fmt.Sprintf("invalid_input: default of %q is not valid JSON", in.Name))
					continue
				}
				if !matchesDeclaredType(in.Type, dv) {
					issues = append(issues, fmt.Sprintf("invalid_input: default of %q does not match declared type %s", in.Name, in.Type))
					continue
				}
				if reason, bad := checkArgBound(in.Name, dv); bad {
					issues = append(issues, reason)
					continue
				}
				out[in.Name] = normalizeInputValue(in.Type, dv)
			}
			continue
		}
		if !matchesDeclaredType(in.Type, v) {
			issues = append(issues, fmt.Sprintf("invalid_input: value of %q is %T, declared type is %s", in.Name, v, in.Type))
			continue
		}
		if reason, bad := checkArgBound(in.Name, v); bad {
			issues = append(issues, reason)
			continue
		}
		out[in.Name] = normalizeInputValue(in.Type, v)
	}
	if len(issues) > 0 {
		sort.Strings(issues)
		return nil, apierrors.NewAPIError(apierrors.CodeBadRequest, issues[0], issues...)
	}
	return out, nil
}

func checkArgBound(name string, v any) (string, bool) {
	if s, ok := v.(string); ok && len([]rune(s)) > domain.InstructionMaxArgStringLen {
		return fmt.Sprintf("invalid_input: value of %q exceeds %d characters", name, domain.InstructionMaxArgStringLen), true
	}
	if jsonSize(v) > domain.InstructionMaxArgJSONBytes {
		return fmt.Sprintf("invalid_input: value of %q exceeds %d bytes", name, domain.InstructionMaxArgJSONBytes), true
	}
	return "", false
}

func normalizeInputValue(declared string, v any) any {
	if declared == domain.InstructionInputTypeNumber {
		return normalizeNumber(v)
	}
	return v
}

func jsonSize(v any) int {
	data, err := json.Marshal(v)
	if err != nil {
		return -1
	}
	return len(data)
}

func toMap(v any) map[string]any {
	m, _ := v.(map[string]any)
	return m
}
