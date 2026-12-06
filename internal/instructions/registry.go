package instructions

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"sort"
	"strings"
	"sync"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/resource"
)

// Block categories (ADR 029 D-8). CONTROL has no MVP block — the only
// run-level CONTROL element is execution.timeout_seconds.
const (
	CategoryInput   = "INPUT"
	CategoryCommand = "COMMAND"
	CategoryQuery   = "QUERY"
	CategoryLogic   = "LOGIC"
	CategoryOutput  = "OUTPUT"
)

// SchemaField is one declared input or output field of a block type.
type SchemaField struct {
	Name string `json:"name"`
	Type string `json:"type"` // string | number | boolean | json | any
}

// BlockDisplay carries the i18n keys for the type's display metadata
// (ADR 029 D-7). The RU/EN dictionaries themselves land with the UI slice
// (I-4); the registry only declares the stable keys.
type BlockDisplay struct {
	CategoryKey    string `json:"category_key"`
	NameKey        string `json:"name_key"`
	DescriptionKey string `json:"description_key"`
}

// BlockConfigField is the declarative description of one config field of a
// block type (I-3 Block Registry API): the metadata a catalog or properties
// form needs. The ValidateConfig closure remains the SINGLE enforcement —
// this description mirrors the ratified contract for clients and must not
// diverge from it (registry metadata tests pin the mirror).
type BlockConfigField struct {
	Name           string   `json:"name"`
	Type           string   `json:"type"` // string | number | boolean | json | any
	Required       bool     `json:"required"`
	BindingAllowed bool     `json:"binding_allowed"` // a string value may hold {{...}} references
	AllowedValues  []string `json:"allowed_values,omitempty"`
	Pattern        string   `json:"pattern,omitempty"`
	DescriptionKey string   `json:"description_key,omitempty"`
}

// BlockType is one registry contract (ADR 029 D-7). Handlers are pure Go —
// no shell, no eval, no dynamic code, no plugin runtime.
type BlockType struct {
	TypeID       string
	Category     string
	Display      BlockDisplay
	OutputFields []SchemaField
	Permissions  []string

	// Declarative metadata for the Block Registry API (I-3, owner task §5):
	// the REST surface serializes these fields and NEVER duplicates them.
	// ConfigFields describes the config surface (a nil slice means the type
	// accepts only an empty/absent config); ConfigExactlyOneOf lists the
	// mutually exclusive key groups ValidateConfig enforces; Ports are the
	// named output ports (empty means the block has one implicit default
	// port).
	ConfigFields       []BlockConfigField
	ConfigExactlyOneOf [][]string
	Ports              []string

	// ValidateConfig performs the per-type structural validation of
	// blocks[].config (JSON object or absent). Rejections are bounded
	// reason strings prefixed with `invalid_block_config`.
	ValidateConfig func(raw json.RawMessage) error

	// Execute runs the block against its resolved config and the run
	// context. The returned map is the block's output; an error is a
	// bounded reason token (first space- or colon-delimited word convention
	// is NOT used — the engine records the full bounded message).
	Execute func(ctx context.Context, bc *BlockContext) (map[string]any, error)
}

// BlockContext is everything one block execution may see: its RESOLVED
// config (bindings already applied by the engine), the run's value spaces,
// and the delegation/read seams. It never sees the repository, the
// Supervisor or any lifecycle internals (D-2/D-9).
type BlockContext struct {
	RunID         string
	InstructionID string
	BlockID       string
	Config        map[string]any
	Inputs        map[string]any
	Vars          map[string]any
	Commands      CommandDelegate
	Instances     InstanceReader
	Pipelines     PipelineReader
	Resources     ResourceReader
}

// Registry is the single source of the supported-block contracts
// (ADR 029 D-7): adding a block type means registering a BlockType, never
// rewriting the engine. Registration is immutable after use.
type Registry struct {
	mu    sync.RWMutex
	types map[string]*BlockType
}

// NewRegistry builds an empty registry.
func NewRegistry() *Registry {
	return &Registry{types: map[string]*BlockType{}}
}

