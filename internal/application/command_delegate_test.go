package application

import (
	"context"
	"errors"
	"testing"

	"github.com/dsdred/goal/internal/instructions"
	"github.com/dsdred/goal/internal/storage"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// Unit tests for the COMMAND delegation adapter mapping (ADR 029 D-9):
// every CommandService error shape flattens to a bounded engine outcome,
// and a clean delegation is Accepted=true WITHOUT any readiness or
// terminal-state claim (accepted ≠ completed, ADR 024 D-10).

func TestMapDispatchOutcome(t *testing.T) {
	cases := []struct {
		name       string
		out        DispatchOutcome
		wantAcc    bool
		wantStatus string
		wantReason string
	}{
		{
			name:       "clean delegation with status",
			out:        DispatchOutcome{Command: "model.stop", TargetID: "m-1", Status: "stopped"},
			wantAcc:    true,
			wantStatus: "stopped",
		},
		{
			name:       "clean delegation without status defaults to accepted",
			out:        DispatchOutcome{Command: "model.start", TargetID: "m-1"},
			wantAcc:    true,
			wantStatus: "accepted",
		},
		{
			name:       "APIErr not found",
			out:        DispatchOutcome{APIErr: apierrors.NewAPIError(apierrors.CodeNotFound, "gone")},
			wantReason: "target_missing",
		},
		{
			name:       "APIErr conflict",
			out:        DispatchOutcome{APIErr: apierrors.NewAPIError(apierrors.CodeConflict, "in flight")},
			wantReason: "launch_in_flight",
		},
		{
			name:       "APIErr unknown command",
			out:        DispatchOutcome{APIErr: apierrors.NewAPIError(apierrors.CodeUnknownCommand, "nope")},
			wantReason: "unknown_command",
		},
		{
			name:       "APIErr other code is generic",
			out:        DispatchOutcome{APIErr: apierrors.NewAPIError(apierrors.CodeBadRequest, "bad")},
			wantReason: "dispatch_failed",
		},
		{
			name:       "APIErr wins over raw500",
			out:        DispatchOutcome{APIErr: apierrors.NewAPIError(apierrors.CodeNotFound, "gone"), Raw500: errors.New("raw")},
			wantReason: "target_missing",
		},
		{
			name:       "raw500",
			out:        DispatchOutcome{Raw500: errors.New("boom")},
			wantReason: "dispatch_failed",
		},
		{
			name:       "lifecycle error",
			out:        DispatchOutcome{LifecycleErr: errors.New("boom")},
			wantReason: "dispatch_failed",
		},
		{
			name:       "pipeline start error",
			out:        DispatchOutcome{PipelineStartErr: errors.New("boom")},
			wantReason: "dispatch_failed",
		},
		{
			name:       "pipeline stop error",
			out:        DispatchOutcome{PipelineStopErr: errors.New("boom")},
			wantReason: "dispatch_failed",
		},
		{
			name:       "pipeline restart error",
			out:        DispatchOutcome{PipelineRestartErr: errors.New("boom")},
			wantReason: "dispatch_failed",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := mapDispatchOutcome("model.stop", "m-1", tc.out)
			if res.Accepted != tc.wantAcc {
				t.Fatalf("Accepted = %v, want %v (%+v)", res.Accepted, tc.wantAcc, res)
			}
			if tc.wantAcc {
				if res.Status != tc.wantStatus {
					t.Fatalf("Status = %q, want %q", res.Status, tc.wantStatus)
				}
				if res.ErrReason != "" {
					t.Fatalf("successful delegation must carry no reason, got %q", res.ErrReason)
				}
			} else {
				if res.ErrReason != tc.wantReason {
					t.Fatalf("ErrReason = %q, want %q", res.ErrReason, tc.wantReason)
				}
				if res.Status != "" {
					t.Fatalf("rejected delegation must carry no status, got %q", res.Status)
				}
			}
			if res.Command != "model.stop" || res.TargetID != "m-1" {
				t.Fatalf("identity not echoed: %+v", res)
			}
		})
	}
}

