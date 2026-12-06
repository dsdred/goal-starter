package handlers

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/dsdred/goal/internal/application"
	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/instructions"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
	"github.com/dsdred/goal/internal/webui/security"
)

// InstructionsHandler is the REST adapter of the ADR 029 backend: a thin
// layer over InstructionService (Definition CRUD), the single per-application
// Engine (runs) and the Block Registry (type metadata). It holds no business
// logic, no execution state and no registry schema copies — every contract is
// the service's/engine's/registry's own (owner task §3/§5).
type InstructionsHandler struct {
	svc    *application.InstructionService
	engine *instructions.Engine
	blocks *instructions.Registry
	sess   *security.SessionStore
}

func NewInstructionsHandler(svc *application.InstructionService, engine *instructions.Engine, blocks *instructions.Registry) *InstructionsHandler {
	return &InstructionsHandler{svc: svc, engine: engine, blocks: blocks}
}

func (h *InstructionsHandler) WithSessionStore(sess *security.SessionStore) *InstructionsHandler {
	h.sess = sess
	return h
}

// auditContext carries the resolved actor + IP for the engine's identifier-
// only run audit (the same bridge convention as the commands surface).
func (h *InstructionsHandler) auditContext(r *http.Request) context.Context {
	return audit.WithActorIP(r.Context(), auditUser(h.sess, r), clientIP(r))
}

// runSubject builds the execution subject. GoAl's current authorization has
// exactly one authenticated-subject class — the session (owner task §8: no
// granular authorization exists, none is invented here) — so a run subject
// carries the two ratified permission classes and the session user as its id.
func (h *InstructionsHandler) runSubject(r *http.Request) *instructions.Subject {
	return instructions.NewSubject(auditUser(h.sess, r),
		instructions.PermInstructionsRun, instructions.PermCommandsExecute)
}

// Transport body bounds. The RATIFIED size contract is enforced by the
// service/engine (256 KiB Definition, per-argument bounds); these guards only
// keep request memory bounded before any parsing (the portable-import
// MaxBytesReader convention). 512 KiB covers the Definition bound plus
// envelope; 1 MiB covers the worst-case run args (32 inputs x 16 KiB) plus
// envelope.
const (
	instructionMaxBodyBytes    = 512 * 1024
	instructionMaxRunBodyBytes = 1024 * 1024
)

// decodeInstructionJSON decodes one bounded JSON request body.
func decodeInstructionJSON(w http.ResponseWriter, r *http.Request, limit int64, dst any) bool {
	r.Body = http.MaxBytesReader(w, r.Body, limit)
	if err := json.NewDecoder(r.Body).Decode(dst); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "request body exceeds the accepted limit")
			return false
		}
		writeError(w, http.StatusBadRequest, "invalid request body")
		return false
	}
	return true
}

// Service/engine failures map through the package's existing writeServiceError
// (the bounded *apierrors.APIError → status/token convention).

// ── Definition DTO ────────────────────────────────────────────────────────

// InstructionResponse is the administrative Definition representation. The
// compact agent-facing form is instructionDiscoveryResponse — the full graph
// is never transmitted by ordinary discovery (ADR 029 clarification D).
type InstructionResponse struct {
	ID            string                          `json:"id"`
	Name          string                          `json:"name"`
	Title         string                          `json:"title"`
	Description   string                          `json:"description,omitempty"`
	FormatVersion int                             `json:"format_version"`
	Revision      int                             `json:"revision"`
	Inputs        []domain.InstructionInput       `json:"inputs"`
	Outputs       []domain.InstructionOutputField `json:"output"`
	Blocks        []domain.InstructionBlock       `json:"blocks"`
	Edges         []domain.InstructionEdge        `json:"edges"`
	Execution     domain.InstructionExecution     `json:"execution"`
	AgentVisible  bool                            `json:"agent_visible"`
	Layout        *domain.InstructionLayout       `json:"layout,omitempty"`
	CreatedAt     time.Time                       `json:"created_at"`
	UpdatedAt     time.Time                       `json:"updated_at"`
}

