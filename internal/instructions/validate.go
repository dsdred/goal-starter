package instructions

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/dsdred/goal/internal/domain"
)

// ValidateAgainstRegistry checks one Definition against the Block Registry
// contracts (ADR 029 D-7/D-15) on top of the structural domain validation:
//
//   - every block type must exist in the registry and its config must pass
//     the per-type ValidateConfig (bounded `invalid_block_config` reasons);
//   - every reference-shaped binding string must resolve DEFINITION-TIME:
//     {{inputs.X}} names a declared input; {{blocks.B.output.F}} names an
//     existing block that is strictly EARLIER in the deterministic execution
//     order, and F is one of B type's declared output fields; {{vars.N}}
//     names a variable set by an earlier goalm.logic.set_variable with a
//     literal name. Anything else is the bounded `unresolved_reference`
//     token — never a silent null (clarification B-8).
//
// It is called by the application service on every semantic write (when a
// registry is attached) and again by the engine at admission on the snapshot,
// so a Definition can never execute with an unregistered type or an
// unresolvable binding.

// ValidateAgainstRegistry validates def against reg. def must already have
// passed domain.ValidateInstruction (the reason tokens here are registry-
// scoped extensions of the same bounded vocabulary).
func ValidateAgainstRegistry(def *domain.InstructionEntry, reg *Registry) error {
	if def == nil {
		return errors.New("invalid_definition: entry is nil")
	}
	if reg == nil {
		return errors.New("block_registry_not_wired")
	}
	order, err := topoOrder(def.Blocks, def.Edges)
	if err != nil {
		return err
	}
	topoPos := make(map[string]int, len(order))
	for i, id := range order {
		topoPos[id] = i
	}
	typeByID := make(map[string]string, len(def.Blocks))
	for _, b := range def.Blocks {
		typeByID[b.ID] = b.Type
	}

	declaredInputs := map[string]bool{}
	for _, in := range def.Inputs {
		declaredInputs[in.Name] = true
	}
	// Variable names must be literals (the set_variable config validation
	// rejects reference-shaped names), so the statically known set is exact
	// for earlier blocks; a skipped-branch set is still caught at run time.
	varsByPos := varsKnownSet(def.Blocks, typeByID, topoPos)

	for _, block := range def.Blocks {
		bt, ok := reg.Lookup(block.Type)
		if !ok {
			return fmt.Errorf("unknown_block_type: %q is not registered", block.Type)
		}
		if err := bt.ValidateConfig(block.Config); err != nil {
			return fmt.Errorf("%w (block %q)", err, block.ID)
		}
		var cfg any
		if len(block.Config) > 0 {
			if err := json.Unmarshal(block.Config, &cfg); err != nil {
				return fmt.Errorf("invalid_block_config (block %q): config is not valid JSON", block.ID)
			}
		}
		pos := topoPos[block.ID]
		err := WalkRefs(cfg, func(ns, path string) error {
			switch ns {
			case "inputs":
				if strings.Contains(path, ".") || !declaredInputs[path] {
					return fmt.Errorf("unresolved_reference: {{inputs.%s}} (block %q) is not a declared input", path, block.ID)
				}
			case "vars":
				if strings.Contains(path, ".") || !varsByPos[pos][path] {
					return fmt.Errorf("unresolved_reference: {{vars.%s}} (block %q) is not set by any earlier set_variable block", path, block.ID)
				}
			case "blocks":
				seg := strings.Split(path, ".")
				if len(seg) != 3 || seg[1] != "output" {
					return fmt.Errorf("unresolved_reference: {{blocks.%s}} (block %q) is not a block output reference", path, block.ID)
				}
				refID, refField := seg[0], seg[2]
				refPos, exists := topoPos[refID]
				if !exists {
					return fmt.Errorf("unresolved_reference: {{blocks.%s.output.%s}} (block %q) references an unknown block", refID, refField, block.ID)
				}
				if refPos >= pos {
					return fmt.Errorf("unresolved_reference: {{blocks.%s.output.%s}} (block %q) references a block that does not execute before it", refID, refField, block.ID)
				}
				refType := typeByID[refID]
				refBT, ok := reg.Lookup(refType)
				if !ok {
					return fmt.Errorf("unresolved_reference: {{blocks.%s.output.%s}} (block %q) references an unregistered block type", refID, refField, block.ID)
				}
				found := false
				for _, f := range refBT.OutputFields {
					if f.Name == refField {
						found = true
						break
					}
				}
				if !found {
					return fmt.Errorf("unresolved_reference: {{blocks.%s.output.%s}} (block %q) is not an output field of type %s", refID, refField, block.ID, refType)
				}
			}
			return nil
		})
		if err != nil {
			return err
		}
	}
	return nil
}

// varsKnownSet pre-populates, for every topological position, the set of
// variable names set by a set_variable block at an EARLIER position. The
// main loop then adds each set_variable's name as it passes it, so a block at
// position p sees exactly the names of set_variables before p.
func varsKnownSet(blocks []domain.InstructionBlock, typeByID map[string]string, topoPos map[string]int) []map[string]bool {
	byPos := make([]map[string]bool, len(blocks))
	for i := range byPos {
		byPos[i] = map[string]bool{}
	}
	for _, b := range blocks {
		if typeByID[b.ID] != domain.BlockTypeLogicSetVar {
			continue
		}
		name, ok := literalConfigString(b.Config, "name")
		if !ok {
			continue
		}
		for i := topoPos[b.ID] + 1; i < len(byPos); i++ {
			byPos[i][name] = true
		}
	}
	return byPos
}

// literalConfigString extracts a literal string config value; a reference-
// shaped or non-string value is not a literal.
func literalConfigString(raw json.RawMessage, key string) (string, bool) {
	if len(raw) == 0 {
		return "", false
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		return "", false
	}
	s, ok := cfg[key].(string)
	if !ok {
		return "", false
	}
	if _, _, isRef := parseRef(s); isRef {
		return "", false
	}
	return s, true
}

// topoOrder returns the deterministic execution order of the blocks:
// topological (Kahn), with ties broken by the blocks[] declaration index —
// the same order the engine executes in (clarification B-1/B-2: deterministic
// sequential order, no block executed twice).
func topoOrder(blocks []domain.InstructionBlock, edges []domain.InstructionEdge) ([]string, error) {
	indeg := make(map[string]int, len(blocks))
	adj := make(map[string][]string, len(blocks))
	for _, b := range blocks {
		indeg[b.ID] = 0
	}
	for _, e := range edges {
		indeg[e.To]++
		adj[e.From] = append(adj[e.From], e.To)
	}
	order := make([]string, 0, len(blocks))
	emitted := make(map[string]bool, len(blocks))
	for len(order) < len(blocks) {
		progressed := false
		for _, b := range blocks {
			if emitted[b.ID] || indeg[b.ID] != 0 {
				continue
			}
			emitted[b.ID] = true
			order = append(order, b.ID)
			for _, m := range adj[b.ID] {
				indeg[m]--
			}
			progressed = true
		}
		if !progressed {
			return nil, errors.New("cycle_detected: the graph must be acyclic (DAG only)")
		}
	}
	return order, nil
}
