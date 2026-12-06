package instructions

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

// Binding grammar (ADR 029 D-3 / clarification E: fixed, declarative forms
// only — there is no expression language, no eval, no shell, no dynamic
// code). Exactly three reference namespaces exist:
//
//	{{inputs.<name>}}              a declared instruction input
//	{{blocks.<id>.output.<field>}} an output field of an EARLIER block
//	{{vars.<name>}}                a value bound by an earlier set_variable
//
// Any other string is a literal. A string that matches the grammar but does
// not resolve fails with the bounded reason `unresolved_reference` — it is
// never silently null (clarification B-8).

var refPattern = regexp.MustCompile(`^\{\{(inputs|blocks|vars)\.([^{}]+)\}\}$`)

// refNamespace returns the namespace ("inputs"/"blocks"/"vars") and the
// dotted path of a reference-shaped string.
func parseRef(s string) (namespace, path string, ok bool) {
	m := refPattern.FindStringSubmatch(s)
	if m == nil {
		return "", "", false
	}
	return m[1], m[2], true
}

// BindContext carries the resolvable value spaces of one run. Outputs holds
// ONLY successfully executed blocks (a skipped or not-yet-executed block is
// absent — references to it are unresolved_reference, never null).
type BindContext struct {
	Inputs  map[string]any
	Outputs map[string]map[string]any
	Vars    map[string]any
}

// resolveOne resolves a single reference string against the context.
func (bc *BindContext) resolveOne(ns, path string) (any, error) {
	unresolved := fmt.Errorf("unresolved_reference: {{%s.%s}}", ns, path)
	switch ns {
	case "inputs":
		if strings.Contains(path, ".") {
			return nil, unresolved
		}
		v, ok := bc.Inputs[path]
		if !ok {
			return nil, unresolved
		}
		return v, nil
	case "vars":
		if strings.Contains(path, ".") {
			return nil, unresolved
		}
		v, ok := bc.Vars[path]
		if !ok {
			return nil, unresolved
		}
		return v, nil
	case "blocks":
		seg := strings.Split(path, ".")
		if len(seg) != 3 || seg[1] != "output" {
			return nil, unresolved
		}
		out, ok := bc.Outputs[seg[0]]
		if !ok {
			return nil, unresolved
		}
		v, ok := out[seg[2]]
		if !ok {
			return nil, unresolved
		}
		return v, nil
	}
	return nil, unresolved
}

// ResolveConfig walks a decoded config value and replaces every
// reference-shaped string with its resolved value. Maps and slices are
// walked recursively; every other value is a literal.
func ResolveConfig(cfg map[string]any, bc *BindContext) (map[string]any, error) {
	resolved, err := resolveValue(cfg, bc)
	if err != nil {
		return nil, err
	}
	m, _ := resolved.(map[string]any)
	return m, nil
}

func resolveValue(v any, bc *BindContext) (any, error) {
	switch t := v.(type) {
	case string:
		if ns, path, ok := parseRef(t); ok {
			return bc.resolveOne(ns, path)
		}
		return t, nil
	case map[string]any:
		out := make(map[string]any, len(t))
		for k, val := range t {
			r, err := resolveValue(val, bc)
			if err != nil {
				return nil, err
			}
			out[k] = r
		}
		return out, nil
	case []any:
		out := make([]any, len(t))
		for i, val := range t {
			r, err := resolveValue(val, bc)
			if err != nil {
				return nil, err
			}
			out[i] = r
		}
		return out, nil
	default:
		return v, nil
	}
}

// WalkRefs visits every reference-shaped string inside a decoded config
// value (deterministic key order) and reports the first visitor error. It
// powers the definition-time validation without resolving values.
func WalkRefs(v any, visit func(namespace, path string) error) error {
	switch t := v.(type) {
	case string:
		if ns, path, ok := parseRef(t); ok {
			return visit(ns, path)
		}
		return nil
	case map[string]any:
		keys := make([]string, 0, len(t))
		for k := range t {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if err := WalkRefs(t[k], visit); err != nil {
				return err
			}
		}
		return nil
	case []any:
		for _, item := range t {
			if err := WalkRefs(item, visit); err != nil {
				return err
			}
		}
		return nil
	default:
		return nil
	}
}