func instructionResponse(e *storage.InstructionEntry) InstructionResponse {
	resp := InstructionResponse{
		ID:            e.ID,
		Name:          e.Name,
		Title:         e.Title,
		Description:   e.Description,
		FormatVersion: e.FormatVersion,
		Revision:      e.Revision,
		Inputs:        e.Inputs,
		Outputs:       e.Outputs,
		Blocks:        e.Blocks,
		Edges:         e.Edges,
		Execution:     e.Execution,
		AgentVisible:  e.AgentVisible,
		Layout:        e.Layout,
		CreatedAt:     e.CreatedAt,
		UpdatedAt:     e.UpdatedAt,
	}
	// Stable list shapes: collections are always arrays, never null.
	if resp.Inputs == nil {
		resp.Inputs = []domain.InstructionInput{}
	}
	if resp.Outputs == nil {
		resp.Outputs = []domain.InstructionOutputField{}
	}
	if resp.Blocks == nil {
		resp.Blocks = []domain.InstructionBlock{}
	}
	if resp.Edges == nil {
		resp.Edges = []domain.InstructionEdge{}
	}
	return resp
}

// instructionWriteRequest is the Create/Update payload. Layout is NEVER part
// of it: layout travels only through PUT /instructions/{id}/layout (the
// service-side unambiguous separation, ADR 029 D-3/D-4).
type instructionWriteRequest struct {
	Name         string                          `json:"name"`
	Title        string                          `json:"title"`
	Description  string                          `json:"description"`
	Inputs       []domain.InstructionInput       `json:"inputs"`
	Outputs      []domain.InstructionOutputField `json:"output"`
	Blocks       []domain.InstructionBlock       `json:"blocks"`
	Edges        []domain.InstructionEdge        `json:"edges"`
	Execution    domain.InstructionExecution     `json:"execution"`
	AgentVisible bool                            `json:"agent_visible"`
}

func (req instructionWriteRequest) entry() *storage.InstructionEntry {
	return &storage.InstructionEntry{
		Name:         req.Name,
		Title:        req.Title,
		Description:  req.Description,
		Inputs:       req.Inputs,
		Outputs:      req.Outputs,
		Blocks:       req.Blocks,
		Edges:        req.Edges,
		Execution:    req.Execution,
		AgentVisible: req.AgentVisible,
	}
}

type layoutWriteRequest struct {
	// Layout null/absent CLEARS the layout (the service-side convention).
	Layout *domain.InstructionLayout `json:"layout"`
}

// ── Definition CRUD ───────────────────────────────────────────────────────

// List serves GET /api/v1/instructions.
func (h *InstructionsHandler) List(w http.ResponseWriter, r *http.Request) {
	entries, err := h.svc.ListInstructions(h.auditContext(r))
	if err != nil {
		writeServiceError(w, err)
		return
	}
	out := make([]InstructionResponse, 0, len(entries))
	for _, e := range entries {
		out = append(out, instructionResponse(e))
	}
	writeJSON(w, http.StatusOK, out)
}

// Get serves GET /api/v1/instructions/{id} — the administrative Definition
// fetch (distinct from the compact discovery endpoints).
func (h *InstructionsHandler) Get(w http.ResponseWriter, r *http.Request) {
	e, err := h.svc.GetInstruction(h.auditContext(r), r.PathValue("id"))
	if err != nil {
		writeServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, instructionResponse(e))
}

// Create serves POST /api/v1/instructions.
func (h *InstructionsHandler) Create(w http.ResponseWriter, r *http.Request) {
	var req instructionWriteRequest
	if !decodeInstructionJSON(w, r, instructionMaxBodyBytes, &req) {
		return
	}
	entry := req.entry()
	if err := h.svc.CreateInstruction(h.auditContext(r), entry); err != nil {
		writeServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusCreated, instructionResponse(entry))
}

// Update serves PUT /api/v1/instructions/{id}. The response is re-read from
// the repository: the stored entity (identity, created_at, preserved layout,
// computed revision) is the truth, never the request echo.
func (h *InstructionsHandler) Update(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req instructionWriteRequest
	if !decodeInstructionJSON(w, r, instructionMaxBodyBytes, &req) {
		return
	}
	entry := req.entry()
	entry.ID = id
	if err := h.svc.UpdateInstruction(h.auditContext(r), entry); err != nil {
		writeServiceError(w, err)
		return
	}
	stored, err := h.svc.GetInstruction(h.auditContext(r), id)
	if err != nil {
		writeServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, instructionResponse(stored))
}

// Delete serves DELETE /api/v1/instructions/{id}.
func (h *InstructionsHandler) Delete(w http.ResponseWriter, r *http.Request) {
	if err := h.svc.DeleteInstruction(h.auditContext(r), r.PathValue("id")); err != nil {
		writeServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"status": "deleted"})
}

