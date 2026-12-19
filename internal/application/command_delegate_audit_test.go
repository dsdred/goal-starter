package application

import (
	"context"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/instructions"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
)

// ARB-16 (ADR 029 D-5/D-9 + I-3 clarification 9): a delegated lifecycle
// action from an Instruction keeps producing the SAME audit event, with the
// SAME bounded detail and the SAME attribution, that the Commands surface
// records for the identical direct outcome — and exactly ONE record per
// action. These tests drive the PUBLIC delegate API over the real
// CommandService + real instance/pipeline services (the instruction path's
// only bridge); the HTTP surface's own emission is pinned by the existing
// handler tests and is untouched by the delegate.
//
// The parity matrix (mirrors CommandsHandler.writeOutcome):
//   - pipeline.* success      → one event + identifier/counter detail
//   - incomplete-group result → one event + the classified error token
//   - model.* (any outcome)   → no event (model lifecycle stays unaudited)
//   - unresolvable target /
//     unknown token           → no event (the surface records nothing either)

func newDelegateAuditEnv(t *testing.T) (storage.Repository, *CommandService, *PipelineService, *captureAudit) {
	t.Helper()
	repo, svc, sup := newDispatchTestEnv(t)
	a := &captureAudit{}
	svc.WithAudit(a)
	return repo, svc, NewPipelineService(sup, repo), a
}

func createTestPipeline(t *testing.T, pipeSvc *PipelineService, name string) *storage.PipelineEntry {
	t.Helper()
	entry := &storage.PipelineEntry{Name: name, Models: []storage.PipelineModel{{ModelID: "mD"}}}
	if err := pipeSvc.CreatePipeline(context.Background(), entry); err != nil {
		t.Fatalf("CreatePipeline %s: %v", name, err)
	}
	return entry
}

func attributedCtx() context.Context {
	return audit.WithActorIP(context.Background(), "owner", "203.0.113.7")
}

// TestCommandDelegate_PipelineStartEmitsLifecycleAudit: a dispatch-block
// pipeline.start delegation records exactly one pipeline.start event with the
// same bounded detail and the run initiator's attribution as the direct
// Commands-surface command.
func TestCommandDelegate_PipelineStartEmitsLifecycleAudit(t *testing.T) {
	_, svc, pipeSvc, a := newDelegateAuditEnv(t)
	pipe := createTestPipeline(t, pipeSvc, "p-delegate-start")
	d := NewCommandDelegate(svc)

	out, err := d.Dispatch(attributedCtx(), instructions.CommandDispatchRequest{
		Token: "pipeline.start", TargetID: pipe.ID,
	})
	if err != nil {
		t.Fatalf("Dispatch: %v", err)
	}
	if !out.Accepted {
		t.Fatalf("pipeline.start delegation = %+v, want accepted", out)
	}

	evs := a.byName(audit.EventPipelineStart)
	if len(evs) != 1 {
		t.Fatalf("pipeline.start events = %d (total %d), want exactly 1: %+v",
			len(evs), a.count(), a.events)
	}
	if evs[0].detail["pipeline_id"] != pipe.ID {
		t.Fatalf("detail pipeline_id = %q, want %q: %+v", evs[0].detail["pipeline_id"], pipe.ID, evs[0].detail)
	}
	if evs[0].detail["started"] != "1" {
		t.Fatalf("detail started = %q, want 1: %+v", evs[0].detail["started"], evs[0].detail)
	}
	if _, hasErr := evs[0].detail["error"]; hasErr {
		t.Fatalf("a successful delegation must not carry an error token: %+v", evs[0].detail)
	}
	if evs[0].actor != "owner" || evs[0].ip != "203.0.113.7" {
		t.Fatalf("attribution = (%q, %q), want (owner, 203.0.113.7)", evs[0].actor, evs[0].ip)
	}
}

