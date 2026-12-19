package application

import (
	"errors"
	"fmt"
	"testing"

	"github.com/dsdred/goal/internal/process"
	"github.com/dsdred/goal/internal/webui/audit"
)

// delegatedPipelineAudit is the instruction path's audit decision (ARB-16).
// The behavioral e2e parity (real services, real attribution) is pinned by
// command_delegate_audit_test.go; these unit legs cover the decision matrix
// exhaustively — every branch of the shared emitter, including the aggregate
// classifications whose e2e fixtures would need process-level fault
// injection. This file tests NEW code introduced with the fix (the decision
// function did not exist before ARB-16), so it lands with the GREEN phase by
// design; its RED state is "function absent", never a behavioral defect.

func TestDelegatedPipelineAudit_StartSuccess(t *testing.T) {
	out := DispatchOutcome{
		Command: tokenPipelineStart, TargetID: "p1",
		PipelineStart: &PipelineStartResult{
			PipelineID: "p1",
			Results: []PipelineEntryStart{
				{Status: OutcomeStarted},
				{Status: OutcomeAlreadyRunning},
				{Status: OutcomeOrphanSkipped},
			},
		},
	}
	event, detail, ok := delegatedPipelineAudit(out)
	if !ok || event != audit.EventPipelineStart {
		t.Fatalf("decision = (%q, %v), want pipeline.start", event, ok)
	}
	if detail["pipeline_id"] != "p1" || detail["started"] != "1" ||
		detail["already_running"] != "1" || detail["orphan_skipped"] != "1" {
		t.Fatalf("detail = %+v", detail)
	}
	if _, has := detail["error"]; has {
		t.Fatalf("success must not carry an error token: %+v", detail)
	}
}

func TestDelegatedPipelineAudit_StopSuccess(t *testing.T) {
	out := DispatchOutcome{
		Command: tokenPipelineStop, TargetID: "p1",
		PipelineStop: &PipelineStopResult{
			PipelineID: "p1",
			Results:    []PipelineEntryStop{{Status: OutcomeStopped}, {Status: OutcomeStopped}},
		},
	}
	event, detail, ok := delegatedPipelineAudit(out)
	if !ok || event != audit.EventPipelineStop {
		t.Fatalf("decision = (%q, %v), want pipeline.stop", event, ok)
	}
	if detail["pipeline_id"] != "p1" || detail["stopped"] != "2" {
		t.Fatalf("detail = %+v", detail)
	}
}

func TestDelegatedPipelineAudit_RestartSuccessSumsPhases(t *testing.T) {
	// The restart detail carries BOTH phases: the phase-specific counters keep
	// their distinct keys and `failed` is the SUM of the two phases (ADR 010
	// D6) — the two phases never overwrite each other's count.
	out := DispatchOutcome{
		Command: tokenPipelineRestart, TargetID: "p1",
		PipelineRestart: &PipelineRestartResult{
			PipelineID: "p1",
			StartResults: []PipelineEntryStart{
				{Status: OutcomeStarted},
				{Status: OutcomeFailed},
			},
			StopResults: []PipelineEntryStop{
				{Status: OutcomeStopped},
				{Status: OutcomeFailed},
			},
		},
	}
	event, detail, ok := delegatedPipelineAudit(out)
	if !ok || event != audit.EventPipelineRestart {
		t.Fatalf("decision = (%q, %v), want pipeline.restart", event, ok)
	}
	if detail["pipeline_id"] != "p1" || detail["started"] != "1" ||
		detail["stopped"] != "1" || detail["failed"] != "2" {
		t.Fatalf("detail = %+v, want started=1 stopped=1 failed=2 (the sum)", detail)
	}
}

func TestDelegatedPipelineAudit_StartAggregateClassified(t *testing.T) {
	var c lifecycleCollector
	c.add(PipelineFailure{Phase: PhaseStart, Reason: ReasonStartFailed},
		fmt.Errorf("spawn: %w", process.ErrPersistenceFailure))
	aggErr := c.startAggregate("p1")

	out := DispatchOutcome{
		Command: tokenPipelineStart, TargetID: "p1",
		PipelineStart:    &PipelineStartResult{PipelineID: "p1", Results: []PipelineEntryStart{{Status: OutcomeFailed}}},
		PipelineStartErr: aggErr,
	}
	event, detail, ok := delegatedPipelineAudit(out)
	if !ok || event != audit.EventPipelineStart {
		t.Fatalf("decision = (%q, %v), want the start event even on an aggregate", event, ok)
	}
	if detail["error"] != "pipeline_start_failed" || detail["failed"] != "1" {
		t.Fatalf("detail = %+v, want the classified server-side token + the counter", detail)
	}
}

