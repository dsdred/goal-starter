// Package instructions implements the ADR 029 Execution Engine: one
// transport-independent server-side executor for Instruction Definitions.
// It holds the Block Registry (D-7/D-8: the closed MVP vocabulary and the
// single source of the supported-block contracts), the bounded sequential
// DAG runner (D-6 plus ratification clarifications A/B/C), run admission
// (global and per-instruction caps), timeout and cancellation, and the
// bounded in-memory execution history (D-5, ratified Q-2).
//
// The package depends on nothing above it: every delegation point is a seam
// declared here (CommandDelegate, InstanceReader, PipelineReader,
// ResourceReader, InstructionStore, AuditSink) and is satisfied by the
// existing application services at wiring time. The engine never touches
// exec.Cmd, the Supervisor or arbitration directly — lifecycle effects happen
// only through CommandDelegate, which the application layer maps onto
// CommandService.Dispatch / ExecuteSavedCommand (D-2/D-9: no second
// lifecycle path, no readiness claims, accepted ≠ completed).
package instructions

import (
	"context"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/resource"
)

// Permission action classes declared by block types and enforced by the
// engine against the run subject (ADR 029 D-7/D-13). This is the real,
// minimal enforcement boundary today — the only subject class is the
// authenticated session wired by the transport (I-3); granular per-token
// authorization arrives with G3-TOKENS-01 and is NOT faked here.
const (
	// PermInstructionsRun is required at run admission.
	PermInstructionsRun = "instructions.run"
	// PermCommandsExecute is required by every COMMAND block (the delegated
	// lifecycle action is the only side-effecting class in the MVP set).
	PermCommandsExecute = "commands.execute"
)

// Subject is the execution identity a run is admitted for (ADR 029 D-13:
// the engine consumes whatever subject context the transport establishes and
// never adds privilege). Permissions are an exact, case-sensitive set.
type Subject struct {
	ID    string
	perms map[string]bool
}

// NewSubject builds a subject with the given exact permission grants.
func NewSubject(id string, perms ...string) *Subject {
	s := &Subject{ID: id, perms: make(map[string]bool, len(perms))}
	for _, p := range perms {
		s.perms[p] = true
	}
	return s
}

// Has reports whether the subject holds the exact permission.
func (s *Subject) Has(perm string) bool {
	if s == nil {
		return false
	}
	return s.perms[perm]
}

// HasAll reports whether the subject holds every permission in the list.
func (s *Subject) HasAll(perms []string) bool {
	for _, p := range perms {
		if !s.Has(p) {
			return false
		}
	}
	return true
}

// CommandDelegate is the flattened COMMAND delegation seam (ADR 029 D-9).
// The application layer implements it over CommandService.Dispatch /
// ExecuteSavedCommand; the engine holds no lifecycle knowledge of its own.
// Business errors are VALUES (Accepted=false plus a bounded ErrReason), not
// Go errors — the error return is reserved for delegate-internal failure.
type CommandDelegate interface {
	Dispatch(ctx context.Context, req CommandDispatchRequest) (CommandDispatchOutcome, error)
	ExecuteSavedCommand(ctx context.Context, commandID string) (CommandDispatchOutcome, error)
}

// CommandDispatchRequest is one closed lifecycle token against one target ID.
type CommandDispatchRequest struct {
	Token    string
	TargetID string
}

// CommandDispatchOutcome is the bounded, transport-independent delegation
// result. Accepted=true means the delegation was ACCEPTED (ADR 024 D-10:
// accepted ≠ completed — it is never a claim about a terminal lifecycle
// state or model readiness).
type CommandDispatchOutcome struct {
	Command   string
	TargetID  string
	Accepted  bool
	Status    string // "accepted" / "stopped" / "restarted" / ""
	ErrReason string // bounded reason token, "" on acceptance
}

// InstructionStore is the Definition read seam used at admission (the
// snapshot source; storage.Repository satisfies it).
type InstructionStore interface {
	GetInstruction(id string) (*domain.InstructionEntry, error)
}

// InstanceReader is the instance state read seam (ADR 029 D-10: existing
// read surface, no new telemetry). *application.InstanceService satisfies it.
type InstanceReader interface {
	ListInstances(ctx context.Context) ([]*domain.LaunchInstance, error)
}

// PipelineReader is the pipeline read seam used by query.instances pipeline
// filtering. *storage.JSONRepository satisfies it.
type PipelineReader interface {
	GetPipeline(id string) (*domain.PipelineEntry, error)
}

// ResourceReader is the resource summary read seam (the published
// GET /api/v1/system/resources projection; unavailable stays unavailable —
// the resource.Reading contract, never a fabricated 0).
type ResourceReader interface {
	Report(ctx context.Context) (resource.ResourceReport, error)
}

// AuditSink mirrors the application AuditSink shape (ADR 007 pattern:
// fail-open, identifier-only details).
type AuditSink interface {
	Log(ctx context.Context, event string, detail map[string]string)
}
