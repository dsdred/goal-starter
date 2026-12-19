package domain

import (
	"encoding/json"
	"fmt"
	"math"
	"reflect"
	"regexp"
	"sort"
	"time"
	"unicode/utf8"
)

// InstructionEntry is the persisted, canonical Instruction Definition
// (ADR 029 D-3): a declarative, versioned, user-authored scenario — a DAG of
// typed blocks with parameters, bindings and conditions — executed server-side
// by the GoAl Execution Engine on demand. It is NOT a text prompt, NOT stored
// JavaScript/shell, and NOT a launch-time annotation. This is the
// schema-v10 repository collection "instructions".
//
// The entity is pure definition: it carries no execution state, no execution
// history and no scheduler (ADR 029 D-5/D-6 — runs live in engine memory).
// The Layout field is Editor Layout Metadata (ADR 029 D-3/D-4): non-semantic,
// never read by validation or the engine, and layout-only changes never
// increment Revision.
type InstructionEntry struct {
	// ID is the stable internal identifier (ent_… convention). All internal
	// references (layout keys, bindings, future imports) use IDs, never names
	// (ADR 029 clarification F).
	ID string `json:"id"`
	// Name is the machine-readable, registry-unique handle (ADR 029 F):
	// ^[a-z0-9][a-z0-9_-]{2,63}$, exact and case-sensitive. It is the future
	// Code Mode handle; renaming is allowed and increments Revision, but the
	// ID never changes.
	Name string `json:"name"`
	// Title is the displayed name (required, ≤ InstructionTitleMaxLen runes).
	Title string `json:"title"`
	// Description states the scenario's purpose (optional, bounded — it is
	// part of the compact discovery representation, ADR 029 D).
	Description string `json:"description,omitempty"`
	// FormatVersion is the Definition-format version (currently 1). It is
	// independent of the repository schema_version (ADR 029 F).
	FormatVersion int `json:"format_version"`
	// Revision is the definition revision (ADR 029 F): starts at 1 on create,
	// incremented by exactly +1 on every semantic change, never by layout-only
	// changes. The service computes it from the stored value.
	Revision int `json:"revision"`
	// Inputs are the typed parameters (ADR 029 D-3).
	Inputs []InstructionInput `json:"inputs"`
	// Outputs is the declared output contract: the named fields + types the
	// structured result carries (ADR 029 D-3, JSON key "output").
	Outputs []InstructionOutputField `json:"output"`
	// Blocks are the typed nodes; Config is validated per-type by the Block
	// Registry (I-2) — here only structural validity is checked.
	Blocks []InstructionBlock `json:"blocks"`
	// Edges are the connections (ADR 029 clarification B): {from, from_port,
	// to}. from_port is mandatory (true/false) on edges leaving a
	// goalm.logic.condition block and must be empty on every other type.
	Edges []InstructionEdge `json:"edges"`
	// Execution carries the bounded run settings (ADR 029 A).
	Execution InstructionExecution `json:"execution"`
	// AgentVisible gates future external-agent discovery ONLY — it never
	// grants execution rights (ADR 029 D/E). Default false.
	AgentVisible bool `json:"agent_visible"`
	// Layout is the Editor Layout Metadata (non-semantic, ADR 029 D-3/D-4).
	Layout *InstructionLayout `json:"layout,omitempty"`
	// CreatedAt/UpdatedAt follow the existing RFC3339 repository conventions.
	CreatedAt time.Time `json:"created_at"`
	UpdatedAt time.Time `json:"updated_at"`
}

// InstructionInput is one typed parameter of a Definition (ADR 029 D-3).
// Type is one of InstructionInputTypeString/Number/Boolean/JSON. Default is
// raw JSON that must parse and match the declared type when present.
type InstructionInput struct {
	Name        string          `json:"name"`
	Type        string          `json:"type"`
	Required    bool            `json:"required"`
	Default     json.RawMessage `json:"default,omitempty"`
	Description string          `json:"description,omitempty"`
}

// Input parameter type vocabulary (ADR 029 D-3: strict typing).
const (
	InstructionInputTypeString  = "string"
	InstructionInputTypeNumber  = "number"
	InstructionInputTypeBoolean = "boolean"
	InstructionInputTypeJSON    = "json"
)

