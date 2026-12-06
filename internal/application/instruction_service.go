package application

import (
	"context"
	"reflect"
	"strconv"
	"sync"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/instructions"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// InstructionService owns the Instruction Definition CRUD (ADR 029 I-1):
// the structural validation contract (domain.ValidateInstruction —
// ADR 029 D-15 + clarifications A/B/E), the name-uniqueness rule (ADR 029 F:
// exact, case-sensitive, registry-wide), the revision semantics (F: starts at
// 1, +1 per semantic change computed from the STORED revision — a caller can
// never set it arbitrarily), the non-semantic layout update path (D-3/D-4:
// never bumps the revision), and the instruction.* definition audit (D-5).
//
// It is transport-independent like CommandService: no net/http, no execution,
// no lifecycle. The Execution Engine (I-2), the REST API (I-3) and the UI
// (I-4/I-5) all sit on top of this service; nothing here runs, schedules or
// delegates anything — Definition persistence is the whole scope (ADR 029
// I-1: no engine, no REST API, no UI).
type InstructionService struct {
	repo  storage.Repository
	audit AuditSink

	// mu serializes every mutation path (bounded I-1 review A/B, 2026-12-06):
	// the name-uniqueness check and the revision computation are read-modify-
	// write against the repository, and the repository lock serializes only
	// single calls — without this mutex two concurrent Creates could both pass
	// nameTaken, and two concurrent Updates could lose one change or both
	// compute the same revision. This is an internal detail, not a public
	// concurrency contract: callers still see the same bounded outcomes.
	mu sync.Mutex

	// registry, when attached (I-2 wiring), enforces the definition-time
	// Block Registry contract (ADR 029 D-15: per-type config schemas and
	// reference resolution) on top of the structural domain validation. While
	// it is nil (pre-I-3 wiring) only the structural validation applies.
	registry *instructions.Registry
}

func NewInstructionService(repo storage.Repository) *InstructionService {
	return &InstructionService{repo: repo}
}

// WithBlockRegistry attaches the Block Registry used for definition-time
// config/reference validation (ADR 029 D-15). The WithAudit convention: a nil
// registry (the default until I-3 wiring) disables the registry checks.
func (s *InstructionService) WithBlockRegistry(r *instructions.Registry) *InstructionService {
	s.registry = r
	return s
}

// WithAudit attaches the audit sink (fail-open, identifier-only). A nil sink
// (the default) disables auditing without affecting the CRUD result — the
// CommandService.WithAudit convention.
func (s *InstructionService) WithAudit(sink AuditSink) *InstructionService {
	s.audit = sink
	return s
}

func (s *InstructionService) emitAudit(ctx context.Context, event string, detail map[string]string) {
	if s.audit != nil {
		s.audit.Log(ctx, event, detail)
	}
}

// ListInstructions returns all Instruction Definitions (deep copies).
func (s *InstructionService) ListInstructions(ctx context.Context) ([]*storage.InstructionEntry, error) {
	return s.repo.ListInstructions()
}

// GetInstruction returns one Definition by stable ID, or a bounded 404.
func (s *InstructionService) GetInstruction(ctx context.Context, id string) (*storage.InstructionEntry, error) {
	e, err := s.repo.GetInstruction(id)
	if err != nil {
		return nil, apierrors.NewAPIError(apierrors.CodeNotFound, "instruction not found: "+id)
	}
	return e, nil
}

// normalizeInstruction applies the ratified defaults and shape rules BEFORE
// validation (ADR 029 A/F): format_version is pinned to the current
// Definition format; zero-valued execution bounds become the documented
// defaults (so stored Definitions always carry explicit values); empty
// collections are normalized to nil so semantic comparisons are shape-stable.
// The revision is NOT touched here — create forces 1, update computes it from
// the stored value.
func normalizeInstruction(e *storage.InstructionEntry) {
	e.FormatVersion = domain.InstructionFormatVersionCurrent
	if e.Execution.TimeoutSeconds == 0 {
		e.Execution.TimeoutSeconds = domain.InstructionTimeoutDefault
	}
	if e.Execution.MaxSteps == 0 {
		e.Execution.MaxSteps = domain.InstructionMaxStepsDefault
	}
	if len(e.Inputs) == 0 {
		e.Inputs = nil
	}
	if len(e.Outputs) == 0 {
		e.Outputs = nil
	}
	if len(e.Blocks) == 0 {
		e.Blocks = nil
	}
	if len(e.Edges) == 0 {
		e.Edges = nil
	}
}

// nameTaken reports whether the exact (case-sensitive, no folding) name is
// already used by another Definition (ADR 029 F). excludeID lets an update
// keep its own name.
func (s *InstructionService) nameTaken(name, excludeID string) bool {
	list, err := s.repo.ListInstructions()
	if err != nil {
		return false
	}
	for _, x := range list {
		if x.Name == name && x.ID != excludeID {
			return true
		}
	}
	return false
}

// CreateInstruction validates, enforces uniqueness, forces the create-time
// revision/format defaults and persists (one durable write), then emits
// instruction.create. A validation failure is a bounded 400 carrying the
// reason token; a duplicate name is a 409 conflict. Nothing here executes.
func (s *InstructionService) CreateInstruction(ctx context.Context, e *storage.InstructionEntry) error {
	if e == nil {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, "instruction is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	normalizeInstruction(e)
	e.Revision = 1
	if err := domain.ValidateInstruction(e); err != nil {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, err.Error())
	}
	if err := domain.ValidateInstructionLayout(e.Layout); err != nil {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, err.Error())
	}
	if s.registry != nil {
		if err := instructions.ValidateAgainstRegistry(e, s.registry); err != nil {
			return apierrors.NewAPIError(apierrors.CodeBadRequest, err.Error())
		}
	}
	if s.nameTaken(e.Name, "") {
		return apierrors.NewAPIError(apierrors.CodeConflict, "instruction name already exists: "+e.Name)
	}
	if err := s.repo.CreateInstruction(e); err != nil {
		return err
	}
	s.emitAudit(ctx, audit.EventInstructionCreate, map[string]string{"id": e.ID, "name": e.Name})
	return nil
}

