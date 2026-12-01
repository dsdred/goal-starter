package application

import (
	"context"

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
type AuditSink interface {
	Log(event string, detail map[string]string)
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
}

// NewCommandService creates the CRUD-only form of the service (ADR 028 I-2).
// The dispatch services (instanceSvc/pipelineSvc) are wired in I-3.
func NewCommandService(repo storage.Repository) *CommandService {
	return &CommandService{repo: repo}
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
	s.emitAudit(audit.EventCommandCreate, map[string]string{"id": e.ID})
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
	s.emitUpdateAudit(existing, e)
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
	s.emitAudit(audit.EventCommandDelete, map[string]string{"id": id})
	return nil
}

// emitAudit records a success-only, identifier-only, fail-open audit event (D-11).
// A nil sink or a failing sink never affects the CRUD result.
func (s *CommandService) emitAudit(event string, detail map[string]string) {
	if s.audit != nil {
		s.audit.Log(event, detail)
	}
}

// emitUpdateAudit records command.update with the names of the changed editable
// fields (never their values), matching the model.update handler convention.
func (s *CommandService) emitUpdateAudit(existing, updated *storage.CommandEntry) {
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
	s.emitAudit(audit.EventCommandUpdate, changed)
}