// TestCommandDelegate_SavedCommandPipelineStopEmitsLifecycleAudit: the
// run_saved path (ExecuteSavedCommand) records the same single pipeline.stop
// event as its direct counterpart (ADR 028 D-11 parity via the delegate).
func TestCommandDelegate_SavedCommandPipelineStopEmitsLifecycleAudit(t *testing.T) {
	_, svc, pipeSvc, a := newDelegateAuditEnv(t)
	pipe := createTestPipeline(t, pipeSvc, "p-delegate-saved")
	cmd := &storage.CommandEntry{Name: "c-stop", TargetType: "pipeline", Action: "stop", TargetID: pipe.ID}
	if err := svc.CreateCommand(context.Background(), cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	d := NewCommandDelegate(svc)

	out, err := d.ExecuteSavedCommand(attributedCtx(), cmd.ID)
	if err != nil {
		t.Fatalf("ExecuteSavedCommand: %v", err)
	}
	if !out.Accepted || out.Command != "pipeline.stop" {
		t.Fatalf("saved execution = %+v, want accepted pipeline.stop", out)
	}

	evs := a.byName(audit.EventPipelineStop)
	if len(evs) != 1 {
		t.Fatalf("pipeline.stop events = %d, want exactly 1: %+v", len(evs), a.events)
	}
	if evs[0].detail["pipeline_id"] != pipe.ID {
		t.Fatalf("detail pipeline_id = %q, want %q: %+v", evs[0].detail["pipeline_id"], pipe.ID, evs[0].detail)
	}
	if evs[0].detail["stopped"] != "1" {
		t.Fatalf("detail stopped = %q, want 1: %+v", evs[0].detail["stopped"], evs[0].detail)
	}
	if _, hasErr := evs[0].detail["error"]; hasErr {
		t.Fatalf("a successful execution must not carry an error token: %+v", evs[0].detail)
	}
	if evs[0].actor != "owner" || evs[0].ip != "203.0.113.7" {
		t.Fatalf("attribution = (%q, %q), want (owner, 203.0.113.7)", evs[0].actor, evs[0].ip)
	}
}

// TestCommandDelegate_PipelineStopIncompleteGroupEmitsClassifiedAudit: an
// incomplete group result records the same single event with the SAME
// classified error token the Commands surface records (BF-02a parity) — the
// delegation's block-level failure never suppresses the audit.
func TestCommandDelegate_PipelineStopIncompleteGroupEmitsClassifiedAudit(t *testing.T) {
	repo, svc, pipeSvc, a := newDelegateAuditEnv(t)
	pipe := createTestPipeline(t, pipeSvc, "p-delegate-incomplete")

	// An owned active instance the supervisor does not know about (the
	// TestPipelineStop_FailureDoesNotBlock fixture shape): the stop fails
	// with ErrInstanceNotFound → the stop-phase group aggregate.
	now := time.Now()
	if err := repo.CreateLaunchInstance(&storage.LaunchInstanceEntry{
		ID: "ghost-1", ModelID: "mD", State: "running", PID: 99999,
		PipelineID: pipe.ID, CreatedAt: now, UpdatedAt: now,
	}); err != nil {
		t.Fatalf("CreateLaunchInstance: %v", err)
	}

	d := NewCommandDelegate(svc)
	out, err := d.Dispatch(attributedCtx(), instructions.CommandDispatchRequest{
		Token: "pipeline.stop", TargetID: pipe.ID,
	})
	if err != nil {
		t.Fatalf("Dispatch: %v", err)
	}
	if out.Accepted {
		t.Fatalf("an incomplete group must flatten to a failed block, got accepted: %+v", out)
	}

	evs := a.byName(audit.EventPipelineStop)
	if len(evs) != 1 {
		t.Fatalf("pipeline.stop events = %d, want exactly 1: %+v", len(evs), a.events)
	}
	if evs[0].detail["pipeline_id"] != pipe.ID {
		t.Fatalf("detail pipeline_id = %q, want %q: %+v", evs[0].detail["pipeline_id"], pipe.ID, evs[0].detail)
	}
	if evs[0].detail["failed"] != "1" {
		t.Fatalf("detail failed = %q, want 1: %+v", evs[0].detail["failed"], evs[0].detail)
	}
	if evs[0].detail["error"] != "pipeline_stop_incomplete" {
		t.Fatalf("detail error = %q, want the classified token pipeline_stop_incomplete: %+v",
			evs[0].detail["error"], evs[0].detail)
	}
	if evs[0].actor != "owner" || evs[0].ip != "203.0.113.7" {
		t.Fatalf("attribution = (%q, %q), want (owner, 203.0.113.7)", evs[0].actor, evs[0].ip)
	}
}

// TestCommandDelegate_ModelCommandsStayUnaudited: model lifecycle stays
// unaudited on EVERY path (API.md D-11 parity — model.* emits none, direct or
// delegated). Preservation pin: green by design on both the RED and GREEN
// runs.
func TestCommandDelegate_ModelCommandsStayUnaudited(t *testing.T) {
	_, svc, _, a := newDelegateAuditEnv(t)
	d := NewCommandDelegate(svc)

	out, err := d.Dispatch(attributedCtx(), instructions.CommandDispatchRequest{
		Token: "model.stop", TargetID: "mD",
	})
	if err != nil {
		t.Fatalf("Dispatch: %v", err)
	}
	if !out.Accepted {
		t.Fatalf("model.stop delegation = %+v, want accepted", out)
	}
	if a.count() != 0 {
		t.Fatalf("model.* delegation must emit no audit event, got %d: %+v", a.count(), a.events)
	}
}

// TestCommandDelegate_UnresolvableTargetEmitsNothing: an unresolvable target
// is a bounded 404 with NO audit on the Commands surface (commands.go
// writeOutcome) — the delegate records nothing either. Preservation pin.
func TestCommandDelegate_UnresolvableTargetEmitsNothing(t *testing.T) {
	_, svc, _, a := newDelegateAuditEnv(t)
	d := NewCommandDelegate(svc)

	out, err := d.Dispatch(attributedCtx(), instructions.CommandDispatchRequest{
		Token: "pipeline.stop", TargetID: "no-such-pipeline",
	})
	if err != nil {
		t.Fatalf("Dispatch: %v", err)
	}
	if out.Accepted {
		t.Fatalf("a missing pipeline must not be accepted: %+v", out)
	}
	if a.count() != 0 {
		t.Fatalf("an unresolvable target must emit no audit event, got %d: %+v", a.count(), a.events)
	}
}

// TestCommandDelegate_UnknownTokenEmitsNothing: a command outside the closed
// vocabulary is a bounded 400 with no audit — the delegate records nothing
// either. Preservation pin.
func TestCommandDelegate_UnknownTokenEmitsNothing(t *testing.T) {
	_, svc, _, a := newDelegateAuditEnv(t)
	d := NewCommandDelegate(svc)

	out, err := d.Dispatch(attributedCtx(), instructions.CommandDispatchRequest{
		Token: "pipeline.explode", TargetID: "mD",
	})
	if err != nil {
		t.Fatalf("Dispatch: %v", err)
	}
	if out.Accepted {
		t.Fatalf("an unknown token must not be accepted: %+v", out)
	}
	if a.count() != 0 {
		t.Fatalf("an unknown token must emit no audit event, got %d: %+v", a.count(), a.events)
	}
}