// UpdateInstruction replaces the semantic fields of the Definition with ID
// e.ID. The stable identity and created_at are preserved; the layout is
// NEVER touched here (layout travels only through UpdateInstructionLayout —
// an unambiguous separation, ADR 029 D-3/D-4); the revision is computed from
// the stored value: +1 when any semantic field changed, unchanged for a
// semantic no-op. instruction.update is audited only for a real semantic
// change (the command.update no-op guard convention), carrying changed-field
// names — never values — and the new revision.
func (s *InstructionService) UpdateInstruction(ctx context.Context, e *storage.InstructionEntry) error {
	if e == nil || e.ID == "" {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, "instruction ID is required")
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	existing, err := s.repo.GetInstruction(e.ID)
	if err != nil {
		return apierrors.NewAPIError(apierrors.CodeNotFound, "instruction not found: "+e.ID)
	}
	normalizeInstruction(e)
	if err := domain.ValidateInstruction(e); err != nil {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, err.Error())
	}
	if s.registry != nil {
		if err := instructions.ValidateAgainstRegistry(e, s.registry); err != nil {
			return apierrors.NewAPIError(apierrors.CodeBadRequest, err.Error())
		}
	}
	if s.nameTaken(e.Name, e.ID) {
		return apierrors.NewAPIError(apierrors.CodeConflict, "instruction name already exists: "+e.Name)
	}
	e.ID = existing.ID
	e.CreatedAt = existing.CreatedAt
	e.Layout = existing.Layout
	semanticChange := !domain.InstructionSemanticEqual(existing, e)
	if semanticChange {
		e.Revision = existing.Revision + 1
	} else {
		e.Revision = existing.Revision
	}
	if err := s.repo.UpdateInstruction(e); err != nil {
		return err
	}
	if semanticChange {
		s.emitUpdateAudit(ctx, existing, e)
	}
	return nil
}

// UpdateInstructionLayout is the dedicated non-semantic layout path
// (ADR 029 D-3/D-4, F): it replaces only the Layout field, preserves every
// semantic field INCLUDING the revision, and emits instruction.layout. A nil
// layout clears the stored layout. Layout is never semantically validated
// (D-4: the engine never reads it), but its stored shape passes the bounded
// layout check (bounded I-1 review C: entry count, finite coordinates, zoom
// range) so an uncontrolled or non-finite layout is a bounded 400, not an
// opaque marshal failure at save time.
func (s *InstructionService) UpdateInstructionLayout(ctx context.Context, id string, layout *domain.InstructionLayout) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	existing, err := s.repo.GetInstruction(id)
	if err != nil {
		return apierrors.NewAPIError(apierrors.CodeNotFound, "instruction not found: "+id)
	}
	if err := domain.ValidateInstructionLayout(layout); err != nil {
		return apierrors.NewAPIError(apierrors.CodeBadRequest, err.Error())
	}
	e := existing.Clone()
	e.Layout = layout.Clone()
	if err := s.repo.UpdateInstruction(e); err != nil {
		return err
	}
	s.emitAudit(ctx, audit.EventInstructionLayout, map[string]string{"id": id})
	return nil
}

// DeleteInstruction removes a Definition by stable ID (hard delete, no
// cascade — the commands precedent, ADR 029 D-15) and emits
// instruction.delete. Runs already recorded keep their snapshot; a later run
// of a deleted instruction is impossible (404). Nothing downstream is touched.
func (s *InstructionService) DeleteInstruction(ctx context.Context, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.repo.GetInstruction(id); err != nil {
		return apierrors.NewAPIError(apierrors.CodeNotFound, "instruction not found: "+id)
	}
	if err := s.repo.DeleteInstruction(id); err != nil {
		return err
	}
	s.emitAudit(ctx, audit.EventInstructionDelete, map[string]string{"id": id})
	return nil
}

// emitUpdateAudit records instruction.update with the names of the changed
// semantic fields (never their values) and the new revision — the
// command.update detail convention extended to the Definition fields.
func (s *InstructionService) emitUpdateAudit(ctx context.Context, existing, updated *storage.InstructionEntry) {
	changed := map[string]string{"id": updated.ID, "revision": strconv.Itoa(updated.Revision)}
	mark := func(field string, a, b interface{}) {
		if !reflect.DeepEqual(a, b) {
			changed[field] = "changed"
		}
	}
	mark("name", existing.Name, updated.Name)
	mark("title", existing.Title, updated.Title)
	mark("description", existing.Description, updated.Description)
	mark("inputs", existing.Inputs, updated.Inputs)
	mark("output", existing.Outputs, updated.Outputs)
	mark("blocks", existing.Blocks, updated.Blocks)
	mark("edges", existing.Edges, updated.Edges)
	mark("execution", existing.Execution, updated.Execution)
	mark("agent_visible", existing.AgentVisible, updated.AgentVisible)
	s.emitAudit(ctx, audit.EventInstructionUpdate, changed)
}