// Register adds one block type. Empty or duplicate TypeIDs and nil
// ValidateConfig/Execute are registration errors (fail fast at wiring).
func (r *Registry) Register(bt *BlockType) error {
	if bt == nil || bt.TypeID == "" {
		return errors.New("block type and TypeID are required")
	}
	if bt.ValidateConfig == nil || bt.Execute == nil {
		return fmt.Errorf("block type %s: ValidateConfig and Execute are required", bt.TypeID)
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, dup := r.types[bt.TypeID]; dup {
		return fmt.Errorf("duplicate block type: %s", bt.TypeID)
	}
	cp := *bt
	r.types[bt.TypeID] = &cp
	return nil
}

// Lookup returns the registered type or false.
func (r *Registry) Lookup(typeID string) (*BlockType, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	bt, ok := r.types[typeID]
	return bt, ok
}

// TypeIDs returns all registered type IDs, sorted (deterministic iteration).
func (r *Registry) TypeIDs() []string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	ids := make([]string, 0, len(r.types))
	for id := range r.types {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	return ids
}

// MVPRegistry builds the closed ADR 029 D-8 MVP set — exactly the eight
// ratified types and nothing else.
func MVPRegistry() (*Registry, error) {
	r := NewRegistry()
	for _, bt := range []*BlockType{
		inputBlockType(),
		commandRunSavedBlockType(),
		commandDispatchBlockType(),
		queryInstancesBlockType(),
		queryResourcesBlockType(),
		logicConditionBlockType(),
		logicSetVariableBlockType(),
		outputBlockType(),
	} {
		if err := r.Register(bt); err != nil {
			return nil, err
		}
	}
	return r, nil
}

// ── config decoding helpers (bounded reasons, strict key sets) ───────────

// decodeConfigObject decodes a block config: nil/absent decodes to an empty
// map; anything that is not a JSON object is rejected.
func decodeConfigObject(raw json.RawMessage) (map[string]any, error) {
	if len(raw) == 0 {
		return map[string]any{}, nil
	}
	var v any
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil, fmt.Errorf("invalid_block_config: config is not valid JSON")
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("invalid_block_config: config must be a JSON object")
	}
	return m, nil
}

// requireExactKeys rejects unknown config keys (the closed per-type key set
// keeps the declarative surface bounded and typo-resistant).
func requireExactKeys(cfg map[string]any, keys ...string) error {
	allowed := map[string]bool{}
	for _, k := range keys {
		allowed[k] = true
	}
	for k := range cfg {
		if !allowed[k] {
			return fmt.Errorf("invalid_block_config: unknown key %q", k)
		}
	}
	return nil
}

func requireNonEmptyString(cfg map[string]any, key string) (string, error) {
	v, ok := cfg[key]
	if !ok {
		return "", fmt.Errorf("invalid_block_config: missing required key %q", key)
	}
	s, ok := v.(string)
	if !ok || s == "" {
		return "", fmt.Errorf("invalid_block_config: %q must be a non-empty string", key)
	}
	return s, nil
}

// ── 1. goalm.input ───────────────────────────────────────────────────────

func inputBlockType() *BlockType {
	return &BlockType{
		TypeID:       domain.BlockTypeInput,
		Category:     CategoryInput,
		Display:      BlockDisplay{"blocks.input.category", "blocks.input.name", "blocks.input.description"},
		OutputFields: []SchemaField{{Name: "values", Type: "json"}},
		ValidateConfig: func(raw json.RawMessage) error {
			cfg, err := decodeConfigObject(raw)
			if err != nil {
				return err
			}
			return requireExactKeys(cfg)
		},
		Execute: func(_ context.Context, bc *BlockContext) (map[string]any, error) {
			// The instruction's declared input parameters as the starting
			// context (D-8): the block materialises them as a recorded step;
			// direct references keep using {{inputs.<name>}}.
			return map[string]any{"values": bc.Inputs}, nil
		},
	}
}

// ── 2. goalm.command.run_saved ───────────────────────────────────────────

