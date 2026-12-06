package instructions

import (
	"context"
	"encoding/json"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/resource"
)

// ── fake InstructionStore ────────────────────────────────────────────────

type fakeStore struct {
	mu      sync.Mutex
	entries map[string]*domain.InstructionEntry
	gets    int
}

func newFakeStore() *fakeStore {
	return &fakeStore{entries: map[string]*domain.InstructionEntry{}}
}

func (f *fakeStore) put(e *domain.InstructionEntry) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.entries[e.ID] = e
}

func (f *fakeStore) GetInstruction(id string) (*domain.InstructionEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.gets++
	e, ok := f.entries[id]
	if !ok {
		return nil, errors.New("instruction not found: " + id)
	}
	return e.Clone(), nil
}

// ── fake CommandDelegate ─────────────────────────────────────────────────

type dispatchCall struct {
	Token    string
	TargetID string
}

type fakeCommands struct {
	mu sync.Mutex
	// gate, when non-nil, is waited on (closed to release) by EVERY call —
	// the deterministic fixture for "delegated call in flight" tests.
	gate chan struct{}
	// holdAfterCancel models the ratified delegation clarification: a
	// dispatched COMMAND cannot be recalled, so the call keeps blocking on
	// the gate EVEN AFTER the run context is cancelled (the engine never
	// promises an external operation stops). With the flag off, a cancelled
	// context deterministically wins over the gate.
	holdAfterCancel bool

	dispatchAttempts []dispatchCall
	savedAttempts    []string

	dispatchResult func(req CommandDispatchRequest) (CommandDispatchOutcome, error)
	savedResult    func(commandID string) (CommandDispatchOutcome, error)
}

func newFakeCommands() *fakeCommands {
	return &fakeCommands{}
}

// wait blocks on the gate. Without holdAfterCancel a cancelled context
// ALWAYS wins: after a timeout/cancel the delegate deterministically reports
// the cancellation instead of racing the gate release. With the flag on, the
// call drains until the gate closes and then reports the cancellation.
func (f *fakeCommands) wait(ctx context.Context) error {
	f.mu.Lock()
	gate := f.gate
	hold := f.holdAfterCancel
	f.mu.Unlock()
	if gate == nil {
		return ctx.Err()
	}
	if !hold {
		if err := ctx.Err(); err != nil {
			return err
		}
	}
	select {
	case <-gate:
		return ctx.Err()
	case <-ctx.Done():
		if !hold {
			return ctx.Err()
		}
		<-gate
		return ctx.Err()
	}
}

func (f *fakeCommands) Dispatch(ctx context.Context, req CommandDispatchRequest) (CommandDispatchOutcome, error) {
	f.mu.Lock()
	f.dispatchAttempts = append(f.dispatchAttempts, dispatchCall{Token: req.Token, TargetID: req.TargetID})
	fn := f.dispatchResult
	f.mu.Unlock()
	if err := f.wait(ctx); err != nil {
		return CommandDispatchOutcome{}, err
	}
	if fn != nil {
		return fn(req)
	}
	return CommandDispatchOutcome{Command: req.Token, TargetID: req.TargetID, Accepted: true, Status: "accepted"}, nil
}

func (f *fakeCommands) ExecuteSavedCommand(ctx context.Context, commandID string) (CommandDispatchOutcome, error) {
	f.mu.Lock()
	f.savedAttempts = append(f.savedAttempts, commandID)
	fn := f.savedResult
	f.mu.Unlock()
	if err := f.wait(ctx); err != nil {
		return CommandDispatchOutcome{}, err
	}
	if fn != nil {
		return fn(commandID)
	}
	return CommandDispatchOutcome{Command: commandID, Accepted: true, Status: "accepted"}, nil
}

// counts returns the number of ATTEMPTED dispatch and saved-command calls
// (an attempt is recorded before the gate wait, so a cancelled in-flight
// call still counts as attempted — and the next block never starts).
func (f *fakeCommands) counts() (dispatch int, saved int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return len(f.dispatchAttempts), len(f.savedAttempts)
}

// ── fake InstanceReader ──────────────────────────────────────────────────

type fakeInstances struct {
	mu     sync.Mutex
	list   []*domain.LaunchInstance
	err    error
	calls  int
	gate   chan struct{}
	report func() ([]*domain.LaunchInstance, error)
}

func (f *fakeInstances) ListInstances(ctx context.Context) ([]*domain.LaunchInstance, error) {
	f.mu.Lock()
	f.calls++
	gate := f.gate
	err := f.err
	list := f.list
	report := f.report
	f.mu.Unlock()
	if gate != nil {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-gate:
			if err := ctx.Err(); err != nil {
				return nil, err
			}
		}
	}
	if report != nil {
		return report()
	}
	return list, err
}

func (f *fakeInstances) setCalls(n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls = n
}