// A saved Command that no longer exists is the bounded command_missing
// VALUE (never a Go error): the engine records it as a failed step reason.
func TestCommandDelegate_MissingSavedCommandIsAValue(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	d := NewCommandDelegate(NewCommandService(repo, nil, nil))
	out, err := d.ExecuteSavedCommand(context.Background(), "cmd-gone")
	if err != nil {
		t.Fatalf("missing saved command must not be a Go error: %v", err)
	}
	if out.Accepted || out.ErrReason != "command_missing" || out.Command != "cmd-gone" {
		t.Fatalf("outcome = %+v, want command_missing value", out)
	}
}

// TestCommandDelegate_SavedCommandChangedMidRun pins the bounded I-2 review B
// semantics: a saved Command is resolved LIVE at block-invocation time, so a
// change between admission and the block execution must NOT pin the old
// target, and the Definition snapshot is not an infrastructure snapshot
// either. The delegate always echoes the resolved (Command, TargetID)
// identity — including on bounded rejection paths — which makes the
// resolution deterministic to observe.
func TestCommandDelegate_SavedCommandChangedMidRun(t *testing.T) {
	repo, svc, _ := newDispatchTestEnv(t)
	ctx := context.Background()
	d := NewCommandDelegate(svc)

	if err := repo.CreateModel(&storage.ModelEntry{ID: "mE", Name: "E", RuntimeID: "rt"}); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}
	cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "stop", TargetID: "mD"}
	if err := svc.CreateCommand(ctx, cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}

	out1, err := d.ExecuteSavedCommand(ctx, cmd.ID)
	if err != nil {
		t.Fatalf("ExecuteSavedCommand: %v", err)
	}
	if out1.Command != "model.stop" || out1.TargetID != "mD" {
		t.Fatalf("first resolution = %+v, want live mD", out1)
	}

	// The saved Command CHANGES between the admission-time observation and
	// the block invocation: the next call must resolve the new definition.
	cmd.TargetID = "mE"
	if err := svc.UpdateCommand(ctx, cmd); err != nil {
		t.Fatalf("UpdateCommand: %v", err)
	}
	out2, err := d.ExecuteSavedCommand(ctx, cmd.ID)
	if err != nil {
		t.Fatalf("ExecuteSavedCommand after change: %v", err)
	}
	if out2.TargetID != "mE" || out2.Command != "model.stop" {
		t.Fatalf("changed command must resolve LIVE to mE, got %+v (stale snapshot leaked)", out2)
	}

	// The Command is DELETED before the next block invocation: the bounded
	// command_missing value, never a Go error and never the stale definition.
	if err := svc.DeleteCommand(ctx, cmd.ID); err != nil {
		t.Fatalf("DeleteCommand: %v", err)
	}
	out3, err := d.ExecuteSavedCommand(ctx, cmd.ID)
	if err != nil {
		t.Fatalf("deleted saved command must not be a Go error: %v", err)
	}
	if out3.Accepted || out3.ErrReason != "command_missing" || out3.Command != cmd.ID {
		t.Fatalf("outcome = %+v, want command_missing value", out3)
	}

	// The TARGET is gone (deleted after admission): the bounded target_missing
	// value echoing the live-resolved identity.
	cmd2 := &storage.CommandEntry{Name: "c2", TargetType: "model", Action: "stop", TargetID: "mD"}
	if err := svc.CreateCommand(ctx, cmd2); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	if err := repo.DeleteModel("mD"); err != nil {
		t.Fatalf("DeleteModel: %v", err)
	}
	out4, err := d.ExecuteSavedCommand(ctx, cmd2.ID)
	if err != nil {
		t.Fatalf("ExecuteSavedCommand with gone target: %v", err)
	}
	if out4.Accepted || out4.ErrReason != "target_missing" || out4.TargetID != "mD" {
		t.Fatalf("outcome = %+v, want target_missing value echoing mD", out4)
	}
}

func TestCommandDelegate_UnwiredServiceIsAWiringFault(t *testing.T) {
	req := instructions.CommandDispatchRequest{Token: "model.stop", TargetID: "m-1"}
	var d *commandDelegate
	if _, err := d.Dispatch(context.Background(), req); err == nil {
		t.Fatal("nil delegate must return the wiring-fault error")
	}
	if _, err := d.ExecuteSavedCommand(context.Background(), "cmd-1"); err == nil {
		t.Fatal("nil delegate must return the wiring-fault error")
	}
	d2 := NewCommandDelegate(nil)
	if _, err := d2.Dispatch(context.Background(), req); err == nil {
		t.Fatal("nil service must return the wiring-fault error")
	}
}
