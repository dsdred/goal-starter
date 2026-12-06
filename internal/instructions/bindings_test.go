package instructions

import (
	"strings"
	"testing"
)

func TestParseRef(t *testing.T) {
	cases := []struct {
		in   string
		ns   string
		path string
		ok   bool
	}{
		{"{{inputs.model_id}}", "inputs", "model_id", true},
		{"{{vars.threshold}}", "vars", "threshold", true},
		{"{{blocks.q1.output.state}}", "blocks", "q1.output.state", true},
		{"plain", "", "", false},
		{"{{inputs.a}} trailing", "", "", false},
		{"{{unknown.x}}", "", "", false},
		{"{{inputs.}}", "", "", false}, // empty path is not reference-shaped: a literal
		{"{{", "", "", false},
		{"prefix {{inputs.a}}", "", "", false},
	}
	for _, c := range cases {
		ns, path, ok := parseRef(c.in)
		if ok != c.ok || (ok && (ns != c.ns || path != c.path)) {
			t.Fatalf("parseRef(%q) = %q,%q,%v; want %q,%q,%v", c.in, ns, path, ok, c.ns, c.path, c.ok)
		}
	}
}

func TestResolveConfig(t *testing.T) {
	bc := &BindContext{
		Inputs: map[string]any{"model_id": "m-1", "count": float64(3)},
		Outputs: map[string]map[string]any{
			"q1": {"state": "ok", "count": float64(2)},
		},
		Vars: map[string]any{"threshold": float64(42)},
	}
	cfg := map[string]any{
		"literal":  "plain",
		"target":   "{{inputs.model_id}}",
		"nested":   map[string]any{"deep": "{{blocks.q1.output.state}}"},
		"list":     []any{"{{vars.threshold}}", "{{inputs.count}}", "x"},
		"passthru": float64(7),
	}
	got, err := ResolveConfig(cfg, bc)
	if err != nil {
		t.Fatalf("ResolveConfig: %v", err)
	}
	if got["target"] != "m-1" || got["passthru"] != float64(7) {
		t.Fatalf("unexpected resolution: %v", got)
	}
	if got["nested"].(map[string]any)["deep"] != "ok" {
		t.Fatalf("nested resolution failed: %v", got["nested"])
	}
	list := got["list"].([]any)
	if list[0] != float64(42) || list[1] != float64(3) || list[2] != "x" {
		t.Fatalf("list resolution failed: %v", list)
	}
}

func TestResolveConfig_UnresolvedIsNeverSilentNull(t *testing.T) {
	bc := &BindContext{
		Inputs:  map[string]any{},
		Outputs: map[string]map[string]any{},
		Vars:    map[string]any{},
	}
	// A reference to a block that has not executed (skipped or pending) is
	// unresolved_reference, never null (clarification B-8).
	_, err := ResolveConfig(map[string]any{"x": "{{blocks.q1.output.state}}"}, bc)
	if err == nil || !strings.HasPrefix(err.Error(), "unresolved_reference") {
		t.Fatalf("missing block output must be unresolved_reference, got %v", err)
	}
	_, err = ResolveConfig(map[string]any{"x": "{{inputs.nope}}"}, bc)
	if err == nil || !strings.HasPrefix(err.Error(), "unresolved_reference") {
		t.Fatalf("missing input must be unresolved_reference, got %v", err)
	}
	_, err = ResolveConfig(map[string]any{"x": "{{vars.nope}}"}, bc)
	if err == nil || !strings.HasPrefix(err.Error(), "unresolved_reference") {
		t.Fatalf("missing var must be unresolved_reference, got %v", err)
	}
	// A well-formed reference to a block that exists but lacks the field.
	bc.Outputs["q1"] = map[string]any{"state": "ok"}
	_, err = ResolveConfig(map[string]any{"x": "{{blocks.q1.output.nope}}"}, bc)
	if err == nil || !strings.HasPrefix(err.Error(), "unresolved_reference") {
		t.Fatalf("missing output field must be unresolved_reference, got %v", err)
	}
	// Malformed blocks path.
	_, err = ResolveConfig(map[string]any{"x": "{{blocks.q1.state}}"}, bc)
	if err == nil || !strings.HasPrefix(err.Error(), "unresolved_reference") {
		t.Fatalf("malformed blocks path must be unresolved_reference, got %v", err)
	}
}

func TestWalkRefs_DeterministicOrder(t *testing.T) {
	cfg := map[string]any{
		"b": "{{inputs.b_ref}}",
		"a": "{{inputs.a_ref}}",
		"c": []any{"{{inputs.c_ref}}"},
	}
	var seen []string
	err := WalkRefs(cfg, func(ns, path string) error {
		seen = append(seen, ns+":"+path)
		return nil
	})
	if err != nil {
		t.Fatalf("WalkRefs: %v", err)
	}
	// Map keys are walked in sorted order: a, b; the slice element after.
	want := []string{"inputs:a_ref", "inputs:b_ref", "inputs:c_ref"}
	if len(seen) != len(want) {
		t.Fatalf("WalkRefs visited %v, want %v", seen, want)
	}
	for i := range want {
		if seen[i] != want[i] {
			t.Fatalf("WalkRefs order = %v, want %v", seen, want)
		}
	}
}