// UpdateLayout serves PUT /api/v1/instructions/{id}/layout. The body is
// {"layout": {...}} or {"layout": null} (clear); the revision is NEVER bumped
// by a layout-only change (ADR 029 D-3/D-4).
func (h *InstructionsHandler) UpdateLayout(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var req layoutWriteRequest
	if !decodeInstructionJSON(w, r, instructionMaxBodyBytes, &req) {
		return
	}
	ctx := h.auditContext(r)
	if err := h.svc.UpdateInstructionLayout(ctx, id, req.Layout); err != nil {
		writeServiceError(w, err)
		return
	}
	stored, err := h.svc.GetInstruction(ctx, id)
	if err != nil {
		writeServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, instructionResponse(stored))
}

// ── Compact agent discovery (ADR 029 clarification D) ─────────────────────

// instructionDiscovery is the compact capability description: a stable ID,
// the machine name, display title, purpose, the input/output contracts and
// the agent-visibility flag. The full graph (blocks, edges, execution
// settings, layout) is NEVER part of it.
type instructionDiscovery struct {
	ID           string               `json:"id"`
	Name         string               `json:"name"`
	Title        string               `json:"title"`
	Description  string               `json:"description,omitempty"`
	Inputs       []discoveryInputView `json:"inputs"`
	Outputs      []discoveryOutView   `json:"outputs"`
	AgentVisible bool                 `json:"agent_visible"`
}

type discoveryInputView struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Required bool   `json:"required"`
}

type discoveryOutView struct {
	Field string `json:"field"`
	Type  string `json:"type"`
}

func discoveryResponse(e *storage.InstructionEntry) instructionDiscovery {
	resp := instructionDiscovery{
		ID:           e.ID,
		Name:         e.Name,
		Title:        e.Title,
		Description:  e.Description,
		Inputs:       make([]discoveryInputView, 0, len(e.Inputs)),
		Outputs:      make([]discoveryOutView, 0, len(e.Outputs)),
		AgentVisible: e.AgentVisible,
	}
	for _, in := range e.Inputs {
		resp.Inputs = append(resp.Inputs, discoveryInputView{Name: in.Name, Type: in.Type, Required: in.Required})
	}
	for _, f := range e.Outputs {
		resp.Outputs = append(resp.Outputs, discoveryOutView{Field: f.Name, Type: f.Type})
	}
	return resp
}

// DiscoveryList serves GET /api/v1/instructions/discovery[?q=…]: agent-
// visible Definitions only, name-ascending (byte order, locale-independent),
// optional case-sensitive substring filter on name/title. Hidden
// Instructions are not merely filtered — they are indistinguishable from
// missing ones in the describe leg (owner task §6: agent_visible !=
// permission, and existence itself is not disclosed).
func (h *InstructionsHandler) DiscoveryList(w http.ResponseWriter, r *http.Request) {
	entries, err := h.svc.ListInstructions(h.auditContext(r))
	if err != nil {
		writeServiceError(w, err)
		return
	}
	q := r.URL.Query().Get("q")
	out := make([]instructionDiscovery, 0, len(entries))
	for _, e := range entries {
		if !e.AgentVisible {
			continue
		}
		if q != "" && !strings.Contains(e.Name, q) && !strings.Contains(e.Title, q) {
			continue
		}
		out = append(out, discoveryResponse(e))
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	writeJSON(w, http.StatusOK, out)
}

// DiscoveryDescribe serves GET /api/v1/instructions/discovery/{name}.
func (h *InstructionsHandler) DiscoveryDescribe(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	entries, err := h.svc.ListInstructions(h.auditContext(r))
	if err != nil {
		writeServiceError(w, err)
		return
	}
	for _, e := range entries {
		if e.Name == name && e.AgentVisible {
			writeJSON(w, http.StatusOK, discoveryResponse(e))
			return
		}
	}
	// A hidden Definition and a missing one answer identically.
	writeError(w, http.StatusNotFound, "instruction not found: "+name)
}

// ── Runs (execution HTTP contract) ────────────────────────────────────────

// StartRun serves POST /api/v1/instructions/{id}/runs. The body is optional:
// {} / absent / {"args":{…}}. The 200 response is the ADMISSION receipt
// (accepted ≠ completed): the run executes asynchronously and its terminal
// record is read through GET /api/v1/runs/{id} or /runs/recent. Bounded
// failures: 403 (permission), 404 (unknown instruction), 400 (definition/
// input violations), 409 (run_in_flight / run_limit_reached).
func (h *InstructionsHandler) StartRun(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	var args map[string]any
	if r.ContentLength != 0 {
		var req struct {
			Args map[string]any `json:"args"`
		}
		if !decodeInstructionJSON(w, r, instructionMaxRunBodyBytes, &req) {
			return
		}
		args = req.Args
	}
	hd, err := h.engine.StartRun(h.auditContext(r), h.runSubject(r), id, args)
	if err != nil {
		writeServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"run_id":         hd.RunID,
		"instruction_id": id,
		"state":          instructions.RunStateRunning,
	})
}

