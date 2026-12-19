package application

import (
	"errors"
	"strconv"

	"github.com/dsdred/goal/internal/process"
	"github.com/dsdred/goal/internal/webui/audit"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// Pipeline lifecycle audit detail and classification (ADR 010 D6: pipeline_id
// + bounded counters only, never instance identity or raw error text). These
// helpers are the SINGLE SOURCE for the pipeline.* audit detail format: the
// HTTP adapter (request-bound emission) and the instruction delegate (ARB-16:
// delegated lifecycle actions keep producing their existing audit events,
// ADR 029 D-5) both build their detail through them, so the two paths can
// never drift apart. ONE publisher per path: each path emits exactly once.

const auditPipelineIDKey = "pipeline_id"

// groupTokenShuttingDown mirrors the Commands-surface lifecycle token of the
// same name (handlers.lifecycleTokens): the stable client-visible vocabulary
// for a shutdown-class refusal, never raw error text.
const groupTokenShuttingDown = "shutting_down"

func StartAuditDetail(res *PipelineStartResult) map[string]string {
	detail := map[string]string{auditPipelineIDKey: res.PipelineID}
	for _, e := range res.Results {
		switch e.Status {
		case OutcomeStarted:
			detail["started"] = inc(detail["started"])
		case OutcomeAlreadyRunning:
			detail["already_running"] = inc(detail["already_running"])
		case OutcomeOrphanSkipped:
			detail["orphan_skipped"] = inc(detail["orphan_skipped"])
		case OutcomeFailed:
			detail["failed"] = inc(detail["failed"])
		}
	}
	return detail
}

func StopAuditDetail(res *PipelineStopResult) map[string]string {
	detail := map[string]string{auditPipelineIDKey: res.PipelineID}
	for _, e := range res.Results {
		switch e.Status {
		case OutcomeStopped:
			detail["stopped"] = inc(detail["stopped"])
		case OutcomeFailed:
			detail["failed"] = inc(detail["failed"])
		}
	}
	return detail
}

// restartAuditDetail carries the combined set of both phases (ADR 010 D6). The
// phase-specific counters (started / already_running / orphan_skipped /
// stopped) keep their distinct keys; the shared `failed` counter is the SUM of
// the start-phase and stop-phase failures (the two phases cannot overwrite
// each other's count).
func RestartAuditDetail(id string, res *PipelineRestartResult) map[string]string {
	detail := map[string]string{auditPipelineIDKey: id}
	for _, e := range res.StartResults {
		switch e.Status {
		case OutcomeStarted:
			detail["started"] = inc(detail["started"])
		case OutcomeAlreadyRunning:
			detail["already_running"] = inc(detail["already_running"])
		case OutcomeOrphanSkipped:
			detail["orphan_skipped"] = inc(detail["orphan_skipped"])
		case OutcomeFailed:
			detail["failed"] = inc(detail["failed"])
		}
	}
	for _, e := range res.StopResults {
		switch e.Status {
		case OutcomeStopped:
			detail["stopped"] = inc(detail["stopped"])
		case OutcomeFailed:
			detail["failed"] = inc(detail["failed"])
		}
	}
	return detail
}

// GroupFailureClass classifies an incomplete group lifecycle request into the
// flat error contract. Precedence matches the single-target lifecycle mapping:
// the server-side class outranks the retry-later shutdown class, which
// outranks a caller-visible conflict. It serves BOTH the HTTP response
// (status + code + error body) and the audit error token, so the classified
// value a caller sees and the value the audit records can never diverge.
func GroupFailureClass(phase string, err error) *apierrors.APIError {
	switch {
	case errors.Is(err, process.ErrPersistenceFailure),
		errors.Is(err, process.ErrTerminationUnconfirmed),
		errors.Is(err, process.ErrRollbackFailed):
		return apierrors.NewAPIError(apierrors.CodeInternalServer, incompleteGroupToken(phase))
	case errors.Is(err, process.ErrLaunchAbortedByShutdown),
		process.HasRejectionReason(err, process.RejShuttingDown):
		return apierrors.NewAPIError(apierrors.CodeServiceUnavailable, groupTokenShuttingDown)
	default:
		return apierrors.NewAPIError(apierrors.CodeConflict, incompleteGroupToken(phase))
	}
}

func incompleteGroupToken(phase string) string {
	switch phase {
	case PhaseStop:
		return "pipeline_stop_incomplete"
	case PhaseRestart:
		return "pipeline_restart_incomplete"
	default:
		return "pipeline_start_failed"
	}
}

func inc(v string) string {
	n, _ := strconv.Atoi(v)
	return strconv.Itoa(n + 1)
}

// delegatedPipelineAudit is the audit decision for the instruction path
// (ARB-16, ADR 029 D-5/D-9 + I-3 clarification 9 parity): for one delegated
// dispatch it returns the SAME event + bounded detail the Commands surface
// records for the identical outcome:
//   - a pipeline.* success → the lifecycle event with the bounded counters;
//   - an incomplete-group aggregate → the same event plus the classified
//     error token (never raw error text or instance identity);
//   - anything else (model.*, an unresolvable target, a non-aggregate
//     failure, an unknown token) → ok=false: the surface records nothing
//     either. instance.* is unreachable from an Instruction (the closed
//     registry dispatch vocabulary), so it needs no branch here.
//
// The nil-result guards are audit fail-open: the service contract never
// returns a nil result beside its aggregate, and the guard keeps the audit
// from ever being the cause of a failure inside the run goroutine.
func delegatedPipelineAudit(out DispatchOutcome) (event string, detail map[string]string, ok bool) {
	switch out.Command {
	case tokenPipelineStart:
		if out.PipelineStart == nil {
			return "", nil, false
		}
		if out.PipelineStartErr != nil {
			var agg *PipelineStartError
			if !errors.As(out.PipelineStartErr, &agg) {
				return "", nil, false
			}
			return audit.EventPipelineStart, withGroupFailureToken(StartAuditDetail(out.PipelineStart), agg.Phase, out.PipelineStartErr), true
		}
		return audit.EventPipelineStart, StartAuditDetail(out.PipelineStart), true
	case tokenPipelineStop:
		if out.PipelineStop == nil {
			return "", nil, false
		}
		if out.PipelineStopErr != nil {
			var agg *PipelineStopError
			if !errors.As(out.PipelineStopErr, &agg) {
				return "", nil, false
			}
			return audit.EventPipelineStop, withGroupFailureToken(StopAuditDetail(out.PipelineStop), agg.Phase, out.PipelineStopErr), true
		}
		return audit.EventPipelineStop, StopAuditDetail(out.PipelineStop), true
	case tokenPipelineRestart:
		if out.PipelineRestart == nil {
			return "", nil, false
		}
		if out.PipelineRestartErr != nil {
			var agg *PipelineStopError
			if !errors.As(out.PipelineRestartErr, &agg) {
				return "", nil, false
			}
			return audit.EventPipelineRestart, withGroupFailureToken(RestartAuditDetail(out.TargetID, out.PipelineRestart), agg.Phase, out.PipelineRestartErr), true
		}
		return audit.EventPipelineRestart, RestartAuditDetail(out.TargetID, out.PipelineRestart), true
	}
	return "", nil, false
}

// withGroupFailureToken adds the classified error token to the audit detail —
// the same bounded value the Commands surface records for an incomplete group
// (its auditPipeline), never raw error text.
func withGroupFailureToken(detail map[string]string, phase string, err error) map[string]string {
	detail["error"] = GroupFailureClass(phase, err).Message
	return detail
}