func TestDelegatedPipelineAudit_StopAggregateShutdownClass(t *testing.T) {
	var c lifecycleCollector
	c.add(PipelineFailure{Phase: PhaseStop, Reason: ReasonShuttingDown}, process.ErrLaunchAbortedByShutdown)
	aggErr := c.stopAggregate(PhaseStop, "p1")

	out := DispatchOutcome{
		Command: tokenPipelineStop, TargetID: "p1",
		PipelineStop:    &PipelineStopResult{PipelineID: "p1", Results: []PipelineEntryStop{{Status: OutcomeFailed}}},
		PipelineStopErr: aggErr,
	}
	event, detail, ok := delegatedPipelineAudit(out)
	if !ok || event != audit.EventPipelineStop {
		t.Fatalf("decision = (%q, %v), want the stop event", event, ok)
	}
	if detail["error"] != groupTokenShuttingDown {
		t.Fatalf("detail error = %q, want the shutdown-class token", detail["error"])
	}
}

func TestDelegatedPipelineAudit_RestartAggregateConflictClass(t *testing.T) {
	var c lifecycleCollector
	c.add(PipelineFailure{Phase: PhaseRestart, Reason: ReasonStopFailed}, errors.New("plain failure"))
	aggErr := c.stopAggregate(PhaseRestart, "p1")

	out := DispatchOutcome{
		Command: tokenPipelineRestart, TargetID: "p1",
		PipelineRestart: &PipelineRestartResult{
			PipelineID:  "p1",
			StopResults: []PipelineEntryStop{{Status: OutcomeFailed}},
		},
		PipelineRestartErr: aggErr,
	}
	event, detail, ok := delegatedPipelineAudit(out)
	if !ok || event != audit.EventPipelineRestart {
		t.Fatalf("decision = (%q, %v), want the restart event", event, ok)
	}
	if detail["error"] != "pipeline_restart_incomplete" {
		t.Fatalf("detail error = %q, want the conflict-class token", detail["error"])
	}
}

func TestDelegatedPipelineAudit_NonAggregateErrorEmitsNothing(t *testing.T) {
	// A non-aggregate service failure is a plain 500 on the Commands surface
	// with NO audit — the delegate records nothing either (writeOutcome parity).
	out := DispatchOutcome{
		Command: tokenPipelineStart, TargetID: "p1",
		PipelineStart:    &PipelineStartResult{PipelineID: "p1"},
		PipelineStartErr: errors.New("plain failure"),
	}
	if _, _, ok := delegatedPipelineAudit(out); ok {
		t.Fatal("a non-aggregate failure must record no event")
	}
}

func TestDelegatedPipelineAudit_NilResultIsFailOpen(t *testing.T) {
	// The service contract never pairs an aggregate with a nil result; the
	// guard keeps the audit from ever panicking inside the run goroutine.
	out := DispatchOutcome{Command: tokenPipelineStart, TargetID: "p1"}
	if _, _, ok := delegatedPipelineAudit(out); ok {
		t.Fatal("a nil result must record no event and must not panic")
	}
}

func TestDelegatedPipelineAudit_NoEventTokens(t *testing.T) {
	// model.* stays unaudited on every path; instance.* is unreachable from an
	// Instruction (the closed registry vocabulary); an unknown token records
	// nothing — all mirroring the Commands surface.
	cases := []DispatchOutcome{
		{Command: tokenModelStart, TargetID: "m1", Instance: nil},
		{Command: tokenModelStop, TargetID: "m1", Status: "stopped"},
		{Command: tokenModelRestart, TargetID: "m1", Status: "restarted"},
		{Command: tokenInstanceStop, TargetID: "i1", Status: "stopped"},
		{Command: "pipeline.explode", TargetID: "p1"},
	}
	for _, out := range cases {
		if _, _, ok := delegatedPipelineAudit(out); ok {
			t.Fatalf("token %q must record no event", out.Command)
		}
	}
}