func commandRunSavedBlockType() *BlockType {
	return &BlockType{
		TypeID:       domain.BlockTypeCommandRunSaved,
		Category:     CategoryCommand,
		Display:      BlockDisplay{"blocks.command.run_saved.category", "blocks.command.run_saved.name", "blocks.command.run_saved.description"},
		OutputFields: []SchemaField{{Name: "accepted", Type: "boolean"}, {Name: "command", Type: "string"}, {Name: "target_id", Type: "string"}, {Name: "status", Type: "string"}},
		Permissions:  []string{PermCommandsExecute},
		ConfigFields: []BlockConfigField{
			{Name: "command_id", Type: "string", Required: true, BindingAllowed: true},
		},
		ValidateConfig: func(raw json.RawMessage) error {
			cfg, err := decodeConfigObject(raw)
			if err != nil {
				return err
			}
			if err := requireExactKeys(cfg, "command_id"); err != nil {
				return err
			}
			_, err = requireNonEmptyString(cfg, "command_id")
			return err
		},
		Execute: func(ctx context.Context, bc *BlockContext) (map[string]any, error) {
			commandID, ok := cfgString(bc.Config, "command_id")
			if !ok || commandID == "" {
				return nil, errors.New("invalid_block_config: command_id must resolve to a non-empty string")
			}
			if bc.Commands == nil {
				return nil, errors.New("commands_unavailable: no command delegate wired")
			}
			out, err := bc.Commands.ExecuteSavedCommand(ctx, commandID)
			if err != nil {
				return nil, errors.New("command_execution_failed")
			}
			if !out.Accepted {
				return nil, errors.New(out.ErrReason)
			}
			return map[string]any{
				"accepted":  true,
				"command":   out.Command,
				"target_id": out.TargetID,
				"status":    out.Status,
			}, nil
		},
	}
}

// ── 3. goalm.command.dispatch ────────────────────────────────────────────

// dispatchTokens is the closed direct-dispatch vocabulary for COMMAND
// blocks (ADR 029 D-8 / Q-6): exactly the six model/pipeline lifecycle
// tokens. instance.* stays available through the commands surface but is
// NOT dispatchable from an Instruction.
var dispatchTokens = map[string]bool{
	"model.start":      true,
	"model.stop":       true,
	"model.restart":    true,
	"pipeline.start":   true,
	"pipeline.stop":    true,
	"pipeline.restart": true,
}

func commandDispatchBlockType() *BlockType {
	return &BlockType{
		TypeID:       domain.BlockTypeCommandDispatch,
		Category:     CategoryCommand,
		Display:      BlockDisplay{"blocks.command.dispatch.category", "blocks.command.dispatch.name", "blocks.command.dispatch.description"},
		OutputFields: []SchemaField{{Name: "accepted", Type: "boolean"}, {Name: "command", Type: "string"}, {Name: "target_id", Type: "string"}, {Name: "status", Type: "string"}},
		Permissions:  []string{PermCommandsExecute},
		ConfigFields: []BlockConfigField{
			// command is checked against the closed token set at DEFINITION
			// time, so a reference would never resolve — bindings are not
			// allowed on it; target_id is a plain runtime string.
			{Name: "command", Type: "string", Required: true, BindingAllowed: false, AllowedValues: []string{
				"model.restart", "model.start", "model.stop",
				"pipeline.restart", "pipeline.start", "pipeline.stop",
			}},
			{Name: "target_id", Type: "string", Required: true, BindingAllowed: true},
		},
		ValidateConfig: func(raw json.RawMessage) error {
			cfg, err := decodeConfigObject(raw)
			if err != nil {
				return err
			}
			if err := requireExactKeys(cfg, "command", "target_id"); err != nil {
				return err
			}
			token, err := requireNonEmptyString(cfg, "command")
			if err != nil {
				return err
			}
			if !dispatchTokens[token] {
				return fmt.Errorf("invalid_block_config: %q is not a closed dispatch token", token)
			}
			_, err = requireNonEmptyString(cfg, "target_id")
			return err
		},
		Execute: func(ctx context.Context, bc *BlockContext) (map[string]any, error) {
			token, tokOK := cfgString(bc.Config, "command")
			targetID, tgtOK := cfgString(bc.Config, "target_id")
			if !tokOK || !dispatchTokens[token] || !tgtOK || targetID == "" {
				return nil, errors.New("invalid_block_config: command/target_id must resolve to valid non-empty strings")
			}
			if bc.Commands == nil {
				return nil, errors.New("commands_unavailable: no command delegate wired")
			}
			out, err := bc.Commands.Dispatch(ctx, CommandDispatchRequest{Token: token, TargetID: targetID})
			if err != nil {
				return nil, errors.New("command_execution_failed")
			}
			if !out.Accepted {
				return nil, errors.New(out.ErrReason)
			}
			return map[string]any{
				"accepted":  true,
				"command":   out.Command,
				"target_id": out.TargetID,
				"status":    out.Status,
			}, nil
		},
	}
}

