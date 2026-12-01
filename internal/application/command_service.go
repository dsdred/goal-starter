package application

import (
	"context"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// AuditSink is the transport-independent audit seam CommandService uses to
// record the ADR 007 §2a entity-CRUD events (command.create/update/delete,
// ADR 028 D-11). It is success-only, identifier-only and fail-open: a failing
// sink must never invalidate a persisted operation. The concrete implementation
// bridges to the durable audit.AuditLogger (wired at application startup in
// I-4); tests inject a capturing sink. Keeping the sink behind this interface
// keeps the service free of net/http (ADR 028 D-5/D-8a).
//
// The sink receives the operation's context: the request's actor + source IP are
// carried on it (audit.WithActorIP, resolved by the HTTP adapter) and read back
// there (audit.ActorIP), so the service forwards operation-scoped attribution
// without holding any per-request state and without importing net/http.
type AuditSink interface {
	Log(ctx context.Context, event string, detail map[string]string)
}

// CommandService owns the saved-command CRUD, the D-6 closed-set + target
// validation, and the command.* definition audit (ADR 028 D-5/D-6/D-11). It is
// transport-independent: no net/http, no lifecycle, no dispatch (the shared
// dispatch core lands in I-3). A command references its target by ID only
// (never by name); deleting a target never cascade-deletes or rebinds its
// commands (D-7), and a command whose target no longer resolves stays valid and
// persisted (name-only edits and deletes never require repairing it).
type CommandService struct {
	repo  storage.Repository
	audit AuditSink

	// The two EXISTING application services the shared dispatch core delegates to
	// (ADR 028 D-5/D-8). They are the single ADR 017 boundary's callers — this
	// service holds no *process.Supervisor, mints no spawn claim and duplicates no
	// lifecycle/admission logic. nil disables Dispatch (the CRUD-only form).
	instanceSvc *InstanceService
	pipelineSvc *PipelineService
}

// NewCommandService creates the service (ADR 028 I-2/D-5). It takes the repository
// for the CRUD surface plus the two existing application services (InstanceService,
// PipelineService) the shared transport-independent dispatch core delegates to. A
// nil instanceSvc/pipelineSvc disables Dispatch (the I-2 CRUD-only form used by the
// CRUD tests) but leaves CRUD fully functional.
func NewCommandService(repo storage.Repository, instanceSvc *InstanceService, pipelineSvc *PipelineService) *CommandService {
	return &CommandService{repo: repo, instanceSvc: instanceSvc, pipelineSvc: pipelineSvc}
}

// WithAudit attaches the ADR 007 audit sink (fail-open). A nil sink (the
// default) disables auditing without affecting the CRUD result. Mirrors the
// ModelService.WithPipelineIntegrity optional-setter convention.
func (s *CommandService) WithAudit(sink AuditSink) *CommandService {
	s.audit = sink
	return s
}

// Closed Phase-1 vocabulary (ADR 028 D-2/D-6): exactly these target types and
// actions are permitted; any other value is a 400 bad_request.
var (
	commandTargetTypes = map[string]bool{"model": true, "pipeline": true}
	commandActions     = map[string]bool{"start": true, "stop": true, "restart": true}
)

// validateCommandFields enforces the D-6 closed set on name/target_type/action/
// target_id, naming the rejected field in a bounded 400 bad_request.
func validateCommandFields(e *storage.CommandEntry) error {
	if e.Name == "" {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, "name is required")
	}
	if !commandTargetTypes[e.TargetType] {
		return apierrors.NewAPIError(apierrors.CodeBadRequest,
			"target_type must be \"model\" or \"pipeline\"", "got: "+e.TargetType)
	}
	if !commandActions[e.Action] {
		return apierrors.NewAPIError(apierrors.CodeBadRequest,
			"action must be \"start\", \"stop\" or \"restart\"", "got: "+e.Action)
	}
	if e.TargetID == "" {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, "target_id is required")
	}
	return nil
}

// targetExists reports whether the referenced target of the selected type exists,
// reusing the same repository lookups ADR 024's targetExists uses.
func (s *CommandService) targetExists(targetType, targetID string) bool {
	switch targetType {
	case "model":
		_, err := s.repo.GetModel(targetID)
		return err == nil
	case "pipeline":
		_, err := s.repo.GetPipeline(targetID)
		return err == nil
	default:
		return false
	}
}

// ListCommands returns all saved commands (no target resolution here; that is
// the I-4 response layer's concern).
func (s *CommandService) ListCommands(ctx context.Context) ([]*storage.CommandEntry, error) {
	return s.repo.ListCommands()
}