// GetRun serves GET /api/v1/runs/{id}: the full execution record (live or
// archived), unknown/expired IDs a bounded 404 run_not_found.
func (h *InstructionsHandler) GetRun(w http.ResponseWriter, r *http.Request) {
	res, err := h.engine.GetRun(r.PathValue("id"))
	if err != nil {
		writeServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

// ListActiveRuns serves GET /api/v1/runs: every run that has not settled
// yet, sorted by run ID.
func (h *InstructionsHandler) ListActiveRuns(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, h.engine.ListActiveRuns())
}

// ListRecentRuns serves GET /api/v1/runs/recent: the bounded in-memory
// completed-run history, newest first.
func (h *InstructionsHandler) ListRecentRuns(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, http.StatusOK, h.engine.History().List())
}

// CancelRun serves POST /api/v1/runs/{id}/cancel. Cancellation is
// idempotent, cooperative and bounded: the terminal state is decided
// immediately, the engine never waits for the executor, and a delegated
// operation that already dispatched is NOT recalled (ADR 029 clarification
// C — no completion guarantee is made for it).
func (h *InstructionsHandler) CancelRun(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if err := h.engine.CancelRun(h.auditContext(r), h.runSubject(r), id); err != nil {
		writeServiceError(w, err)
		return
	}
	res, err := h.engine.GetRun(id)
	if err != nil {
		writeServiceError(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"run_id": id, "state": res.State})
}

// ── Block Registry API (ADR 029 D-7 metadata) ─────────────────────────────

// BlockTypeResponse is the serialization of one registry contract. It is a
// MAPPING of the registry's own declarative metadata — the handler owns no
// schema copy, and the ValidateConfig/Execute closures (implementation
// internals, executable handlers) are never disclosed (owner task §5).
type BlockTypeResponse struct {
	TypeID             string                          `json:"type_id"`
	Category           string                          `json:"category"`
	Display            instructions.BlockDisplay       `json:"display"`
	ConfigFields       []instructions.BlockConfigField `json:"config_fields"`
	ConfigExactlyOneOf [][]string                      `json:"config_exactly_one_of,omitempty"`
	OutputFields       []instructions.SchemaField      `json:"output_fields"`
	Ports              []string                        `json:"ports"`
	Permissions        []string                        `json:"permissions"`
}

func blockTypeResponse(bt *instructions.BlockType) BlockTypeResponse {
	resp := BlockTypeResponse{
		TypeID:             bt.TypeID,
		Category:           bt.Category,
		Display:            bt.Display,
		ConfigFields:       bt.ConfigFields,
		ConfigExactlyOneOf: bt.ConfigExactlyOneOf,
		OutputFields:       bt.OutputFields,
		Ports:              bt.Ports,
		Permissions:        bt.Permissions,
	}
	if resp.ConfigFields == nil {
		// An empty config_fields array means the type accepts only an empty
		// (or absent) config — the form surface renders no properties.
		resp.ConfigFields = []instructions.BlockConfigField{}
	}
	if resp.OutputFields == nil {
		resp.OutputFields = []instructions.SchemaField{}
	}
	if resp.Ports == nil {
		resp.Ports = []string{}
	}
	if resp.Permissions == nil {
		resp.Permissions = []string{}
	}
	return resp
}

// ListBlockTypes serves GET /api/v1/blocks: the closed MVP vocabulary,
// type_id-ascending.
func (h *InstructionsHandler) ListBlockTypes(w http.ResponseWriter, r *http.Request) {
	ids := h.blocks.TypeIDs()
	out := make([]BlockTypeResponse, 0, len(ids))
	for _, id := range ids {
		if bt, ok := h.blocks.Lookup(id); ok {
			out = append(out, blockTypeResponse(bt))
		}
	}
	writeJSON(w, http.StatusOK, out)
}

// GetBlockType serves GET /api/v1/blocks/{type_id}.
func (h *InstructionsHandler) GetBlockType(w http.ResponseWriter, r *http.Request) {
	typeID := r.PathValue("type_id")
	bt, ok := h.blocks.Lookup(typeID)
	if !ok {
		writeError(w, http.StatusNotFound, "block type not found: "+typeID)
		return
	}
	writeJSON(w, http.StatusOK, blockTypeResponse(bt))
}