func cfgString(cfg map[string]any, key string) (string, bool) {
	s, ok := cfg[key].(string)
	return s, ok
}

// ── 4. goalm.query.instances ─────────────────────────────────────────────

func queryInstancesBlockType() *BlockType {
	return &BlockType{
		TypeID:       domain.BlockTypeQueryInstances,
		Category:     CategoryQuery,
		Display:      BlockDisplay{"blocks.query.instances.category", "blocks.query.instances.name", "blocks.query.instances.description"},
		OutputFields: []SchemaField{{Name: "count", Type: "number"}, {Name: "instances", Type: "json"}},
		ConfigFields: []BlockConfigField{
			{Name: "model_id", Type: "string", Required: false, BindingAllowed: true},
			{Name: "pipeline_id", Type: "string", Required: false, BindingAllowed: true},
		},
		ConfigExactlyOneOf: [][]string{{"model_id", "pipeline_id"}},
		ValidateConfig: func(raw json.RawMessage) error {
			cfg, err := decodeConfigObject(raw)
			if err != nil {
				return err
			}
			if err := requireExactKeys(cfg, "model_id", "pipeline_id"); err != nil {
				return err
			}
			_, hasModel := cfg["model_id"]
			_, hasPipeline := cfg["pipeline_id"]
			if hasModel == hasPipeline {
				return errors.New("invalid_block_config: exactly one of model_id / pipeline_id is required")
			}
			if hasModel {
				if _, err := requireNonEmptyString(cfg, "model_id"); err != nil {
					return err
				}
			} else if _, err := requireNonEmptyString(cfg, "pipeline_id"); err != nil {
				return err
			}
			return nil
		},
		Execute: func(ctx context.Context, bc *BlockContext) (map[string]any, error) {
			if bc.Instances == nil {
				return nil, errors.New("instances_unavailable: no instance reader wired")
			}
			instances, err := bc.Instances.ListInstances(ctx)
			if err != nil {
				return nil, errors.New("instances_unavailable")
			}
			// Exactly one filter key; a resolved value that is not a
			// non-empty string is a bounded error, never a silent "no
			// filter" fallback (that would widen the result set).
			modelRaw, hasModel := bc.Config["model_id"]
			pipelineRaw, hasPipeline := bc.Config["pipeline_id"]
			if hasModel == hasPipeline {
				return nil, errors.New("invalid_block_config: exactly one of model_id / pipeline_id is required")
			}
			modelFilter := map[string]bool{}
			if hasModel {
				id, ok := modelRaw.(string)
				if !ok || id == "" {
					return nil, errors.New("invalid_block_config: model_id must resolve to a non-empty string")
				}
				modelFilter[id] = true
			} else {
				id, ok := pipelineRaw.(string)
				if !ok || id == "" {
					return nil, errors.New("invalid_block_config: pipeline_id must resolve to a non-empty string")
				}
				if bc.Pipelines == nil {
					return nil, errors.New("target_missing: pipeline reader not wired")
				}
				p, err := bc.Pipelines.GetPipeline(id)
				if err != nil || p == nil {
					return nil, errors.New("target_missing")
				}
				for _, m := range p.Models {
					modelFilter[m.ModelID] = true
				}
			}
			// Whitelisted projection ONLY (ADR 029 clarification E / owner
			// task §8): id, model_id and state — never executable paths,
			// arguments, environment values or any other sensitive field.
			list := []any{}
			for _, inst := range instances {
				if inst == nil {
					continue
				}
				if !modelFilter[inst.ModelID] {
					continue
				}
				list = append(list, map[string]any{
					"id":       string(inst.ID),
					"model_id": inst.ModelID,
					"state":    string(inst.State),
				})
			}
			return map[string]any{"count": len(list), "instances": list}, nil
		},
	}
}