// GetCommand returns one command by ID, or a bounded 404 not_found.
func (s *CommandService) GetCommand(ctx context.Context, id string) (*storage.CommandEntry, error) {
	e, err := s.repo.GetCommand(id)
	if err != nil {
		return nil, apierrors.NewAPIError(apierrors.CodeNotFound, "command not found: "+id)
	}
	return e, nil
}

// CreateCommand validates (D-6 closed set + target existence) before persisting.
// A create requires an existing target of the selected type; a missing target is
// a 400 bad_request. On success the command.* audit is emitted (D-11).
func (s *CommandService) CreateCommand(ctx context.Context, e *storage.CommandEntry) error {
	if err := validateCommandFields(e); err != nil {
		return err
	}
	if !s.targetExists(e.TargetType, e.TargetID) {
		return apierrors.NewAPIError(apierrors.CodeBadRequest,
			"target_id does not reference an existing "+e.TargetType)
	}
	if err := s.repo.CreateCommand(e); err != nil {
		return err
	}
	s.emitAudit(ctx, audit.EventCommandCreate, map[string]string{"id": e.ID})
	return nil
}

// UpdateCommand replaces the editable fields (name/target_type/action/target_id)
// of the command with ID e.ID. Validation (D-6): the closed set is always
// enforced; target existence is re-validated ONLY when target_id or target_type
// actually changes, so a name-only edit (or an action-only edit) never requires
// repairing an existing missing target (D-6/D-7). The stable identity (ID) and
// created_at are preserved. On success the command.update audit carries the
// names of the changed fields (D-11).
func (s *CommandService) UpdateCommand(ctx context.Context, e *storage.CommandEntry) error {
	if e.ID == "" {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, "command ID is required")
	}
	existing, err := s.repo.GetCommand(e.ID)
	if err != nil {
		return apierrors.NewAPIError(apierrors.CodeNotFound, "command not found: "+e.ID)
	}
	if err := validateCommandFields(e); err != nil {
		return err
	}
	if e.TargetID != existing.TargetID || e.TargetType != existing.TargetType {
		if !s.targetExists(e.TargetType, e.TargetID) {
			return apierrors.NewAPIError(apierrors.CodeBadRequest,
				"target_id does not reference an existing "+e.TargetType)
		}
	}
	// Preserve the stable identity and created_at; the repository stamps
	// updated_at (its CRUD convention).
	e.ID = existing.ID
	e.CreatedAt = existing.CreatedAt
	if err := s.repo.UpdateCommand(e); err != nil {
		return err
	}
	s.emitUpdateAudit(ctx, existing, e)
	return nil
}

// DeleteCommand removes a command by ID (allowed on a missing-target command,
// D-7) and emits the command.delete audit (D-11). It never touches the command's
// target.
func (s *CommandService) DeleteCommand(ctx context.Context, id string) error {
	if _, err := s.repo.GetCommand(id); err != nil {
		return apierrors.NewAPIError(apierrors.CodeNotFound, "command not found: "+id)
	}
	if err := s.repo.DeleteCommand(id); err != nil {
		return err
	}
	s.emitAudit(ctx, audit.EventCommandDelete, map[string]string{"id": id})
	return nil
}

// ─── Shared transport-independent dispatch core (ADR 028 D-5/D-8) ───

// The closed ADR 024 command tokens the core dispatches (ADR 024 D-3, extended by
// D-8/D-11/D-12). A saved command derives exactly the six model/pipeline tokens
// (D-2); the instance.* tokens are reachable only as direct commands (D-2).
const (
	tokenModelStart      = "model.start"
	tokenModelStop       = "model.stop"
	tokenModelRestart    = "model.restart"
	tokenInstanceStart   = "instance.start"
	tokenInstanceStop    = "instance.stop"
	tokenInstanceRestart = "instance.restart"
	tokenPipelineStart   = "pipeline.start"
	tokenPipelineStop    = "pipeline.stop"
	tokenPipelineRestart = "pipeline.restart"
)

// savedCommandTokens is the closed set a saved command may execute (ADR 028 D-2):
// exactly the six model/pipeline tokens. The per-component instance.* tokens are
// reachable ONLY as direct commands (the shared Dispatch core retains them, ADR
// 024) — never through a saved command, even if a malformed definition carrying
// target_type "instance" was written to the repository out of band (D-6: a saved
// command can only be created with one of the six combos, so this guards a
// hand-written / legacy definition).
var savedCommandTokens = map[string]bool{
	tokenModelStart:      true,
	tokenModelStop:       true,
	tokenModelRestart:    true,
	tokenPipelineStart:   true,
	tokenPipelineStop:    true,
	tokenPipelineRestart: true,
}

