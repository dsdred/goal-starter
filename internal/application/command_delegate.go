package application

import (
	"context"

	"github.com/dsdred/goal/internal/instructions"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// commandDelegate adapts the existing CommandService onto the engine's
// instructions.CommandDelegate seam (ADR 029 D-9): a COMMAND block reaches
// lifecycle effects ONLY through CommandService.Dispatch / ExecuteSavedCommand
// — the same closed token set, the same ADR 017 arbitration, the same
// "accepted, not completed" semantics. The engine holds no lifecycle
// knowledge of its own; this adapter is the single bridge, and it flattens
// the transport-independent DispatchOutcome into the bounded
// instructions.CommandDispatchOutcome the engine records.
//
// It performs NO second arbitration and NO readiness claim: a successful
// delegation is Accepted=true with the outcome's Status (or "accepted"),
// never a terminal-state or model-readiness assertion.
type commandDelegate struct {
	svc *CommandService
}

// NewCommandDelegate wires the engine's COMMAND delegation to a
// CommandService. The returned value satisfies instructions.CommandDelegate.
func NewCommandDelegate(svc *CommandService) instructions.CommandDelegate {
	return &commandDelegate{svc: svc}
}

// Dispatch maps one closed-token dispatch. Business rejections are VALUES
// (Accepted=false + a bounded ErrReason), never Go errors — the error return
// is reserved for a nil service (a wiring fault), which the engine treats as
// a failed block.
func (d *commandDelegate) Dispatch(ctx context.Context, req instructions.CommandDispatchRequest) (instructions.CommandDispatchOutcome, error) {
	if d == nil || d.svc == nil {
		return instructions.CommandDispatchOutcome{}, apierrors.NewAPIError(apierrors.CodeInternalServer, "command service not wired")
	}
	out := d.svc.Dispatch(ctx, DispatchRequest{Command: req.Token, TargetID: req.TargetID})
	return mapDispatchOutcome(req.Token, req.TargetID, out), nil
}

// ExecuteSavedCommand resolves a saved Command against live existence and
// dispatches its closed token (ADR 028 D-2/D-7, ADR 029 D-9). A Command that
// no longer exists is the bounded `command_missing` value, not a Go error;
// the resolved target's own not-found stays `target_missing` (the CommandService
// preserves the exact ADR 024 not_found result for a deleted target).
func (d *commandDelegate) ExecuteSavedCommand(ctx context.Context, commandID string) (instructions.CommandDispatchOutcome, error) {
	if d == nil || d.svc == nil {
		return instructions.CommandDispatchOutcome{}, apierrors.NewAPIError(apierrors.CodeInternalServer, "command service not wired")
	}
	out, err := d.svc.ExecuteSavedCommand(ctx, commandID)
	if err != nil {
		// A missing saved Command is the bounded command_missing token; the
		// CommandService surfaces it as a not_found APIError.
		return instructions.CommandDispatchOutcome{
			Command:   commandID,
			Accepted:  false,
			ErrReason: "command_missing",
		}, nil
	}
	return mapDispatchOutcome(out.Command, out.TargetID, out), nil
}

// mapDispatchOutcome flattens a DispatchOutcome into the bounded engine
// outcome. The mapping preserves the accepted≠completed and running≠readiness
// semantics: any error field or an APIErr becomes Accepted=false with a
// bounded reason token; a clean delegation becomes Accepted=true with the
// outcome's Status (or "accepted" when the token carries no status body).
func mapDispatchOutcome(command, targetID string, out DispatchOutcome) instructions.CommandDispatchOutcome {
	res := instructions.CommandDispatchOutcome{Command: command, TargetID: targetID}
	if out.APIErr != nil {
		res.Accepted = false
		res.ErrReason = boundedReasonForAPIErr(out.APIErr)
		return res
	}
	// Raw500 / LifecycleErr / any pipeline error aggregate is a bounded
	// dispatch_failed — the engine never claims a partial or terminal state.
	if out.Raw500 != nil || out.LifecycleErr != nil ||
		out.PipelineStartErr != nil || out.PipelineStopErr != nil || out.PipelineRestartErr != nil {
		res.Accepted = false
		res.ErrReason = "dispatch_failed"
		return res
	}
	res.Accepted = true
	if out.Status != "" {
		res.Status = out.Status
	} else {
		res.Status = "accepted"
	}
	return res
}

// boundedReasonForAPIErr maps a precomputed bounded error to the engine's
// reason vocabulary (ADR 029 D-9): a missing target is `target_missing`, an
// in-flight precheck is `launch_in_flight`, an unknown token is
// `unknown_command`; anything else is the generic `dispatch_failed`.
func boundedReasonForAPIErr(e *apierrors.APIError) string {
	switch e.Code {
	case apierrors.CodeNotFound:
		return "target_missing"
	case apierrors.CodeConflict:
		return "launch_in_flight"
	case apierrors.CodeUnknownCommand:
		return "unknown_command"
	default:
		return "dispatch_failed"
	}
}