// ── 5. goalm.query.resources ─────────────────────────────────────────────

func readingProjection(r resource.Reading) map[string]any {
	out := map[string]any{
		"unit":       r.Unit,
		"provenance": r.Provenance,
	}
	if r.Value != nil {
		out["value"] = *r.Value
	} else {
		// unavailable stays unavailable (JSON null) — never a fabricated 0
		// (the resource.Reading contract, ADR 026 D-6).
		out["value"] = nil
	}
	if r.Reason != "" {
		out["reason"] = r.Reason
	}
	return out
}

func queryResourcesBlockType() *BlockType {
	return &BlockType{
		TypeID:       domain.BlockTypeQueryResources,
		Category:     CategoryQuery,
		Display:      BlockDisplay{"blocks.query.resources.category", "blocks.query.resources.name", "blocks.query.resources.description"},
		OutputFields: []SchemaField{{Name: "state", Type: "string"}, {Name: "summary", Type: "json"}},
		ValidateConfig: func(raw json.RawMessage) error {
			cfg, err := decodeConfigObject(raw)
			if err != nil {
				return err
			}
			return requireExactKeys(cfg)
		},
		Execute: func(ctx context.Context, bc *BlockContext) (map[string]any, error) {
			if bc.Resources == nil {
				return nil, errors.New("resources_unavailable: no resource reader wired")
			}
			report, err := bc.Resources.Report(ctx)
			if err != nil {
				return nil, errors.New("resources_unavailable")
			}
			return map[string]any{
				"state":   string(report.State),
				"summary": projectResourceReport(report),
			}, nil
		},
	}
}

// projectResourceReport compacts the published report to the safe summary
// the instruction result may carry: state, sampled_at, system RAM/CPU
// readings, per-device readings and bounded provider errors. Process RSS
// attribution and GPU↔process association are deliberately EXCLUDED (owner
// task §8: no dubious attribution is computed or re-published here), and no
// field ever carries secrets.
func projectResourceReport(report resource.ResourceReport) map[string]any {
	summary := map[string]any{}
	if report.System != nil {
		ram := map[string]any{
			"total":     readingProjection(report.System.RAM.Total),
			"available": readingProjection(report.System.RAM.Available),
			"used":      readingProjection(report.System.RAM.Used),
		}
		cpu := map[string]any{
			"logical_cores": readingProjection(report.System.CPU.LogicalCores),
			"utilization":   readingProjection(report.System.CPU.Utilization),
		}
		summary["system"] = map[string]any{"ram": ram, "cpu": cpu}
	}
	devices := []any{}
	for _, d := range report.Devices {
		resources := map[string]any{}
		keys := make([]resource.ResourceType, 0, len(d.Resources))
		for k := range d.Resources {
			keys = append(keys, k)
		}
		sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
		for _, k := range keys {
			resources[string(k)] = readingProjection(d.Resources[k])
		}
		devices = append(devices, map[string]any{
			"device_id":    d.DeviceID,
			"vendor":       string(d.Vendor),
			"name":         d.Name,
			"memory_class": string(d.MemoryClass),
			"resources":    resources,
		})
	}
	summary["devices"] = devices
	errs := []any{}
	for _, e := range report.Errors {
		errs = append(errs, map[string]any{
			"provider": e.Provider,
			"state":    string(e.State),
			"reason":   e.Reason,
		})
	}
	summary["errors"] = errs
	return summary
}

// ── 6. goalm.logic.condition ─────────────────────────────────────────────

// conditionOps is the closed, strictly typed comparison vocabulary — a
// bounded declarative form, never an expression language (clarification E).
var conditionOps = map[string]bool{
	"eq": true, "ne": true, "lt": true, "le": true, "gt": true, "ge": true,
}