// DispatchRequest names one command and its target (ADR 028 D-8a). It is the
// transport-independent form of the ADR 024 /commands/execute body: it carries no
// request, response, CSRF, or HTTP concern.
type DispatchRequest struct {
	Command  string
	TargetID string
}

// DispatchOutcome is the transport-independent result of one dispatch (ADR 028
// D-8a). It carries a success payload or a bounded error and NOTHING that is an
// HTTP status or transport detail (no net/http, no status code, no wire body).
// Exactly one error field or one success payload is set per outcome. The HTTP
// adapter is the ONLY place that maps an outcome to a status + code + body, and it
// is where the existing request-bound lifecycle audit is emitted (that audit needs
// the http.Request, so it is deliberately NOT part of this core, ADR 028 D-11).
type DispatchOutcome struct {
	// Command echoes the resolved token so the adapter can route to its per-command
	// mapping; TargetID echoes the resolved target (the request-bound lifecycle
	// audit in the adapter records it).
	Command  string
	TargetID string

	// APIErr is a precomputed bounded error produced before or around delegation:
	// targetExists not_found (404), unknown_command (400), and the model.start /
	// model.stop in-flight precheck (409 launch_in_flight).
	APIErr *apierrors.APIError

	// Raw500 is a non-classified failure the adapter reports with the plain
	// writeError(500) body (the model.stop/restart ListInstances failure); it is
	// deliberately NOT routed through the lifecycle classifier.
	Raw500 error

	// LifecycleErr is a raw single-target process-layer error the adapter maps with
	// the shared lifecycle classifier (writeLifecycleError) — the same error the
	// per-object routes classify.
	LifecycleErr error

	// Success payloads (exactly one is set on a successful delegation):
	Instance *domain.LaunchInstance
	Status   string // "stopped" / "restarted" — the {"status": ...} body value

	// Pipeline group results + their (possibly partial-failure) error aggregate.
	PipelineStart      *PipelineStartResult
	PipelineStartErr   error
	PipelineStop       *PipelineStopResult
	PipelineStopErr    error
	PipelineRestart    *PipelineRestartResult
	PipelineRestartErr error
}

// Dispatch is the single transport-independent dispatch path (ADR 028 D-8a): it
// performs the ADR 024 targetExists check and delegates to the existing
// InstanceService / PipelineService, returning a domain outcome. It holds no
// repository lock across a lifecycle call (the delegated services take and release
// their own locks internally), performs no audit, and never calls the supervisor or
// mints a spawn claim — the lifecycle is reached only through the delegated services
// to the single ADR 017 boundary.
func (s *CommandService) Dispatch(ctx context.Context, req DispatchRequest) DispatchOutcome {
	out := DispatchOutcome{Command: req.Command, TargetID: req.TargetID}
	if !s.targetExistsForToken(ctx, req.Command, req.TargetID) {
		out.APIErr = s.notFoundForToken(req.Command)
		return out
	}
	switch req.Command {
	case tokenModelStart:
		s.dispatchModelStart(ctx, req.TargetID, &out)
	case tokenModelStop:
		s.dispatchModelStop(ctx, req.TargetID, &out)
	case tokenModelRestart:
		s.dispatchModelRestart(ctx, req.TargetID, &out)
	case tokenInstanceStart:
		s.dispatchInstanceStart(ctx, req.TargetID, &out)
	case tokenInstanceStop:
		s.dispatchInstanceStop(ctx, req.TargetID, &out)
	case tokenInstanceRestart:
		s.dispatchInstanceRestart(ctx, req.TargetID, &out)
	case tokenPipelineStart:
		out.PipelineStart, out.PipelineStartErr = s.pipelineSvc.Start(ctx, req.TargetID)
	case tokenPipelineStop:
		out.PipelineStop, out.PipelineStopErr = s.pipelineSvc.Stop(ctx, req.TargetID)
	case tokenPipelineRestart:
		out.PipelineRestart, out.PipelineRestartErr = s.pipelineSvc.Restart(ctx, req.TargetID)
	default:
		// ADR 024 D-6: a command outside the closed vocabulary is a bounded 400; the
		// adapter writes it (statusForAPICode(unknown_command)).
		out.APIErr = apierrors.NewAPIError(apierrors.CodeUnknownCommand, req.Command)
	}
	return out
}

