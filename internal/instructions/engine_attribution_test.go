package instructions

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/webui/audit"
)

// ctxRecordingCommands wraps fakeCommands and records the audit attribution
// the engine carries in the context it hands to a delegated COMMAND block.
// ARB-16 (ADR 029 D-5/D-9): delegated lifecycle actions keep producing their
// existing audit events attributed to the run's initiator, so the admission
// request's actor + source IP must survive the admission→run context
// boundary (the run context is admission-independent: a run outlives its
// request).
type ctxRecordingCommands struct {
	inner *fakeCommands

	mu     sync.Mutex
	called int
	actor  string
	ip     string
}

func (c *ctxRecordingCommands) record(ctx context.Context) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.called++
	c.actor, c.ip = audit.ActorIP(ctx)
}

func (c *ctxRecordingCommands) Dispatch(ctx context.Context, req CommandDispatchRequest) (CommandDispatchOutcome, error) {
	c.record(ctx)
	return c.inner.Dispatch(ctx, req)
}

func (c *ctxRecordingCommands) ExecuteSavedCommand(ctx context.Context, commandID string) (CommandDispatchOutcome, error) {
	c.record(ctx)
	return c.inner.ExecuteSavedCommand(ctx, commandID)
}

func TestEngine_DelegatedBlockSeesAdmissionAttribution(t *testing.T) {
	reg, err := MVPRegistry()
	if err != nil {
		t.Fatalf("MVPRegistry: %v", err)
	}
	store := newFakeStore()
	rec := &ctxRecordingCommands{inner: newFakeCommands()}
	e := requireEngine(t, EngineDeps{
		Store:     store,
		Commands:  rec,
		Instances: &fakeInstances{},
		Pipelines: &fakePipelines{pipelines: map[string]*domain.PipelineEntry{}},
		Resources: &fakeResources{},
		Audit:     &fakeAudit{},
		Registry:  reg,
	})

	def := buildInstruction("i-attr", "attribution",
		[]domain.InstructionBlock{
			block("cmd1", domain.BlockTypeCommandDispatch, map[string]any{
				"command":   "pipeline.stop",
				"target_id": "p-1",
			}),
		}, nil)
	store.put(def)

	// The admission context carries the transport-resolved actor + IP exactly
	// as handlers/instructions.go auditContext builds it in production.
	admission := audit.WithActorIP(context.Background(), "owner", "203.0.113.7")
	hd, err := e.StartRun(admission, runSubject(), "i-attr", nil)
	if err != nil {
		t.Fatalf("StartRun: %v", err)
	}
	waitForDone(t, e, hd, 10*time.Second)

	rec.mu.Lock()
	defer rec.mu.Unlock()
	if rec.called != 1 {
		t.Fatalf("delegated dispatch calls = %d, want 1", rec.called)
	}
	if rec.actor != "owner" || rec.ip != "203.0.113.7" {
		t.Fatalf("delegated block attribution = (%q, %q), want (owner, 203.0.113.7): "+
			"the admission attribution must survive into the run context (ARB-16)", rec.actor, rec.ip)
	}
}