// InstructionOutputField is one declared field of the output contract
// (ADR 029 D-3): a named, typed field the structured result carries.
type InstructionOutputField struct {
	Name string `json:"name"`
	Type string `json:"type"`
}

// InstructionBlock is one typed node of the graph. Type is one of the closed
// MVP block vocabulary (ADR 029 D-8); Config is the per-type configuration
// (a JSON object), validated structurally here and per-type by the Block
// Registry in I-2.
type InstructionBlock struct {
	ID     string          `json:"id"`
	Type   string          `json:"type"`
	Config json.RawMessage `json:"config,omitempty"`
}

// Closed MVP block vocabulary (ADR 029 D-8, ratified Q-3 2026-12-06). The
// Block Registry (I-2) is built on exactly these type ids; adding a type is a
// registry extension, never an engine rewrite (ADR 029 D-7).
const (
	BlockTypeInput           = "goalm.input"
	BlockTypeCommandRunSaved = "goalm.command.run_saved"
	BlockTypeCommandDispatch = "goalm.command.dispatch"
	BlockTypeQueryInstances  = "goalm.query.instances"
	BlockTypeQueryResources  = "goalm.query.resources"
	BlockTypeLogicCondition  = "goalm.logic.condition"
	BlockTypeLogicSetVar     = "goalm.logic.set_variable"
	BlockTypeOutput          = "goalm.output"
)

// InstructionBlockTypes is the closed MVP set (ADR 029 D-8). Wait-for-state,
// loop, parallel and nested-instruction block types are deferred.
var InstructionBlockTypes = map[string]bool{
	BlockTypeInput:           true,
	BlockTypeCommandRunSaved: true,
	BlockTypeCommandDispatch: true,
	BlockTypeQueryInstances:  true,
	BlockTypeQueryResources:  true,
	BlockTypeLogicCondition:  true,
	BlockTypeLogicSetVar:     true,
	BlockTypeOutput:          true,
}

// Condition block output ports (ADR 029 clarification B.5): the condition
// block declares exactly these two ports; every edge leaving it must name one.
const (
	BlockPortTrue  = "true"
	BlockPortFalse = "false"
)

// InstructionEdge connects two blocks (ADR 029 clarification B). FromPort is
// mandatory (true/false) on edges leaving a goalm.logic.condition block and
// must be empty for every other block type (single default port).
type InstructionEdge struct {
	From     string `json:"from"`
	FromPort string `json:"from_port,omitempty"`
	To       string `json:"to"`
}

// InstructionExecution carries the bounded run settings (ADR 029 D-3/A).
// Zero means "unset"; the service normalizes to the documented defaults
// before validation, so stored Definitions always carry explicit values.
type InstructionExecution struct {
	TimeoutSeconds int `json:"timeout_seconds"`
	MaxSteps       int `json:"max_steps"`
}

// Ratified defaults (ADR 029 clarification A).
const (
	InstructionTimeoutDefault  = 30
	InstructionTimeoutMin      = 1
	InstructionTimeoutMax      = 3600
	InstructionMaxStepsDefault = 128
	InstructionMaxStepsMin     = 1
	InstructionMaxStepsMax     = 256
)

// InstructionBlockLayout is one block's canvas position (non-semantic).
// Comment is the optional per-instance user note (I-5A FIX-23, Owner-ratified
// 2026-12-10): non-semantic editor metadata — never a block execution
// parameter, never read by validation or the engine.
type InstructionBlockLayout struct {
	X       float64 `json:"x"`
	Y       float64 `json:"y"`
	Comment string  `json:"comment,omitempty"`
}

// InstructionEdgeVisual is one connection's visual metadata (I-5A FIX-24,
// Owner-ratified 2026-12-10): the user-chosen stroke color token. Non-semantic
// — the graph semantics (ports, branches, bindings) are unaffected; the empty
// color means "no custom color" and the semantic branch color applies.
type InstructionEdgeVisual struct {
	Color string `json:"color,omitempty"`
}

// InstructionEdgePalette is the closed set of user-selectable edge color
// tokens (I-5A FIX-24). Stored values outside this set (and outside "") are
// rejected by the bounded layout check with a bounded reason token.
var InstructionEdgePalette = map[string]bool{
	"gray": true, "green": true, "red": true, "yellow": true,
	"blue": true, "purple": true, "teal": true, "orange": true,
}