// ExecuteSavedCommand is the application-level saved-command execution (ADR 028
// D-8c/D-10). It takes exactly one detached definition snapshot (GetCommand returns
// a value copy under the repository read lock and releases it on return), derives
// the dispatch token as target_type+"."+action (D-3, never stored), and delegates to
// the SAME shared core a direct command uses. It holds no repository lock while the
// dispatcher and its lifecycle services run, and it introduces no new execution lock
// or execution state. A concurrent edit/delete after the snapshot cannot cancel or
// mutate the resolved (token, targetID) attempt. It never rebinds a missing target
// by name (D-7): a missing command or a missing target is the accepted not_found
// outcome.
func (s *CommandService) ExecuteSavedCommand(ctx context.Context, commandID string) (DispatchOutcome, error) {
	cmd, err := s.repo.GetCommand(commandID)
	if err != nil {
		return DispatchOutcome{}, apierrors.NewAPIError(apierrors.CodeNotFound, "command not found: "+commandID)
	}
	// Detached snapshot: cmd is a value copy; the repository lock is released here.
	token := cmd.TargetType + "." + cmd.Action
	// D-2/D-6: a saved command is one of the six closed tokens only. An invalid
	// persisted definition (e.g. target_type "instance") is rejected here rather
	// than dispatched — the shared direct dispatcher still serves instance.* for
	// direct commands.
	if !savedCommandTokens[token] {
		return DispatchOutcome{Command: token, TargetID: cmd.TargetID,
			APIErr: apierrors.NewAPIError(apierrors.CodeUnknownCommand, token)}, nil
	}
	out := s.Dispatch(ctx, DispatchRequest{Command: token, TargetID: cmd.TargetID})
	// Preserve the exact ADR 024 not_found result: a command whose target no longer
	// resolves reports not_found for the target's kind (D-7), byte-identical to a
	// direct command naming a non-existent targetId.
	if out.APIErr != nil && out.APIErr.Code == apierrors.CodeNotFound {
		out.APIErr = apierrors.NewAPIError(apierrors.CodeNotFound, "target not found")
	}
	return out, nil
}

// targetExistsForToken reports whether the command's target is resolvable (ADR 024
// D-6), reusing the same lookups the per-object routes rely on. It mirrors the
// original handler's targetExists exactly, including its default: a command OUTSIDE
// the closed vocabulary returns true here, so Dispatch proceeds to the switch and
// reports it as unknown_command (400) rather than not_found (404) — the ADR 024 D-6
// contract. A saved command's token is always one of the six closed tokens (D-6), so
// this default is reachable only through a direct command naming an unknown token.
func (s *CommandService) targetExistsForToken(ctx context.Context, command, id string) bool {
	switch command {
	case tokenModelStart, tokenModelStop, tokenModelRestart:
		_, err := s.repo.GetModel(id)
		return err == nil
	case tokenInstanceStart, tokenInstanceStop, tokenInstanceRestart:
		_, err := s.instanceSvc.GetInstanceStatus(ctx, domain.InstanceID(id))
		return err == nil
	case tokenPipelineStart, tokenPipelineStop, tokenPipelineRestart:
		_, err := s.repo.GetPipeline(id)
		return err == nil
	}
	return true
}

func (s *CommandService) notFoundForToken(command string) *apierrors.APIError {
	switch command {
	case tokenModelStart, tokenModelStop, tokenModelRestart:
		return apierrors.NewAPIError(apierrors.CodeNotFound, "model not found")
	case tokenInstanceStart, tokenInstanceStop, tokenInstanceRestart:
		return apierrors.NewAPIError(apierrors.CodeNotFound, "instance not found")
	case tokenPipelineStart, tokenPipelineStop, tokenPipelineRestart:
		return apierrors.NewAPIError(apierrors.CodeNotFound, "pipeline not found")
	}
	return apierrors.NewAPIError(apierrors.CodeNotFound, "target not found")
}

// dispatchModelStart is the model.start delegation (ADR 024 D-1/D-5/D-6). The
// in-flight precheck and StartModel call move here; the adapter owns the response
// (instance entry, environment nulled) and the (absent) audit.
func (s *CommandService) dispatchModelStart(ctx context.Context, modelID string, out *DispatchOutcome) {
	if instances, err := s.instanceSvc.ListInstances(ctx); err == nil {
		for _, inst := range instances {
			if inst.ModelID == modelID && inst.IsInFlight() {
				out.APIErr = apierrors.NewAPIError(apierrors.CodeConflict, "launch_in_flight")
				return
			}
		}
	}
	inst, err := s.instanceSvc.StartModel(ctx, modelID)
	if err != nil {
		out.LifecycleErr = err
		return
	}
	out.Instance = inst
}

