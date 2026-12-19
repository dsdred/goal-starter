package handlers

import (
	"encoding/json"
	"errors"
	"net/http"

	"github.com/dsdred/goal/internal/application"
	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/webui/audit"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
	"github.com/dsdred/goal/internal/webui/security"
)

// CommandsHandler is the ADR 024 Stage 1 control-command dispatch point, now a THIN
// HTTP adapter over the shared transport-independent dispatch core
// (application.CommandService.Dispatch, ADR 028 D-8). It decodes the request, calls
// the core, and maps the DispatchOutcome to the exact ADR 024 wire contract
// (status + code + body) and the existing request-bound lifecycle audit. It holds no
// *process.Supervisor and no lifecycle logic of its own — the entire lifecycle
// (start, stop, restart; model-, instance- and pipeline-owned) is reached only by the
// core delegating to InstanceService and PipelineService, which in turn reach the
// single ADR 017 arbitration boundary (Supervisor.AdmitAndStart / Stop / Restart /
// StartInstance). There is no second supervisor, no second arbitration path and no
// lifecycle duplication; instance.start (ADR 024 D-12) is the one command without a
// per-object route twin: it delegates to InstanceService.StartInstance →
// Supervisor.StartInstance (the ADR 017 start gate) and never to AdmitAndStart, and
// it creates no second instance record.
type CommandsHandler struct {
	svc   *application.CommandService
	audit *audit.AuditLogger
	sess  *security.SessionStore
}

func NewCommandsHandler(svc *application.CommandService) *CommandsHandler {
	return &CommandsHandler{svc: svc}
}

// WithAudit injects the durable audit logger (ADR 007). Pipeline commands emit the
// same control-action audit events as their per-object routes (ADR 024 D-7 parity);
// a nil logger disables that emission (e.g. the direct-invocation test path).
func (h *CommandsHandler) WithAudit(logger *audit.AuditLogger) *CommandsHandler {
	h.audit = logger
	return h
}

// WithSessionStore injects the session store used to resolve the authenticated user
// for pipeline-command audit records.
func (h *CommandsHandler) WithSessionStore(sess *security.SessionStore) *CommandsHandler {
	h.sess = sess
	return h
}

// commandRequest is the Stage 1 command body (ADR 024 D-4): a command name and the
// target identifier. For model.* commands, targetId is the model ID; for instance.*
// commands it is the instance ID; for pipeline.* commands it is the pipeline ID — the
// same identifier the corresponding per-object route carries in its path (ADR 024 D-9,
// extended by D-11 for the instance.* per-component commands).
type commandRequest struct {
	Command  string `json:"command"`
	TargetID string `json:"targetId"`
}

// The closed Stage 1 command vocabulary (ADR 024 D-3, extended by D-8, D-11
// and D-12), exact-match, case-sensitive. These are the adapter-side routing tokens
// (identical in value to the application core's dispatch tokens); the core owns the
// dispatch decision, the adapter owns the outcome→wire mapping.
const (
	cmdModelStart      = "model.start"
	cmdModelStop       = "model.stop"
	cmdModelRestart    = "model.restart"
	cmdInstanceStart   = "instance.start"
	cmdInstanceStop    = "instance.stop"
	cmdInstanceRestart = "instance.restart"
	cmdPipelineStart   = "pipeline.start"
	cmdPipelineStop    = "pipeline.stop"
	cmdPipelineRestart = "pipeline.restart"
)

// Execute dispatches one command (POST /api/v1/commands/execute, ADR 024 D-2). It
// runs behind the same requireAuthCSRF boundary as every other mutating route. The
// decode + empty-field validation are transport concerns; the targetExists check and
// the delegation are the shared transport-independent core (ADR 028 D-8a), and the
// outcome→wire mapping here is behavior-preserving (ADR 024 C-5/C-7).
func (h *CommandsHandler) Execute(w http.ResponseWriter, r *http.Request) {
	var req commandRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	if req.Command == "" || req.TargetID == "" {
		writeAPIError(w, http.StatusBadRequest, apierrors.NewAPIError(apierrors.CodeBadRequest, "command and targetId are required"))
		return
	}
	out := h.svc.Dispatch(r.Context(), application.DispatchRequest{Command: req.Command, TargetID: req.TargetID})
	h.writeOutcome(w, r, out)
}

