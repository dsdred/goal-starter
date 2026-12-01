package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/dsdred/goal/internal/application"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
	"github.com/dsdred/goal/internal/webui/security"
)

// CommandResponse is the saved-command API response (ADR 028 D-9): the
// definition fields plus the target's live display name and missing flag. The
// target display is resolved from the current repository state at read time and
// is NEVER persisted on the entry (D-6/D-7): a target rename is reflected
// dynamically, a deleted target yields target_missing:true with an empty
// target_name, and the stable target_id is retained (no name-based rebinding).
type CommandResponse struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	TargetType    string `json:"target_type"`
	Action        string `json:"action"`
	TargetID      string `json:"target_id"`
	TargetName    string `json:"target_name"`
	TargetMissing bool   `json:"target_missing"`
	CreatedAt     string `json:"created_at"`
	UpdatedAt     string `json:"updated_at"`
}

// commandWriteRequest is the create / edit body (ADR 028 D-9): the four editable
// fields. A create requires an existing target (D-6); an edit re-validates target
// existence only when target_id/target_type actually change (a name-only edit
// never requires repairing a missing target, D-6/D-7).
type commandWriteRequest struct {
	Name       string `json:"name"`
	TargetType string `json:"target_type"`
	Action     string `json:"action"`
	TargetID   string `json:"target_id"`
}

// CommandsCRUDHandler is the thin HTTP adapter for the ADR 028 saved-command CRUD
// + execute surface (D-9). It reuses the transport-independent CommandService
// (no duplicate CRUD validation, no duplicate dispatch) and the shared
// DispatchOutcome→HTTP mapping. The command.* definition audit (D-11) is owned by
// the CommandService and recorded through its AuditSink (the real logger bridge,
// wired at startup): this adapter resolves the request's actor + source IP into
// the operation context (commandAuditContext) and the service emits exactly one
// success-only, identifier-only event. Because the attribution is operation-scoped
// on the context, the shared service holds no mutable per-request state and
// concurrent requests cannot leak or exchange it. There is no command.execute
// event: execution delegates to the shared core (D-11); the delegated lifecycle
// audit is the same as the direct ADR 024 surface.
type CommandsCRUDHandler struct {
	svc  *application.CommandService
	repo storage.Repository
	sess *security.SessionStore
	// direct is the ADR 024 thin adapter (the same *CommandsHandler that serves
	// POST /api/v1/commands/execute). The saved execute path reuses its
	// writeOutcome so the DispatchOutcome→HTTP mapping is byte-identical to a
	// direct command AND the delegated pipeline lifecycle audit is request-bound
	// (the same actor/IP a direct command records). model.* stays unaudited and
	// instance.* is unreachable (the service rejects it before dispatch).
	direct *CommandsHandler
}

func NewCommandsCRUDHandler(svc *application.CommandService, repo storage.Repository, direct *CommandsHandler) *CommandsCRUDHandler {
	return &CommandsCRUDHandler{svc: svc, repo: repo, direct: direct}
}

// WithSessionStore injects the session store used to resolve the authenticated
// actor for the operation-scoped audit context.
func (h *CommandsCRUDHandler) WithSessionStore(sess *security.SessionStore) *CommandsCRUDHandler {
	h.sess = sess
	return h
}

// commandAuditContext resolves the request's audit actor (the authenticated user,
// or "" under the auth-disabled convention) and TCP source IP into the operation
// context the CommandService forwards to its audit sink (D-11). No net/http
// reaches the service: only the resolved string values travel on the context.
func (h *CommandsCRUDHandler) commandAuditContext(r *http.Request) context.Context {
	return audit.WithActorIP(r.Context(), auditUser(h.sess, r), clientIP(r))
}

// commandAuditBridge is the real-audit implementation of the CommandService's
// transport-independent AuditSink (ADR 028 D-11): it reads the request's actor +
// source IP from the operation context and appends to the durable logger
// fail-open. It holds no per-request state (the logger is shared and
// mutex-protected; the attribution arrives per call on the context), so
// concurrent requests cannot leak or exchange it.
type commandAuditBridge struct {
	logger *audit.AuditLogger
}

func (b commandAuditBridge) Log(ctx context.Context, event string, detail map[string]string) {
	if b.logger == nil {
		return
	}
	actor, ip := audit.ActorIP(ctx)
	_ = b.logger.Log(audit.AuditEvent{Event: event, User: actor, SourceIP: ip, Detail: detail})
}

// toResponse resolves the target display (name / missing) from the live
// repository state for one command entry (D-7).
func (h *CommandsCRUDHandler) toResponse(e *storage.CommandEntry) CommandResponse {
	resp := CommandResponse{
		ID:         e.ID,
		Name:       e.Name,
		TargetType: e.TargetType,
		Action:     e.Action,
		TargetID:   e.TargetID,
		CreatedAt:  e.CreatedAt.Format("2006-01-02T15:04:05Z07:00"),
		UpdatedAt:  e.UpdatedAt.Format("2006-01-02T15:04:05Z07:00"),
	}
	switch e.TargetType {
	case "model":
		if m, err := h.repo.GetModel(e.TargetID); err == nil {
			resp.TargetName = m.Name
		} else {
			resp.TargetMissing = true
		}
	case "pipeline":
		if p, err := h.repo.GetPipeline(e.TargetID); err == nil {
			resp.TargetName = p.Name
		} else {
			resp.TargetMissing = true
		}
	default:
		// A target type outside the closed set cannot resolve (D-2); render it
		// as missing rather than fabricating a name.
		resp.TargetMissing = true
	}
	return resp
}