// InstructionViewport is the editor's view state (non-semantic).
type InstructionViewport struct {
	Zoom float64 `json:"zoom"`
	X    float64 `json:"x"`
	Y    float64 `json:"y"`
}

// InstructionLayout is the Editor Layout Metadata (ADR 029 D-3/D-4): stored
// as a separate field on the instruction record, never read by validation or
// the engine; layout-only changes never increment Revision.
type InstructionLayout struct {
	Blocks   map[string]InstructionBlockLayout `json:"blocks,omitempty"`
	Edges    map[string]InstructionEdgeVisual  `json:"edges,omitempty"`
	Viewport InstructionViewport               `json:"viewport,omitempty"`
}

// Ratified structural limits (ADR 029 clarification A/F and D/E).
const (
	InstructionFormatVersionCurrent = 1

	InstructionNameMinLen = 3
	InstructionNameMaxLen = 64

	InstructionTitleMaxLen       = 128
	InstructionDescriptionMaxLen = 2048
	InstructionInputDescMaxLen   = 512

	InstructionMaxInputs  = 32
	InstructionMaxOutputs = 64
	InstructionMaxBlocks  = 64
	InstructionMaxEdges   = 128

	InstructionMaxDefinitionBytes = 256 * 1024

	InstructionMaxArgStringLen = 4096
	InstructionMaxArgJSONBytes = 16 * 1024

	// Layout bounds (bounded I-1 review C, 2026-12-06): layout is non-semantic
	// (D-4) but persisted, so its shape is bounded to prevent uncontrolled data
	// growth and to reject non-finite coordinates with a bounded reason token
	// instead of an opaque marshal failure at save time. A zero Zoom means
	// "view state not set" and is valid.
	InstructionLayoutMaxBlocks  = 512
	InstructionLayoutCoordLimit = 1e7
	InstructionLayoutZoomMax    = 16

	// Editor visual metadata bounds (I-5A FIX-23/FIX-24, Owner-ratified
	// 2026-12-10): block comments and per-edge colors are non-semantic layout
	// metadata, but they are persisted, so their stored shape is bounded in the
	// same review-C style (bounded reason tokens, no opaque marshal failures).
	InstructionLayoutCommentMaxRunes = 2048
	InstructionLayoutMaxEdges        = 512
)