func instance(id string, modelID string, state domain.InstanceState, env map[string]string, exe string, args []string) *domain.LaunchInstance {
	return &domain.LaunchInstance{
		ID:          domain.InstanceID(id),
		ModelID:     modelID,
		State:       state,
		Environment: env,
		Executable:  exe,
		Args:        args,
	}
}

// numEqual compares a resolved value against a numeric expectation across
// the Go numeric shapes handlers may produce (projections carry ints, JSON
// decoding yields float64).
func numEqual(v any, want float64) bool {
	switch n := v.(type) {
	case int:
		return float64(n) == want
	case int64:
		return float64(n) == want
	case float64:
		return n == want
	}
	return false
}

// ── fake PipelineReader ──────────────────────────────────────────────────

type fakePipelines struct {
	mu        sync.Mutex
	pipelines map[string]*domain.PipelineEntry
	err       error
}

func (f *fakePipelines) GetPipeline(id string) (*domain.PipelineEntry, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.err != nil {
		return nil, f.err
	}
	p, ok := f.pipelines[id]
	if !ok {
		return nil, errors.New("pipeline not found: " + id)
	}
	return p, nil
}

// ── fake ResourceReader ──────────────────────────────────────────────────

type fakeResources struct {
	mu     sync.Mutex
	report resource.ResourceReport
	err    error
	calls  int
	gate   chan struct{}
}

func (f *fakeResources) Report(ctx context.Context) (resource.ResourceReport, error) {
	f.mu.Lock()
	f.calls++
	gate := f.gate
	rep := f.report
	err := f.err
	f.mu.Unlock()
	if gate != nil {
		select {
		case <-ctx.Done():
			return resource.ResourceReport{}, ctx.Err()
		case <-gate:
			if err := ctx.Err(); err != nil {
				return resource.ResourceReport{}, err
			}
		}
	}
	return rep, err
}

// ── fake AuditSink ───────────────────────────────────────────────────────

type auditRecord struct {
	Event  string
	Detail map[string]string
}

type fakeAudit struct {
	mu      sync.Mutex
	records []auditRecord
}

func (f *fakeAudit) Log(_ context.Context, event string, detail map[string]string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.records = append(f.records, auditRecord{Event: event, Detail: detail})
}

func (f *fakeAudit) events() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := make([]string, 0, len(f.records))
	for _, r := range f.records {
		out = append(out, r.Event)
	}
	return out
}

func (f *fakeAudit) last(event string) (auditRecord, bool) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for i := len(f.records) - 1; i >= 0; i-- {
		if f.records[i].Event == event {
			return f.records[i], true
		}
	}
	return auditRecord{}, false
}

// ── definition builders ──────────────────────────────────────────────────

func cfgRaw(cfg map[string]any) json.RawMessage {
	if cfg == nil {
		return nil
	}
	data, err := json.Marshal(cfg)
	if err != nil {
		panic(err)
	}
	return data
}

func block(id, typ string, cfg map[string]any) domain.InstructionBlock {
	return domain.InstructionBlock{ID: id, Type: typ, Config: cfgRaw(cfg)}
}

func edge(from, to string) domain.InstructionEdge {
	return domain.InstructionEdge{From: from, To: to}
}

func portEdge(from, port, to string) domain.InstructionEdge {
	return domain.InstructionEdge{From: from, FromPort: port, To: to}
}

// buildInstruction assembles a structurally valid Definition with the given
// blocks/edges and ratified defaults (the engine tests mutate it per case).
func buildInstruction(id, name string, blocks []domain.InstructionBlock, edges []domain.InstructionEdge) *domain.InstructionEntry {
	return &domain.InstructionEntry{
		ID:            id,
		Name:          name,
		Title:         "Title " + name,
		FormatVersion: domain.InstructionFormatVersionCurrent,
		Revision:      1,
		Blocks:        blocks,
		Edges:         edges,
		Execution: domain.InstructionExecution{
			TimeoutSeconds: domain.InstructionTimeoutDefault,
			MaxSteps:       domain.InstructionMaxStepsDefault,
		},
	}
}

func requireEngine(t *testing.T, deps EngineDeps) *Engine {
	t.Helper()
	e, err := NewEngine(deps)
	if err != nil {
		t.Fatalf("NewEngine: %v", err)
	}
	return e
}

func testSubject(perms ...string) *Subject {
	return NewSubject("test-session", perms...)
}

func runSubject() *Subject {
	return testSubject(PermInstructionsRun, PermCommandsExecute)
}

// waitForDone blocks until the run settles; it fails the test on timeout so a
// stuck executor is a FAIL, never a hang.
func waitForDone(t *testing.T, e *Engine, h *RunHandle, d time.Duration) {
	t.Helper()
	select {
	case <-h.Done:
	case <-time.After(d):
		t.Fatalf("run %s did not settle within %s", h.RunID, d)
	}
}