// dispatchModelStop is the model.stop delegation (ADR 024 D-5/D-8). A pending launch
// is launch_in_flight; otherwise every live instance of the model is stopped
// (InstanceService.StopInstance → the single ADR 017 boundary).
func (s *CommandService) dispatchModelStop(ctx context.Context, modelID string, out *DispatchOutcome) {
	instances, err := s.instanceSvc.ListInstances(ctx)
	if err != nil {
		out.Raw500 = err
		return
	}
	for _, inst := range instances {
		if inst.ModelID == modelID && inst.State == domain.InstanceStatePending {
			out.APIErr = apierrors.NewAPIError(apierrors.CodeConflict, "launch_in_flight")
			return
		}
	}
	for _, inst := range instances {
		if inst.ModelID == modelID && inst.IsLive() {
			if err := s.instanceSvc.StopInstance(ctx, inst.ID); err != nil {
				out.LifecycleErr = err
				return
			}
		}
	}
	out.Status = "stopped"
}

// dispatchModelRestart is the model.restart delegation (ADR 024 D-5/D-8): the whole
// in-flight target set is selected and preflighted first (ADR 017 D1 pre-flight
// atomicity), then each target is restarted.
func (s *CommandService) dispatchModelRestart(ctx context.Context, modelID string, out *DispatchOutcome) {
	instances, err := s.instanceSvc.ListInstances(ctx)
	if err != nil {
		out.Raw500 = err
		return
	}
	var targets []domain.InstanceID
	for _, inst := range instances {
		if inst.ModelID == modelID && inst.IsInFlight() {
			targets = append(targets, inst.ID)
		}
	}
	if err := s.instanceSvc.PreflightRestart(ctx, targets); err != nil {
		out.LifecycleErr = err
		return
	}
	for _, instID := range targets {
		if _, err := s.instanceSvc.RestartInstance(ctx, instID); err != nil {
			out.LifecycleErr = err
			return
		}
	}
	out.Status = "restarted"
}

// dispatchInstanceStart is the instance.start delegation (ADR 024 D-12): one terminal
// instance started on its SAME InstanceID through InstanceService.StartInstance → the
// ADR 017 start gate (never AdmitAndStart, no second record).
func (s *CommandService) dispatchInstanceStart(ctx context.Context, id string, out *DispatchOutcome) {
	inst, err := s.instanceSvc.StartInstance(ctx, domain.InstanceID(id))
	if err != nil {
		out.LifecycleErr = err
		return
	}
	out.Instance = inst
}

// dispatchInstanceStop is the instance.stop delegation (ADR 024 D-11): one instance
// stopped through the single ADR 017 boundary.
func (s *CommandService) dispatchInstanceStop(ctx context.Context, id string, out *DispatchOutcome) {
	if err := s.instanceSvc.StopInstance(ctx, domain.InstanceID(id)); err != nil {
		out.LifecycleErr = err
		return
	}
	out.Status = "stopped"
}

// dispatchInstanceRestart is the instance.restart delegation (ADR 024 D-11): one
// instance restarted through InstanceService.RestartInstance → the single ADR 017
// boundary (same InstanceID, preserved attribution, new PID).
func (s *CommandService) dispatchInstanceRestart(ctx context.Context, id string, out *DispatchOutcome) {
	inst, err := s.instanceSvc.RestartInstance(ctx, domain.InstanceID(id))
	if err != nil {
		out.LifecycleErr = err
		return
	}
	out.Instance = inst
}

// emitAudit records a success-only, identifier-only, fail-open audit event (D-11).
// The operation's context is forwarded so the sink resolves the request's actor +
// IP (operation-scoped; the service holds no per-request state). A nil sink or a
// failing sink never affects the CRUD result.
func (s *CommandService) emitAudit(ctx context.Context, event string, detail map[string]string) {
	if s.audit != nil {
		s.audit.Log(ctx, event, detail)
	}
}

// emitUpdateAudit records command.update with the names of the changed editable
// fields (never their values), matching the model.update handler convention. A
// no-op update (nothing changed beyond the id) is not audited — the same guard
// model.update applies — so the detail always names at least one real change.
func (s *CommandService) emitUpdateAudit(ctx context.Context, existing, updated *storage.CommandEntry) {
	changed := map[string]string{"id": updated.ID}
	if updated.Name != existing.Name {
		changed["name"] = "changed"
	}
	if updated.TargetType != existing.TargetType {
		changed["target_type"] = "changed"
	}
	if updated.Action != existing.Action {
		changed["action"] = "changed"
	}
	if updated.TargetID != existing.TargetID {
		changed["target_id"] = "changed"
	}
	if len(changed) == 1 {
		return
	}
	s.emitAudit(ctx, audit.EventCommandUpdate, changed)
}