func logicConditionBlockType() *BlockType {
	return &BlockType{
		TypeID:       domain.BlockTypeLogicCondition,
		Category:     CategoryLogic,
		Display:      BlockDisplay{"blocks.logic.condition.category", "blocks.logic.condition.name", "blocks.logic.condition.description"},
		OutputFields: []SchemaField{{Name: "value", Type: "boolean"}},
		ConfigFields: []BlockConfigField{
			{Name: "op", Type: "string", Required: true, BindingAllowed: false, AllowedValues: []string{
				"eq", "ge", "gt", "le", "lt", "ne",
			}},
			{Name: "left", Type: "json", Required: true, BindingAllowed: true},
			{Name: "right", Type: "json", Required: true, BindingAllowed: true},
		},
		Ports: []string{domain.BlockPortTrue, domain.BlockPortFalse},
		ValidateConfig: func(raw json.RawMessage) error {
			cfg, err := decodeConfigObject(raw)
			if err != nil {
				return err
			}
			if err := requireExactKeys(cfg, "op", "left", "right"); err != nil {
				return err
			}
			op, err := requireNonEmptyString(cfg, "op")
			if err != nil {
				return err
			}
			if !conditionOps[op] {
				return fmt.Errorf("invalid_block_config: unknown comparison op %q", op)
			}
			if _, ok := cfg["left"]; !ok {
				return errors.New("invalid_block_config: missing required key \"left\"")
			}
			if _, ok := cfg["right"]; !ok {
				return errors.New("invalid_block_config: missing required key \"right\"")
			}
			return nil
		},
		Execute: func(_ context.Context, bc *BlockContext) (map[string]any, error) {
			op, _ := cfgString(bc.Config, "op")
			lv := normalizeNumber(bc.Config["left"])
			rv := normalizeNumber(bc.Config["right"])
			result, err := compareValues(op, lv, rv)
			if err != nil {
				return nil, err
			}
			return map[string]any{"value": result}, nil
		},
	}
}

// compareValues applies the closed comparison vocabulary with strict types:
// eq/ne accept any pair; lt/le/gt/ge accept number/number and string/string
// only. Booleans and structured values with ordering ops are rejected —
// ordering a bool or an object has no ratified meaning.
func compareValues(op string, lv, rv any) (bool, error) {
	invalid := fmt.Errorf("invalid_comparison: %s", op)
	switch op {
	case "eq":
		return reflect.DeepEqual(lv, rv), nil
	case "ne":
		return !reflect.DeepEqual(lv, rv), nil
	case "lt", "le", "gt", "ge":
	default:
		return false, invalid
	}
	cmp, err := orderedCompare(lv, rv)
	if err != nil {
		return false, err
	}
	switch op {
	case "lt":
		return cmp < 0, nil
	case "le":
		return cmp <= 0, nil
	case "gt":
		return cmp > 0, nil
	case "ge":
		return cmp >= 0, nil
	}
	return false, invalid
}

func orderedCompare(lv, rv any) (int, error) {
	ln, lok := lv.(float64)
	rn, rok := rv.(float64)
	if lok && rok {
		switch {
		case ln < rn:
			return -1, nil
		case ln > rn:
			return 1, nil
		default:
			return 0, nil
		}
	}
	ls, lsok := lv.(string)
	rs, rsok := rv.(string)
	if lsok && rsok {
		return strings.Compare(ls, rs), nil
	}
	return 0, fmt.Errorf("invalid_comparison: ordering requires number/number or string/string")
}

func normalizeNumber(v any) any {
	switch n := v.(type) {
	case int:
		return float64(n)
	case int64:
		return float64(n)
	case float32:
		return float64(n)
	case json.Number:
		if f, err := n.Float64(); err == nil {
			return f
		}
	}
	return v
}

// ── 7. goalm.logic.set_variable ──────────────────────────────────────────

