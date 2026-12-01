package domain

import "time"

// CommandEntry is a persisted, named definition of one control action on one
// target (ADR 028 D-3). It is the schema-v9 repository collection "commands".
//
// TargetType is "model" or "pipeline"; Action is "start", "stop" or "restart"
// — the six closed Phase-1 combinations (ADR 028 D-2). TargetID is the sole
// reference to the target (by ID, never by name, ADR 028 D-6).
//
// The ADR 024 dispatch token is DERIVED at execution as TargetType+"."+Action
// and is never stored separately, so the structured fields and the dispatch
// token cannot drift (single source of truth, ADR 028 D-3).
//
// There is no execution state, execution history, scheduler, or sequence on
// this entity: an execution is ephemeral and delegate-only (ADR 028 D-1).
type CommandEntry struct {
	ID         string    `json:"id"`
	Name       string    `json:"name"`
	TargetType string    `json:"target_type"`
	Action     string    `json:"action"`
	TargetID   string    `json:"target_id"`
	CreatedAt  time.Time `json:"created_at"`
	UpdatedAt  time.Time `json:"updated_at"`
}