// List returns all saved commands as a bare JSON array (as GET /api/v1/models);
// an empty store is []. (GET /api/v1/commands, requireAuth, ADR 028 D-9.)
func (h *CommandsCRUDHandler) List(w http.ResponseWriter, r *http.Request) {
	entries, err := h.svc.ListCommands(r.Context())
	if err != nil {
		writeError(w, http.StatusInternalServerError, err.Error())
		return
	}
	resp := make([]CommandResponse, 0, len(entries))
	for _, e := range entries {
		resp = append(resp, h.toResponse(e))
	}
	writeJSON(w, http.StatusOK, resp)
}

// Get returns one saved command, or a bounded 404 not_found.
// (GET /api/v1/commands/{id}, requireAuth, ADR 028 D-9.)
func (h *CommandsCRUDHandler) Get(w http.ResponseWriter, r *http.Request) {
	e, err := h.svc.GetCommand(r.Context(), r.PathValue("id"))
	if err != nil {
		writeCommandServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, h.toResponse(e))
}

// Create persists a new saved command. A closed-set violation or a target_id that
// does not exist of the selected type is a bounded 400 bad_request (D-6); success
// is 201 CommandResponse + the command.create audit (identifier-only).
// (POST /api/v1/commands, requireAuthCSRF, ADR 028 D-9.)
func (h *CommandsCRUDHandler) Create(w http.ResponseWriter, r *http.Request) {
	var req commandWriteRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	entry := &storage.CommandEntry{Name: req.Name, TargetType: req.TargetType, Action: req.Action, TargetID: req.TargetID}
	if err := h.svc.CreateCommand(h.commandAuditContext(r), entry); err != nil {
		writeCommandServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, h.toResponse(entry))
}

// Update replaces the editable fields of one saved command (full replacement, as
// pipeline.update). A closed-set violation or a target_id/target_type change to a
// non-existent target is a bounded 400 bad_request (D-6); a name-only edit never
// requires repairing a missing target (D-6/D-7); a missing command is 404.
// Success is 200 CommandResponse + the command.update audit (changed-field names).
// (PUT /api/v1/commands/{id}, requireAuthCSRF, ADR 028 D-9.)
func (h *CommandsCRUDHandler) Update(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req commandWriteRequest
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		writeError(w, http.StatusBadRequest, "invalid request body")
		return
	}
	// The CommandService owns the D-6 validation (including re-checking target
	// existence only when target_id/target_type actually change) and the
	// command.update audit (changed-field names, success-only). The operation
	// context carries the request's actor + IP for that audit (D-11); a missing
	// command is the bounded 404 not_found.
	entry := &storage.CommandEntry{ID: id, Name: req.Name, TargetType: req.TargetType, Action: req.Action, TargetID: req.TargetID}
	if err := h.svc.UpdateCommand(h.commandAuditContext(r), entry); err != nil {
		writeCommandServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, h.toResponse(entry))
}

// Delete removes one saved command (allowed on a missing-target command, D-7), or
// a bounded 404 not_found. Success is 200 {"status":"deleted"} + the command.delete
// audit (identifier-only). (DELETE /api/v1/commands/{id}, requireAuthCSRF, ADR 028 D-9.)
func (h *CommandsCRUDHandler) Delete(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := h.svc.DeleteCommand(h.commandAuditContext(r), id); err != nil {
		writeCommandServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// ExecuteSaved executes a saved command (POST /api/v1/commands/{id}/execute,
// requireAuthCSRF, ADR 028 D-9/D-10): it delegates to ExecuteSavedCommand and the
// shared Dispatch core, then reuses the direct ADR 024 adapter's outcome→wire
// mapping (writeOutcome) so the response is byte-identical to the delegated
// control action and the delegated pipeline lifecycle audit is request-bound. A
// missing command is a bounded 404 not_found (the service's error); a missing
// target is the 404 not_found carried in the outcome. Accepted is not completed
// (D-10); no command.execute audit is emitted (D-11).
func (h *CommandsCRUDHandler) ExecuteSaved(w http.ResponseWriter, r *http.Request) {
	out, err := h.svc.ExecuteSavedCommand(r.Context(), r.PathValue("id"))
	if err != nil {
		writeCommandServiceError(w, err)
		return
	}
	h.direct.writeOutcome(w, r, out)
}

// writeCommandServiceError maps a bounded CommandService error to its status: a
// *APIError (the closed-set / target-existence 400 bad_request and the CRUD 404
// not_found) at its statusForAPICode status, any other error as 500.
func writeCommandServiceError(w http.ResponseWriter, err error) {
	var apiErr *apierrors.APIError
	if errors.As(err, &apiErr) {
		writeAPIError(w, statusForAPICode(apiErr.Code), apiErr)
		return
	}
	writeError(w, http.StatusInternalServerError, err.Error())
}