func logicSetVariableBlockType() *BlockType {
	return &BlockType{
		TypeID:       domain.BlockTypeLogicSetVar,
		Category:     CategoryLogic,
		Display:      BlockDisplay{"blocks.logic.set_variable.category", "blocks.logic.set_variable.name", "blocks.logic.set_variable.description"},
		OutputFields: []SchemaField{{Name: "name", Type: "string"}, {Name: "value", Type: "json"}},
		ConfigFields: []BlockConfigField{
			// name is pattern-checked at DEFINITION time — bindings are not
			// allowed on it; value is resolved at run time.
			{Name: "name", Type: "string", Required: true, BindingAllowed: false, Pattern: `^[a-z_][a-z0-9_]{0,63}$`},
			{Name: "value", Type: "json", Required: true, BindingAllowed: true},
		},
		ValidateConfig: func(raw json.RawMessage) error {
			cfg, err := decodeConfigObject(raw)
			if err != nil {
				return err
			}
			if err := requireExactKeys(cfg, "name", "value"); err != nil {
				return err
			}
			name, err := requireNonEmptyString(cfg, "name")
			if err != nil {
				return err
			}
			if !domain.IsValidInstructionField(name) {
				return fmt.Errorf("invalid_block_config: %q is not a valid variable name", name)
			}
			if _, ok := cfg["value"]; !ok {
				return errors.New("invalid_block_config: missing required key \"value\"")
			}
			return nil
		},
		Execute: func(_ context.Context, bc *BlockContext) (map[string]any, error) {
			name, ok := cfgString(bc.Config, "name")
			if !ok || name == "" || !domain.IsValidInstructionField(name) {
				return nil, errors.New("invalid_block_config: name must resolve to a valid variable name")
			}
			value, has := bc.Config["value"]
			if !has {
				return nil, errors.New("invalid_block_config: missing required key \"value\"")
			}
			bc.Vars[name] = value
			return map[string]any{"name": name, "value": value}, nil
		},
	}
}

// ── 8. goalm.output ──────────────────────────────────────────────────────

func outputBlockType() *BlockType {
	return &BlockType{
		TypeID:       domain.BlockTypeOutput,
		Category:     CategoryOutput,
		Display:      BlockDisplay{"blocks.output.category", "blocks.output.name", "blocks.output.description"},
		OutputFields: []SchemaField{{Name: "result", Type: "json"}},
		ConfigFields: []BlockConfigField{
			// fields is 1..InstructionMaxOutputs of {name, source}; each
			// source value accepts {{...}} references (resolved at run time).
			{Name: "fields", Type: "json", Required: true, BindingAllowed: true},
		},
		ValidateConfig: func(raw json.RawMessage) error {
			cfg, err := decodeConfigObject(raw)
			if err != nil {
				return err
			}
			if err := requireExactKeys(cfg, "fields"); err != nil {
				return err
			}
			items, ok := cfg["fields"].([]any)
			if !ok {
				return errors.New("invalid_block_config: \"fields\" must be an array")
			}
			if len(items) == 0 || len(items) > domain.InstructionMaxOutputs {
				return fmt.Errorf("invalid_block_config: fields count %d out of range 1..%d", len(items), domain.InstructionMaxOutputs)
			}
			seen := map[string]bool{}
			for _, item := range items {
				f, ok := item.(map[string]any)
				if !ok {
					return errors.New("invalid_block_config: each field must be an object")
				}
				if err := requireExactKeys(f, "name", "source"); err != nil {
					return err
				}
				name, err := requireNonEmptyString(f, "name")
				if err != nil {
					return err
				}
				if !domain.IsValidInstructionField(name) {
					return fmt.Errorf("invalid_block_config: %q is not a valid field name", name)
				}
				if seen[name] {
					return fmt.Errorf("invalid_block_config: duplicate field %q", name)
				}
				seen[name] = true
				if _, ok := f["source"]; !ok {
					return fmt.Errorf("invalid_block_config: field %q is missing \"source\"", name)
				}
			}
			return nil
		},
		Execute: func(_ context.Context, bc *BlockContext) (map[string]any, error) {
			items, _ := bc.Config["fields"].([]any)
			result := map[string]any{}
			for _, item := range items {
				f, ok := item.(map[string]any)
				if !ok {
					return nil, errors.New("invalid_block_config: each field must be an object")
				}
				name, _ := cfgString(f, "name")
				result[name] = f["source"]
			}
			return map[string]any{"result": result}, nil
		},
	}
}