// writeOutcome maps a DispatchOutcome to the exact ADR 024 response (status + code +
// body) and emits the existing request-bound lifecycle audit. The routing is on the
// command token (for a command outside the vocabulary, out.Command is that unknown
// string and the default branch writes the bounded 400 unknown_command).
func (h *CommandsHandler) writeOutcome(w http.ResponseWriter, r *http.Request, out application.DispatchOutcome) {
	switch out.Command {
	case cmdModelStart:
		h.writeModelStart(w, out)
	case cmdModelStop:
		h.writeModelStop(w, out)
	case cmdModelRestart:
		h.writeModelRestart(w, out)
	case cmdInstanceStart:
		h.writeInstanceStart(w, r, out)
	case cmdInstanceStop:
		h.writeInstanceStop(w, r, out)
	case cmdInstanceRestart:
		h.writeInstanceRestart(w, r, out)
	case cmdPipelineStart:
		h.writePipelineStart(w, r, out)
	case cmdPipelineStop:
		h.writePipelineStop(w, r, out)
	case cmdPipelineRestart:
		h.writePipelineRestart(w, r, out)
	default:
		// ADR 024 D-6: a command outside the closed Stage 1 vocabulary is a bounded
		// 400; the message names the rejected value, never a stack trace.
		h.writeBoundedErr(w, out)
	}
}

// writeBoundedErr writes the core's precomputed bounded API error (not_found /
// unknown_command) at its statusForAPICode status.
func (h *CommandsHandler) writeBoundedErr(w http.ResponseWriter, out application.DispatchOutcome) {
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
	}
}

// writeModelStart is the model.start wire mapping (ADR 024 D-1/D-5/D-6). An in-flight
// precheck (409 launch_in_flight) or an unresolvable target (404 not_found) is the
// core's bounded APIErr; a lifecycle failure is classified as the per-object route
// classifies it; success is the instance entry with the environment nulled.
func (h *CommandsHandler) writeModelStart(w http.ResponseWriter, out application.DispatchOutcome) {
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	if out.LifecycleErr != nil {
		writeLifecycleError(w, out.LifecycleErr)
		return
	}
	inst := out.Instance
	inst.Environment = nil
	writeJSON(w, http.StatusOK, domain.ToStorageEntry(inst))
}

