package application

import (
	"context"
	"testing"

	"github.com/dsdred/goal/internal/instructions"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
)

// ARB-16 restart-completeness leg (Cycle F4, Owner point 6): the delegate
// audit parity is proven for pipeline.start and pipeline.stop in the frozen
// RED/GREEN file and for the restart DECISION MATRIX in the unit-level
// pipeline_audit_test.go legs, but no test drove the restart TOKEN itself
// through the real delegate. This limited regression closes that gap on the
// success path: a pipeline.start followed by a pipeline.restart delegation
// over the real CommandService + real services records exactly ONE
// pipeline.restart audit event carrying BOTH phase counters (stopped +
// started), the same bounded detail and the run initiator's attribution that
// the Commands surface records for the identical outcome (ADR 029 D-5,
// ADR 010 acceptance 9). New-code phase: the production path exists since
// F3, so this test is GREEN-phase-only by construction.
func TestCommandDelegate_PipelineRestartEmitsLifecycleAudit(t *testing.T) {
	repo, svc, pipeSvc, a := newDelegateAuditEnv(t)

	// A gracefully-stoppable model under the env's fake runtime so the
	// restart's stop phase reaches OutcomeStopped (the "graceful" arg keeps
	// it stoppable on both platforms, per the pipeline test convention).
	if err := repo.CreateModel(&storage.ModelEntry{ID: "mR", Name: "R", RuntimeID: "rt", Args: []string{"graceful"}}); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}
	entry := &storage.PipelineEntry{Name: "p-delegate-restart", Models: []storage.PipelineModel{{ModelID: "mR"}}}
	if err := pipeSvc.CreatePipeline(context.Background(), entry); err != nil {
		t.Fatalf("CreatePipeline: %v", err)
	}
	d := NewCommandDelegate(svc)

	// Precondition: the pipeline is running through the delegate itself.
	startOut, err := d.Dispatch(attributedCtx(), instructions.CommandDispatchRequest{
		Token: "pipeline.start", TargetID: entry.ID,
	})
	if err != nil {
		t.Fatalf("pipeline.start: %v", err)
	}
	if !startOut.Accepted {
		t.Fatalf("pipeline.start delegation = %+v, want accepted", startOut)
	}
	if evs := a.byName(audit.EventPipelineStart); len(evs) != 1 {
		t.Fatalf("precondition pipeline.start events = %d, want 1: %+v", len(evs), a.events)
	}

	out, err := d.Dispatch(attributedCtx(), instructions.CommandDispatchRequest{
		Token: "pipeline.restart", TargetID: entry.ID,
	})
	if err != nil {
		t.Fatalf("pipeline.restart: %v", err)
	}
	if !out.Accepted {
		t.Fatalf("pipeline.restart delegation = %+v, want accepted", out)
	}

	evs := a.byName(audit.EventPipelineRestart)
	if len(evs) != 1 {
		t.Fatalf("pipeline.restart events = %d (total %d), want exactly 1: %+v",
			len(evs), a.count(), a.events)
	}
	if evs[0].detail["pipeline_id"] != entry.ID {
		t.Fatalf("detail pipeline_id = %q, want %q: %+v", evs[0].detail["pipeline_id"], entry.ID, evs[0].detail)
	}
	// The restart detail carries BOTH phases (ADR 010 D6): the stopped
	// instance of the stop phase and the freshly started one of the start
	// phase, each counted once for this single-model pipeline.
	if evs[0].detail["stopped"] != "1" {
		t.Fatalf("detail stopped = %q, want 1: %+v", evs[0].detail["stopped"], evs[0].detail)
	}
	if evs[0].detail["started"] != "1" {
		t.Fatalf("detail started = %q, want 1: %+v", evs[0].detail["started"], evs[0].detail)
	}
	if _, hasErr := evs[0].detail["error"]; hasErr {
		t.Fatalf("a successful restart delegation must not carry an error token: %+v", evs[0].detail)
	}
	if evs[0].actor != "owner" || evs[0].ip != "203.0.113.7" {
		t.Fatalf("attribution = (%q, %q), want (owner, 203.0.113.7)", evs[0].actor, evs[0].ip)
	}
}
