package instructions

import (
	"strings"
	"testing"

	"github.com/dsdred/goal/internal/domain"
)

func TestValidateAgainstRegistry_AcceptsValid(t *testing.T) {
	reg, _ := MVPRegistry()
	def := buildInstruction("i1", "valid_def",
		[]domain.InstructionBlock{
			block("in1", domain.BlockTypeInput, nil),
			block("q1", domain.BlockTypeQueryInstances, map[string]any{"model_id": "{{inputs.model_id}}"}),
			block("setv", domain.BlockTypeLogicSetVar, map[string]any{"name": "count_seen", "value": "{{blocks.q1.output.count}}"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "summary", "source": "{{blocks.q1.output.instances}}"},
				map[string]any{"name": "count", "source": "{{vars.count_seen}}"},
			}}),
		},
		[]domain.InstructionEdge{
			edge("in1", "q1"),
			edge("q1", "setv"),
			edge("setv", "out1"),
		},
	)
	def.Inputs = []domain.InstructionInput{{Name: "model_id", Type: domain.InstructionInputTypeString, Required: true}}
	if err := domain.ValidateInstruction(def); err != nil {
		t.Fatalf("fixture must be structurally valid: %v", err)
	}
	if err := ValidateAgainstRegistry(def, reg); err != nil {
		t.Fatalf("valid definition rejected: %v", err)
	}
}

func TestValidateAgainstRegistry_Rejections(t *testing.T) {
	reg, _ := MVPRegistry()

	base := func() *domain.InstructionEntry {
		return buildInstruction("i1", "reject_case",
			[]domain.InstructionBlock{
				block("in1", domain.BlockTypeInput, nil),
				block("q1", domain.BlockTypeQueryResources, nil),
				block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
					map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
				}}),
			},
			[]domain.InstructionEdge{edge("in1", "q1"), edge("q1", "out1")},
		)
	}

	cases := []struct {
		name   string
		mutate func(e *domain.InstructionEntry)
		want   string
	}{
		{"unregistered type", func(e *domain.InstructionEntry) {
			// A registry that does not know query.resources rejects it.
			e.Blocks[1].Type = domain.BlockTypeQueryResources
		}, "unknown_block_type"},
		{"config violation propagates with block id", func(e *domain.InstructionEntry) {
			e.Blocks[2].Config = cfgRaw(map[string]any{"fields": []any{}})
		}, "invalid_block_config"},
		{"undeclared input reference", func(e *domain.InstructionEntry) {
			e.Blocks[1].Type = domain.BlockTypeQueryInstances
			e.Blocks[1].Config = cfgRaw(map[string]any{"model_id": "{{inputs.nope}}"})
		}, "unresolved_reference"},
		{"unknown output field reference", func(e *domain.InstructionEntry) {
			e.Blocks[2].Config = cfgRaw(map[string]any{"fields": []any{
				map[string]any{"name": "x", "source": "{{blocks.q1.output.nope}}"},
			}})
		}, "unresolved_reference"},
		{"forward reference", func(e *domain.InstructionEntry) {
			// q1 (earlier) references out1 (later) — never resolvable. The
			// config key stays inside q1's closed key set so the reference
			// walk, not the config check, produces the reason.
			e.Blocks[1].Type = domain.BlockTypeQueryInstances
			e.Blocks[1].Config = cfgRaw(map[string]any{"model_id": "{{blocks.out1.output.result}}"})
		}, "unresolved_reference"},
		{"self reference", func(e *domain.InstructionEntry) {
			e.Blocks[1].Type = domain.BlockTypeQueryInstances
			e.Blocks[1].Config = cfgRaw(map[string]any{"model_id": "{{blocks.q1.output.state}}"})
		}, "unresolved_reference"},
		{"variable set by a later block", func(e *domain.InstructionEntry) {
			e.Blocks = append(e.Blocks, block("late", domain.BlockTypeLogicSetVar, map[string]any{"name": "v", "value": 1}))
			e.Edges = append(e.Edges, edge("out1", "late"))
			e.Blocks[1].Type = domain.BlockTypeQueryInstances
			e.Blocks[1].Config = cfgRaw(map[string]any{"model_id": "{{vars.v}}"})
		}, "unresolved_reference"},
	}
	for _, c := range cases {
		e := base()
		c.mutate(e)
		err := ValidateAgainstRegistry(e, reg)
		if c.want == "unknown_block_type" {
			// Special case: needs a registry without the type.
			partial := NewRegistry()
			_ = partial.Register(blockTypeFor(domain.BlockTypeInput))
			_ = partial.Register(blockTypeFor(domain.BlockTypeOutput))
			err = ValidateAgainstRegistry(e, partial)
		}
		if err == nil || !strings.HasPrefix(err.Error(), c.want) {
			t.Fatalf("%s: want %q, got %v", c.name, c.want, err)
		}
		if c.name == "config violation propagates with block id" && !strings.Contains(err.Error(), "out1") {
			t.Fatalf("config rejection must name the block, got %v", err)
		}
	}
}

func blockTypeFor(typeID string) *BlockType {
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(typeID)
	return bt
}

func TestValidateAgainstRegistry_NilRegistry(t *testing.T) {
	def := buildInstruction("i1", "x", []domain.InstructionBlock{block("in1", domain.BlockTypeInput, nil)}, nil)
	if err := ValidateAgainstRegistry(def, nil); err == nil || !strings.HasPrefix(err.Error(), "block_registry_not_wired") {
		t.Fatalf("nil registry must be bounded, got %v", err)
	}
}

func TestTopoOrder_DeterministicTieBreak(t *testing.T) {
	blocks := []domain.InstructionBlock{
		block("b", domain.BlockTypeInput, nil),
		block("a", domain.BlockTypeInput, nil),
		block("c", domain.BlockTypeInput, nil),
	}
	// No edges: declaration order is the execution order (deterministic).
	order, err := topoOrder(blocks, nil)
	if err != nil {
		t.Fatalf("topoOrder: %v", err)
	}
	want := []string{"b", "a", "c"}
	for i := range want {
		if order[i] != want[i] {
			t.Fatalf("order = %v, want %v", order, want)
		}
	}
	// With an edge a->c, a must precede c.
	order, err = topoOrder(blocks, []domain.InstructionEdge{edge("a", "c")})
	if err != nil {
		t.Fatalf("topoOrder: %v", err)
	}
	posA, posC := -1, -1
	for i, id := range order {
		if id == "a" {
			posA = i
		}
		if id == "c" {
			posC = i
		}
	}
	if posA >= posC {
		t.Fatalf("edge a->c must order a before c: %v", order)
	}
	// Cycle detection.
	if _, err := topoOrder(blocks, []domain.InstructionEdge{edge("a", "b"), edge("b", "a")}); err == nil ||
		!strings.HasPrefix(err.Error(), "cycle_detected") {
		t.Fatalf("cycle must be rejected, got %v", err)
	}
}