// writeModelStop is the model.stop wire mapping (ADR 024 D-5/D-8): a non-classified
// ListInstances failure is the plain 500, an in-flight launch is 409, a lifecycle
// failure is classified, and success is {"status":"stopped"}.
func (h *CommandsHandler) writeModelStop(w http.ResponseWriter, out application.DispatchOutcome) {
	if out.Raw500 != nil {
		writeError(w, http.StatusInternalServerError, out.Raw500.Error())
		return
	}
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	if out.LifecycleErr != nil {
		writeLifecycleError(w, out.LifecycleErr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": out.Status})
}

// writeModelRestart is the model.restart wire mapping (ADR 024 D-5/D-8): the same
// error taxonomy as model.stop, success {"status":"restarted"}.
func (h *CommandsHandler) writeModelRestart(w http.ResponseWriter, out application.DispatchOutcome) {
	if out.Raw500 != nil {
		writeError(w, http.StatusInternalServerError, out.Raw500.Error())
		return
	}
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	if out.LifecycleErr != nil {
		writeLifecycleError(w, out.LifecycleErr)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": out.Status})
}

// writeInstanceStart is the instance.start wire mapping (ADR 024 D-12) + the ADR 007
// instance.start control-action event (identifier-only; on a lifecycle failure the
// bounded error token is recorded). An unresolvable instance is a bounded 404 with no
// audit (the core's targetExists result, ADR 024 D-6).
func (h *CommandsHandler) writeInstanceStart(w http.ResponseWriter, r *http.Request, out application.DispatchOutcome) {
	id := out.TargetID
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	if out.LifecycleErr != nil {
		logAudit(h.audit, h.sess, r, audit.EventInstanceStart, map[string]string{
			"instance_id": id,
			"error":       lifecycleAuditToken(out.LifecycleErr),
		})
		writeLifecycleError(w, out.LifecycleErr)
		return
	}
	logAudit(h.audit, h.sess, r, audit.EventInstanceStart, map[string]string{"instance_id": id})
	inst := out.Instance
	inst.Environment = nil
	writeJSON(w, http.StatusOK, domain.ToStorageEntry(inst))
}

// writeInstanceStop is the instance.stop wire mapping (ADR 024 D-11) + the ADR 007
// instance.stop event. An unresolvable instance is a bounded 404 with no audit.
func (h *CommandsHandler) writeInstanceStop(w http.ResponseWriter, r *http.Request, out application.DispatchOutcome) {
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	if out.LifecycleErr != nil {
		writeLifecycleError(w, out.LifecycleErr)
		return
	}
	logAudit(h.audit, h.sess, r, audit.EventInstanceStop, map[string]string{"instance_id": out.TargetID})
	writeJSON(w, http.StatusOK, map[string]string{"status": out.Status})
}

// writeInstanceRestart is the instance.restart wire mapping (ADR 024 D-11) + the ADR
// 007 instance.restart event. An unresolvable instance is a bounded 404 with no audit.
func (h *CommandsHandler) writeInstanceRestart(w http.ResponseWriter, r *http.Request, out application.DispatchOutcome) {
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	if out.LifecycleErr != nil {
		writeLifecycleError(w, out.LifecycleErr)
		return
	}
	logAudit(h.audit, h.sess, r, audit.EventInstanceRestart, map[string]string{"instance_id": out.TargetID})
	inst := out.Instance
	inst.Environment = nil
	writeJSON(w, http.StatusOK, domain.ToStorageEntry(inst))
}

// writePipelineStart is the pipeline.start wire mapping (ADR 024 D-5/D-8): an
// incomplete group (PipelineStartError) is classified by application.GroupFailureClass and
// rendered as the aggregate body + failure rows with the ADR 007 pipeline.start event;
// a success is the aggregate body. An unresolvable pipeline is a bounded 404.
func (h *CommandsHandler) writePipelineStart(w http.ResponseWriter, r *http.Request, out application.DispatchOutcome) {
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	res, err := out.PipelineStart, out.PipelineStartErr
	if err != nil {
		var agg *application.PipelineStartError
		if errors.As(err, &agg) {
			apiErr := application.GroupFailureClass(agg.Phase, err)
			h.auditPipeline(r, audit.EventPipelineStart, application.StartAuditDetail(res), apiErr)
			writeJSON(w, statusForAPICode(apiErr.Code), pipelineStartBody{
				PipelineStartResult: *res,
				Code:                string(apiErr.Code),
				Error:               apiErr.Message,
			})
			return
		}
		writeServiceError(w, err)
		return
	}
	logAudit(h.audit, h.sess, r, audit.EventPipelineStart, application.StartAuditDetail(res))
	writeJSON(w, http.StatusOK, res)
}

// writePipelineStop is the pipeline.stop wire mapping (ADR 024 D-5/D-8): the same
// taxonomy as pipeline.start over the stop aggregate, with the ADR 007 pipeline.stop
// event. An unresolvable pipeline is a bounded 404.
func (h *CommandsHandler) writePipelineStop(w http.ResponseWriter, r *http.Request, out application.DispatchOutcome) {
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	res, err := out.PipelineStop, out.PipelineStopErr
	if err != nil {
		var agg *application.PipelineStopError
		if errors.As(err, &agg) {
			apiErr := application.GroupFailureClass(agg.Phase, err)
			h.auditPipeline(r, audit.EventPipelineStop, application.StopAuditDetail(res), apiErr)
			writeJSON(w, statusForAPICode(apiErr.Code), pipelineStopBody{
				PipelineStopResult: *res,
				Results:            stopFailureRows(res.Results, agg.Failures),
				Code:               string(apiErr.Code),
				Error:              apiErr.Message,
			})
			return
		}
		writeServiceError(w, err)
		return
	}
	logAudit(h.audit, h.sess, r, audit.EventPipelineStop, application.StopAuditDetail(res))
	writeJSON(w, http.StatusOK, res)
}

// writePipelineRestart is the pipeline.restart wire mapping (ADR 024 D-5/D-8): the
// same taxonomy over the restart aggregate (stop_results + start_results), with the
// ADR 007 pipeline.restart event. An unresolvable pipeline is a bounded 404.
func (h *CommandsHandler) writePipelineRestart(w http.ResponseWriter, r *http.Request, out application.DispatchOutcome) {
	if out.APIErr != nil {
		writeAPIError(w, statusForAPICode(out.APIErr.Code), out.APIErr)
		return
	}
	res, err := out.PipelineRestart, out.PipelineRestartErr
	if err != nil {
		var agg *application.PipelineStopError
		if errors.As(err, &agg) {
			apiErr := application.GroupFailureClass(agg.Phase, err)
			h.auditPipeline(r, audit.EventPipelineRestart, application.RestartAuditDetail(out.TargetID, res), apiErr)
			writeJSON(w, statusForAPICode(apiErr.Code), pipelineRestartBody{
				PipelineRestartResult: *res,
				StopResults:           stopFailureRows(res.StopResults, agg.Failures),
				Code:                  string(apiErr.Code),
				Error:                 apiErr.Message,
			})
			return
		}
		writeServiceError(w, err)
		return
	}
	logAudit(h.audit, h.sess, r, audit.EventPipelineRestart, application.RestartAuditDetail(out.TargetID, res))
	writeJSON(w, http.StatusOK, res)
}

// auditPipeline records an incomplete group lifecycle request on the command surface
// (the command-surface twin of logPipelineFailure): the same bounded counters as the
// success event plus the error class, never raw error text or instance identity. It is
// the one command-surface audit path; model commands stay unaudited to match their
// unaudited per-object routes (ADR 024 D-7).
func (h *CommandsHandler) auditPipeline(r *http.Request, event string, detail map[string]string, apiErr *apierrors.APIError) {
	detail["error"] = apiErr.Message
	logAudit(h.audit, h.sess, r, event, detail)
}