var (
	instructionNamePattern    = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{2,63}$`)
	instructionBlockIDPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	instructionFieldPattern   = regexp.MustCompile(`^[a-z_][a-z0-9_]{0,63}$`)
)

// IsValidInstructionField reports whether name is a valid identifier for an
// input, an output contract field, a template variable name or a block output
// field reference (ADR 029: the same `^[a-z_][a-z0-9_]{0,63}$` rule). It lets
// the Instructions engine validate names without exporting the pattern.
func IsValidInstructionField(name string) bool {
	return instructionFieldPattern.MatchString(name)
}

// Clone returns a deep copy: every slice, every RawMessage and the layout map
// are copied, so no mutable internal pointer escapes the repository or a
// service in either direction (the ADR 029 I-1 aliasing requirement; the
// commands CRUD's `cp := *e` is a shallow copy that is NOT sufficient for
// this entity).
func (e *InstructionEntry) Clone() *InstructionEntry {
	if e == nil {
		return nil
	}
	cp := *e
	if e.Inputs != nil {
		cp.Inputs = make([]InstructionInput, len(e.Inputs))
		for i, in := range e.Inputs {
			in.Default = cloneRaw(in.Default)
			cp.Inputs[i] = in
		}
	}
	if e.Outputs != nil {
		cp.Outputs = make([]InstructionOutputField, len(e.Outputs))
		copy(cp.Outputs, e.Outputs)
	}
	if e.Blocks != nil {
		cp.Blocks = make([]InstructionBlock, len(e.Blocks))
		for i, b := range e.Blocks {
			b.Config = cloneRaw(b.Config)
			cp.Blocks[i] = b
		}
	}
	if e.Edges != nil {
		cp.Edges = make([]InstructionEdge, len(e.Edges))
		copy(cp.Edges, e.Edges)
	}
	if e.Layout != nil {
		lc := *e.Layout
		if e.Layout.Blocks != nil {
			lc.Blocks = make(map[string]InstructionBlockLayout, len(e.Layout.Blocks))
			for k, v := range e.Layout.Blocks {
				lc.Blocks[k] = v
			}
		}
		if e.Layout.Edges != nil {
			lc.Edges = make(map[string]InstructionEdgeVisual, len(e.Layout.Edges))
			for k, v := range e.Layout.Edges {
				lc.Edges[k] = v
			}
		}
		cp.Layout = &lc
	}
	return &cp
}

// Clone deep-copies the layout (nil-safe).
func (l *InstructionLayout) Clone() *InstructionLayout {
	if l == nil {
		return nil
	}
	cp := *l
	if l.Blocks != nil {
		cp.Blocks = make(map[string]InstructionBlockLayout, len(l.Blocks))
		for k, v := range l.Blocks {
			cp.Blocks[k] = v
		}
	}
	if l.Edges != nil {
		cp.Edges = make(map[string]InstructionEdgeVisual, len(l.Edges))
		for k, v := range l.Edges {
			cp.Edges[k] = v
		}
	}
	return &cp
}

func cloneRaw(r json.RawMessage) json.RawMessage {
	if r == nil {
		return nil
	}
	out := make(json.RawMessage, len(r))
	copy(out, r)
	return out
}

// ValidateInstruction is the Definition structural validation contract
// (ADR 029 D-15 + clarifications A/B/E). It is definition-time only: every
// violation is rejected before persistence with a bounded reason token
// (leading `token:` in the message); no run-time discovery of structural
// problems is possible. Layout is deliberately NOT validated (non-semantic,
// D-4): stale or unknown layout keys never block a semantic or layout write.
//
// Name uniqueness is registry scope and is enforced by the application
// service (this function validates a single Definition in isolation).
func ValidateInstruction(e *InstructionEntry) error {
	if e == nil {
		return fmt.Errorf("invalid_definition: entry is nil")
	}
	if !instructionNamePattern.MatchString(e.Name) {
		return fmt.Errorf("invalid_name: must match ^[a-z0-9][a-z0-9_-]{2,63}$ (3-64 chars, letter or digit first, got %q)", e.Name)
	}
	if e.Title == "" {
		return fmt.Errorf("invalid_title: title is required")
	}
	if utf8.RuneCountInString(e.Title) > InstructionTitleMaxLen {
		return fmt.Errorf("invalid_title: exceeds %d characters", InstructionTitleMaxLen)
	}
	if utf8.RuneCountInString(e.Description) > InstructionDescriptionMaxLen {
		return fmt.Errorf("invalid_description: exceeds %d characters", InstructionDescriptionMaxLen)
	}
	if e.FormatVersion != InstructionFormatVersionCurrent {
		return fmt.Errorf("unsupported_format_version: got %d, want %d", e.FormatVersion, InstructionFormatVersionCurrent)
	}
	if e.Revision < 0 {
		return fmt.Errorf("invalid_revision: got %d", e.Revision)
	}
	if err := validateInstructionInputs(e.Inputs); err != nil {
		return err
	}
	if err := validateInstructionOutputs(e.Outputs); err != nil {
		return err
	}
	blockIndex, err := validateInstructionBlocks(e.Blocks)
	if err != nil {
		return err
	}
	if err := validateInstructionEdges(e.Blocks, blockIndex, e.Edges); err != nil {
		return err
	}
	if err := validateInstructionOutputBlock(e.Blocks, e.Edges); err != nil {
		return err
	}
	if err := validateInstructionAcyclic(e.Edges); err != nil {
		return err
	}
	if err := validateInstructionExecution(e.Execution); err != nil {
		return err
	}
	return validateInstructionSize(e)
}

func validateInstructionInputs(inputs []InstructionInput) error {
	if len(inputs) > InstructionMaxInputs {
		return fmt.Errorf("too_many_inputs: got %d, limit %d", len(inputs), InstructionMaxInputs)
	}
	seen := make(map[string]bool, len(inputs))
	for _, in := range inputs {
		if !instructionFieldPattern.MatchString(in.Name) {
			return fmt.Errorf("invalid_input: name %q must match ^[a-z_][a-z0-9_]{0,63}$", in.Name)
		}
		if seen[in.Name] {
			return fmt.Errorf("duplicate_input: %q", in.Name)
		}
		seen[in.Name] = true
		switch in.Type {
		case InstructionInputTypeString, InstructionInputTypeNumber, InstructionInputTypeBoolean, InstructionInputTypeJSON:
		default:
			return fmt.Errorf("invalid_input: type %q of %q must be string, number, boolean or json", in.Type, in.Name)
		}
		if utf8.RuneCountInString(in.Description) > InstructionInputDescMaxLen {
			return fmt.Errorf("invalid_input: description of %q exceeds %d characters", in.Name, InstructionInputDescMaxLen)
		}
		if len(in.Default) > 0 {
			if err := validateInputDefault(in.Name, in.Type, in.Default); err != nil {
				return err
			}
		}
	}
	return nil
}

func validateInputDefault(name, declaredType string, raw json.RawMessage) error {
	if len(raw) > InstructionMaxArgJSONBytes {
		return fmt.Errorf("invalid_input: default of %q exceeds %d bytes", name, InstructionMaxArgJSONBytes)
	}
	var v interface{}
	if err := json.Unmarshal(raw, &v); err != nil {
		return fmt.Errorf("invalid_input: default of %q is not valid JSON", name)
	}
	switch declaredType {
	case InstructionInputTypeString:
		if _, ok := v.(string); !ok {
			return fmt.Errorf("invalid_input: default of %q must be a JSON string (declared type %q)", name, declaredType)
		}
	case InstructionInputTypeNumber:
		if _, ok := v.(float64); !ok {
			return fmt.Errorf("invalid_input: default of %q must be a JSON number (declared type %q)", name, declaredType)
		}
	case InstructionInputTypeBoolean:
		if _, ok := v.(bool); !ok {
			return fmt.Errorf("invalid_input: default of %q must be a JSON boolean (declared type %q)", name, declaredType)
		}
	case InstructionInputTypeJSON:
		// any valid JSON value is accepted
	}
	return nil
}

func validateInstructionOutputs(outputs []InstructionOutputField) error {
	if len(outputs) > InstructionMaxOutputs {
		return fmt.Errorf("too_many_outputs: got %d, limit %d", len(outputs), InstructionMaxOutputs)
	}
	seen := make(map[string]bool, len(outputs))
	for _, f := range outputs {
		if !instructionFieldPattern.MatchString(f.Name) {
			return fmt.Errorf("invalid_output_field: name %q must match ^[a-z_][a-z0-9_]{0,63}$", f.Name)
		}
		if seen[f.Name] {
			return fmt.Errorf("duplicate_output_field: %q", f.Name)
		}
		seen[f.Name] = true
		switch f.Type {
		case InstructionInputTypeString, InstructionInputTypeNumber, InstructionInputTypeBoolean, InstructionInputTypeJSON:
		default:
			return fmt.Errorf("invalid_output_field: type %q of %q must be string, number, boolean or json", f.Type, f.Name)
		}
	}
	return nil
}

// validateInstructionBlocks checks the 1..64 bound, id pattern and uniqueness,
// the closed type vocabulary, and the per-block config shape. It returns the
// block-id → index map for the edge checks.
func validateInstructionBlocks(blocks []InstructionBlock) (map[string]int, error) {
	if len(blocks) < 1 {
		return nil, fmt.Errorf("invalid_blocks: a Definition needs at least 1 block")
	}
	if len(blocks) > InstructionMaxBlocks {
		return nil, fmt.Errorf("too_many_blocks: got %d, limit %d", len(blocks), InstructionMaxBlocks)
	}
	index := make(map[string]int, len(blocks))
	for i, b := range blocks {
		if !instructionBlockIDPattern.MatchString(b.ID) {
			return nil, fmt.Errorf("invalid_block_id: %q must match ^[a-z0-9][a-z0-9_-]{0,63}$", b.ID)
		}
		if _, dup := index[b.ID]; dup {
			return nil, fmt.Errorf("duplicate_block_id: %q", b.ID)
		}
		index[b.ID] = i
		if !InstructionBlockTypes[b.Type] {
			return nil, fmt.Errorf("unknown_block_type: %q", b.Type)
		}
		if len(b.Config) > 0 {
			var obj map[string]interface{}
			if err := json.Unmarshal(b.Config, &obj); err != nil {
				return nil, fmt.Errorf("invalid_block_config: block %q config is not a JSON object", b.ID)
			}
		}
	}
	return index, nil
}

// validateInstructionEdges checks the 0..128 bound, endpoint existence,
// duplicate edges, and the port rules (clarification B.5): condition sources
// must name true/false; every other source must omit the port.
func validateInstructionEdges(blocks []InstructionBlock, blockIndex map[string]int, edges []InstructionEdge) error {
	if len(edges) > InstructionMaxEdges {
		return fmt.Errorf("too_many_edges: got %d, limit %d", len(edges), InstructionMaxEdges)
	}
	typeByBlockID := make(map[string]string, len(blocks))
	for _, b := range blocks {
		typeByBlockID[b.ID] = b.Type
	}
	seen := make(map[InstructionEdge]bool, len(edges))
	for _, e := range edges {
		if _, ok := blockIndex[e.From]; !ok {
			return fmt.Errorf("unknown_edge_endpoint: from %q does not reference a block", e.From)
		}
		if _, ok := blockIndex[e.To]; !ok {
			return fmt.Errorf("unknown_edge_endpoint: to %q does not reference a block", e.To)
		}
		if seen[e] {
			return fmt.Errorf("duplicate_edge: %s -[%s]-> %s", e.From, e.FromPort, e.To)
		}
		seen[e] = true
		if typeByBlockID[e.From] == BlockTypeLogicCondition {
			if e.FromPort != BlockPortTrue && e.FromPort != BlockPortFalse {
				return fmt.Errorf("invalid_port: edge from condition block %q must specify from_port true or false, got %q", e.From, e.FromPort)
			}
		} else if e.FromPort != "" {
			return fmt.Errorf("invalid_port: edge from block %q (type %s) must not specify from_port, got %q", e.From, typeByBlockID[e.From], e.FromPort)
		}
	}
	return nil
}

// validateInstructionOutputBlock enforces the completion-through-output rules
// (clarification B.10): at most one goalm.output block and it must be a sink.
func validateInstructionOutputBlock(blocks []InstructionBlock, edges []InstructionEdge) error {
	var outputID string
	count := 0
	for _, b := range blocks {
		if b.Type == BlockTypeOutput {
			count++
			outputID = b.ID
		}
	}
	if count > 1 {
		return fmt.Errorf("duplicate_output_block: a Definition may carry at most 1 %s block", BlockTypeOutput)
	}
	if count == 1 {
		for _, e := range edges {
			if e.From == outputID {
				return fmt.Errorf("output_block_not_sink: %s block %q must have no outgoing edges", BlockTypeOutput, outputID)
			}
		}
	}
	return nil
}

// validateInstructionAcyclic rejects cycles (clarification B.3) with Kahn's
// algorithm: a finite graph whose topological sort consumes every node is a
// DAG. In a validated DAG every block is reachable from at least one entry
// block (no incoming edges) — a graph property, so no separate reachability
// check is needed.
func validateInstructionAcyclic(edges []InstructionEdge) error {
	inDegree := map[string]int{}
	out := map[string][]string{}
	nodes := map[string]bool{}
	for _, e := range edges {
		nodes[e.From] = true
		nodes[e.To] = true
		inDegree[e.To]++
		out[e.From] = append(out[e.From], e.To)
	}
	queue := make([]string, 0, len(nodes))
	for n := range nodes {
		if inDegree[n] == 0 {
			queue = append(queue, n)
		}
	}
	visited := 0
	for len(queue) > 0 {
		n := queue[0]
		queue = queue[1:]
		visited++
		for _, m := range out[n] {
			inDegree[m]--
			if inDegree[m] == 0 {
				queue = append(queue, m)
			}
		}
	}
	if visited != len(nodes) {
		return fmt.Errorf("cycle_detected: the graph must be acyclic (DAG only)")
	}
	return nil
}

func validateInstructionExecution(ex InstructionExecution) error {
	if ex.TimeoutSeconds < InstructionTimeoutMin || ex.TimeoutSeconds > InstructionTimeoutMax {
		return fmt.Errorf("invalid_execution_bounds: timeout_seconds %d outside %d-%d (0 means unset and is normalized by the service)",
			ex.TimeoutSeconds, InstructionTimeoutMin, InstructionTimeoutMax)
	}
	if ex.MaxSteps < InstructionMaxStepsMin || ex.MaxSteps > InstructionMaxStepsMax {
		return fmt.Errorf("invalid_execution_bounds: max_steps %d outside %d-%d (0 means unset and is normalized by the service)",
			ex.MaxSteps, InstructionMaxStepsMin, InstructionMaxStepsMax)
	}
	return nil
}

// validateInstructionSize bounds the serialized Definition (clarification A).
// ARB-07 / ADR 029 D-4: the limit measures the semantic projection — Layout is
// NEVER counted (validation and the engine never read layout; Layout has its
// own standalone bounds, enforced by ValidateInstructionLayout at every layout
// write). Marshalling the whole entry let an admissible decoration turn an
// executable Definition into definition_too_large ("saved but not executable").
func validateInstructionSize(e *InstructionEntry) error {
	proj := *e
	proj.Layout = nil
	data, err := json.Marshal(&proj)
	if err != nil {
		return fmt.Errorf("invalid_definition: cannot serialize: %v", err)
	}
	if len(data) > InstructionMaxDefinitionBytes {
		return fmt.Errorf("definition_too_large: %d bytes exceeds the %d byte limit", len(data), InstructionMaxDefinitionBytes)
	}
	return nil
}

// ValidateInstructionLayout checks the persisted layout bounds (bounded I-1
// review C): a nil layout is valid (it means "cleared"); otherwise the block
// count, every coordinate, the viewport, the per-block comment length (I-5A
// FIX-23) and the per-edge color token (I-5A FIX-24) are bounded. Reasons are
// bounded tokens. Layout remains non-semantic — this check bounds the stored
// shape only and never influences execution.
func ValidateInstructionLayout(l *InstructionLayout) error {
	if l == nil {
		return nil
	}
	if len(l.Blocks) > InstructionLayoutMaxBlocks {
		return fmt.Errorf("layout_too_many_blocks: %d entries exceeds the %d entry limit", len(l.Blocks), InstructionLayoutMaxBlocks)
	}
	ids := make([]string, 0, len(l.Blocks))
	for id := range l.Blocks {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		b := l.Blocks[id]
		if !finiteCoord(b.X) || !finiteCoord(b.Y) || math.Abs(b.X) > InstructionLayoutCoordLimit || math.Abs(b.Y) > InstructionLayoutCoordLimit {
			return fmt.Errorf("invalid_layout_coordinates: block %s", id)
		}
		if utf8.RuneCountInString(b.Comment) > InstructionLayoutCommentMaxRunes {
			return fmt.Errorf("layout_comment_too_long: block %s", id)
		}
	}
	if len(l.Edges) > InstructionLayoutMaxEdges {
		return fmt.Errorf("layout_too_many_edges: %d entries exceeds the %d entry limit", len(l.Edges), InstructionLayoutMaxEdges)
	}
	edgeIDs := make([]string, 0, len(l.Edges))
	for k := range l.Edges {
		edgeIDs = append(edgeIDs, k)
	}
	sort.Strings(edgeIDs)
	for _, k := range edgeIDs {
		c := l.Edges[k].Color
		if c != "" && !InstructionEdgePalette[c] {
			return fmt.Errorf("layout_invalid_edge_color: edge %s", k)
		}
	}
	v := l.Viewport
	if !finiteCoord(v.X) || !finiteCoord(v.Y) || math.Abs(v.X) > InstructionLayoutCoordLimit || math.Abs(v.Y) > InstructionLayoutCoordLimit {
		return fmt.Errorf("invalid_layout_coordinates: viewport")
	}
	if math.IsNaN(v.Zoom) || math.IsInf(v.Zoom, 0) || v.Zoom < 0 || v.Zoom > InstructionLayoutZoomMax {
		return fmt.Errorf("invalid_layout_zoom: %v", v.Zoom)
	}
	return nil
}

func finiteCoord(f float64) bool {
	return !math.IsNaN(f) && !math.IsInf(f, 0)
}

// InstructionSemanticEqual reports whether two Definitions agree on every
// semantic field. Layout, timestamps, ID and Revision are excluded by
// construction (ADR 029 D-15/F): the revision bump and the change audit are
// driven by this comparison, and layout-only differences never count.
func InstructionSemanticEqual(a, b *InstructionEntry) bool {
	if a == nil || b == nil {
		return a == b
	}
	ca, cb := *a, *b
	ca.ID, cb.ID = "", ""
	ca.Layout, cb.Layout = nil, nil
	ca.CreatedAt, cb.CreatedAt = time.Time{}, time.Time{}
	ca.UpdatedAt, cb.UpdatedAt = time.Time{}, time.Time{}
	ca.Revision, cb.Revision = 0, 0
	return reflect.DeepEqual(&ca, &cb)
}
