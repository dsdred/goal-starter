package instructions

import (
	"context"
	"encoding/json"
	"strings"
	"testing"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/resource"
)

func TestMVPRegistry_ClosedSet(t *testing.T) {
	reg, err := MVPRegistry()
	if err != nil {
		t.Fatalf("MVPRegistry: %v", err)
	}
	ids := reg.TypeIDs()
	if len(ids) != len(domain.InstructionBlockTypes) {
		t.Fatalf("registry has %d types, want the closed MVP set of %d", len(ids), len(domain.InstructionBlockTypes))
	}
	for id := range domain.InstructionBlockTypes {
		if _, ok := reg.Lookup(id); !ok {
			t.Fatalf("type %q missing from the registry", id)
		}
	}
	// Deterministic sorted iteration.
	for i := 1; i < len(ids); i++ {
		if ids[i-1] >= ids[i] {
			t.Fatalf("TypeIDs not sorted: %v", ids)
		}
	}
}

func TestRegistry_RegisterRules(t *testing.T) {
	reg := NewRegistry()
	if err := reg.Register(nil); err == nil {
		t.Fatal("nil registration must fail")
	}
	if err := reg.Register(&BlockType{TypeID: ""}); err == nil {
		t.Fatal("empty TypeID must fail")
	}
	bt := &BlockType{TypeID: "x.y"}
	if err := reg.Register(bt); err == nil {
		t.Fatal("nil ValidateConfig/Execute must fail")
	}
	bt.ValidateConfig = func(json.RawMessage) error { return nil }
	bt.Execute = func(context.Context, *BlockContext) (map[string]any, error) { return nil, nil }
	if err := reg.Register(bt); err != nil {
		t.Fatalf("valid registration failed: %v", err)
	}
	if err := reg.Register(bt); err == nil {
		t.Fatal("duplicate registration must fail")
	}
	// The stored copy is independent: mutating the caller's struct later
	// cannot change the registry (Register copies).
	bt.TypeID = "mutated"
	got, ok := reg.Lookup("x.y")
	if !ok || got.TypeID != "x.y" {
		t.Fatal("registry must store a copy")
	}
}

func TestDispatchTokens_ClosedVocabulary(t *testing.T) {
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(domain.BlockTypeCommandDispatch)
	accept := func(cfg map[string]any) bool {
		return bt.ValidateConfig(cfgRaw(cfg)) == nil
	}
	reject := func(cfg map[string]any) bool {
		return bt.ValidateConfig(cfgRaw(cfg)) != nil
	}
	for _, token := range []string{"model.start", "model.stop", "model.restart", "pipeline.start", "pipeline.stop", "pipeline.restart"} {
		if !accept(map[string]any{"command": token, "target_id": "t1"}) {
			t.Fatalf("token %q must be dispatchable", token)
		}
	}
	// instance.* is NOT dispatchable from an Instruction (ADR 028 D-2: the
	// six closed model/pipeline tokens only).
	for _, token := range []string{"instance.start", "instance.stop", "instance.restart", "model.explode", ""} {
		if !reject(map[string]any{"command": token, "target_id": "t1"}) {
			t.Fatalf("token %q must be rejected", token)
		}
	}
	if !reject(map[string]any{"command": "model.start"}) {
		t.Fatal("missing target_id must be rejected")
	}
	if !reject(map[string]any{"command": "model.start", "target_id": "", "extra": 1}) {
		t.Fatal("unknown key must be rejected")
	}
	if !reject(map[string]any{"command": "model.start", "target_id": 5}) {
		t.Fatal("non-string target_id must be rejected")
	}
}

func TestQueryInstances_ConfigExactlyOneFilter(t *testing.T) {
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(domain.BlockTypeQueryInstances)
	reject := func(cfg map[string]any) bool {
		return bt.ValidateConfig(cfgRaw(cfg)) != nil
	}
	if !reject(map[string]any{}) {
		t.Fatal("no filter must be rejected")
	}
	if !reject(map[string]any{"model_id": "m", "pipeline_id": "p"}) {
		t.Fatal("both filters must be rejected")
	}
	if bt.ValidateConfig(cfgRaw(map[string]any{"model_id": "m"})) != nil {
		t.Fatal("model_id filter must be accepted")
	}
	if bt.ValidateConfig(cfgRaw(map[string]any{"pipeline_id": "p"})) != nil {
		t.Fatal("pipeline_id filter must be accepted")
	}
}

func TestOutputBlock_ConfigBounds(t *testing.T) {
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(domain.BlockTypeOutput)
	reject := func(cfg map[string]any) bool {
		return bt.ValidateConfig(cfgRaw(cfg)) != nil
	}
	if !reject(map[string]any{"fields": []any{}}) {
		t.Fatal("empty fields must be rejected")
	}
	if !reject(map[string]any{"fields": "nope"}) {
		t.Fatal("non-array fields must be rejected")
	}
	if !reject(map[string]any{"fields": []any{map[string]any{"name": "Bad-Name", "source": "x"}}}) {
		t.Fatal("invalid field name must be rejected")
	}
	if !reject(map[string]any{"fields": []any{map[string]any{"name": "a"}, map[string]any{"name": "a", "source": "x"}}}) {
		t.Fatal("duplicate field names must be rejected")
	}
	if !reject(map[string]any{"fields": []any{map[string]any{"name": "a", "source": "x"}, map[string]any{"name": "b"}}}) {
		t.Fatal("field without source must be rejected")
	}
	okCfg := map[string]any{"fields": []any{map[string]any{"name": "summary", "source": "{{blocks.q1.output.state}}"}}}
	if bt.ValidateConfig(cfgRaw(okCfg)) != nil {
		t.Fatal("valid fields must be accepted")
	}
}

func TestSetVariable_NameRules(t *testing.T) {
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(domain.BlockTypeLogicSetVar)
	reject := func(cfg map[string]any) bool {
		return bt.ValidateConfig(cfgRaw(cfg)) != nil
	}
	if !reject(map[string]any{"name": "Bad", "value": 1}) {
		t.Fatal("uppercase variable name must be rejected")
	}
	if !reject(map[string]any{"name": "9x", "value": 1}) {
		t.Fatal("digit-first variable name must be rejected")
	}
	// value:null is a valid JSON value; the key must merely be present.
	if bt.ValidateConfig(cfgRaw(map[string]any{"name": "ok", "value": nil})) != nil {
		t.Fatal("value:null must be accepted")
	}
	if !reject(map[string]any{"name": "ok"}) {
		t.Fatal("missing value must be rejected")
	}
	if bt.ValidateConfig(cfgRaw(map[string]any{"name": "ok_name", "value": "x"})) != nil {
		t.Fatal("valid set_variable config must be accepted")
	}
}

// TestHandlers_CommandBlocks exercises the two COMMAND handlers against the
// fake delegate: acceptance semantics, bounded rejection reasons and the
// wiring faults.
func TestHandlers_CommandBlocks(t *testing.T) {
	ctx := context.Background()
	reg, _ := MVPRegistry()
	runSaved, _ := reg.Lookup(domain.BlockTypeCommandRunSaved)
	dispatch, _ := reg.Lookup(domain.BlockTypeCommandDispatch)

	cmds := newFakeCommands()
	base := func() *BlockContext {
		return &BlockContext{RunID: "r", InstructionID: "i", Vars: map[string]any{}}
	}

	// run_saved success.
	bc := base()
	bc.Commands = cmds
	bc.Config = map[string]any{"command_id": "cmd-1"}
	out, err := runSaved.Execute(ctx, bc)
	if err != nil || out["accepted"] != true || out["status"] != "accepted" {
		t.Fatalf("run_saved success: out=%v err=%v", out, err)
	}

	// run_saved business rejection: the bounded reason passes through.
	cmds.savedResult = func(string) (CommandDispatchOutcome, error) {
		return CommandDispatchOutcome{Accepted: false, ErrReason: "target_missing"}, nil
	}
	bc2 := base()
	bc2.Commands = cmds
	bc2.Config = map[string]any{"command_id": "cmd-1"}
	if _, err := runSaved.Execute(ctx, bc2); err == nil || err.Error() != "target_missing" {
		t.Fatalf("business rejection must surface the bounded reason, got %v", err)
	}

	// run_saved delegate Go error.
	cmds.savedResult = func(string) (CommandDispatchOutcome, error) {
		return CommandDispatchOutcome{}, context.DeadlineExceeded
	}
	bc3 := base()
	bc3.Commands = cmds
	bc3.Config = map[string]any{"command_id": "cmd-1"}
	if _, err := runSaved.Execute(ctx, bc3); err == nil || !strings.HasPrefix(err.Error(), "command_execution_failed") {
		t.Fatalf("delegate Go error must map to command_execution_failed, got %v", err)
	}

	// Unwired delegate.
	bc4 := base()
	bc4.Config = map[string]any{"command_id": "cmd-1"}
	if _, err := runSaved.Execute(ctx, bc4); err == nil || !strings.HasPrefix(err.Error(), "commands_unavailable") {
		t.Fatalf("unwired delegate must be bounded, got %v", err)
	}

	// Non-string resolved command_id (a reference resolved to a number).
	bc5 := base()
	bc5.Commands = cmds
	bc5.Config = map[string]any{"command_id": 7}
	if _, err := runSaved.Execute(ctx, bc5); err == nil || !strings.HasPrefix(err.Error(), "invalid_block_config") {
		t.Fatalf("non-string command_id must be bounded, got %v", err)
	}

	// dispatch success + target echo.
	cmds.dispatchResult = nil
	bc6 := base()
	bc6.Commands = cmds
	bc6.Config = map[string]any{"command": "model.stop", "target_id": "m-1"}
	out, err = dispatch.Execute(ctx, bc6)
	if err != nil || out["target_id"] != "m-1" || out["command"] != "model.stop" {
		t.Fatalf("dispatch success: out=%v err=%v", out, err)
	}
	if n, _ := cmds.counts(); n != 1 {
		t.Fatalf("dispatch call not recorded: %d", n)
	}

	// dispatch with a token that is not in the closed vocabulary (bypassing
	// ValidateConfig, e.g. a mutated definition) is a bounded error, never a
	// silent dispatch.
	bc7 := base()
	bc7.Commands = cmds
	bc7.Config = map[string]any{"command": "instance.start", "target_id": "i-1"}
	if _, err := dispatch.Execute(ctx, bc7); err == nil || !strings.HasPrefix(err.Error(), "invalid_block_config") {
		t.Fatalf("instance.* must not be dispatchable, got %v", err)
	}
}

// TestHandlers_QueryInstancesProjection is the security contract (owner task
// §8): the projection carries id/model_id/state ONLY — executable paths,
// arguments and environment values never leave the seam.
func TestHandlers_QueryInstancesProjection(t *testing.T) {
	ctx := context.Background()
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(domain.BlockTypeQueryInstances)

	insts := newFakeInstancesFixture()
	bc := &BlockContext{
		Instances: insts,
		Pipelines: &fakePipelines{pipelines: map[string]*domain.PipelineEntry{
			"p1": {Models: []domain.PipelineModel{{ModelID: "m-2"}}},
		}},
	}

	// No filter keys is rejected at Execute (definition-time validation is
	// the primary guard; Execute fails closed).
	if _, err := bt.Execute(ctx, &BlockContext{Instances: insts}); err == nil {
		t.Fatal("missing filter must fail closed")
	}

	bc.Config = map[string]any{"model_id": "m-1"}
	out, err := bt.Execute(ctx, bc)
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	serialised, _ := json.Marshal(out)
	text := string(serialised)
	for _, forbidden := range []string{"secret-env", "/usr/bin", "--flag", "Executable", "Args", "Environment"} {
		if strings.Contains(text, forbidden) {
			t.Fatalf("projection leaks %q: %s", forbidden, text)
		}
	}
	if out["count"] != 1 {
		t.Fatalf("model filter must keep exactly the matching instance, got %v", out["count"])
	}
	rows := out["instances"].([]any)
	row := rows[0].(map[string]any)
	if row["id"] != "i-1" || row["model_id"] != "m-1" || row["state"] != "running" {
		t.Fatalf("unexpected row projection: %v", row)
	}
	if len(row) != 3 {
		t.Fatalf("row must carry exactly 3 whitelisted keys, got %d", len(row))
	}

	// Pipeline filter resolves through the pipeline's model list.
	bc.Config = map[string]any{"pipeline_id": "p1"}
	out, err = bt.Execute(ctx, bc)
	if err != nil || out["count"] != 1 {
		t.Fatalf("pipeline filter: out=%v err=%v", out, err)
	}
	bc.Config = map[string]any{"pipeline_id": "missing"}
	if _, err := bt.Execute(ctx, bc); err == nil || err.Error() != "target_missing" {
		t.Fatalf("unknown pipeline must be target_missing, got %v", err)
	}

	// Reader fault is bounded.
	insts.err = context.DeadlineExceeded
	bc.Config = map[string]any{"model_id": "m-1"}
	if _, err := bt.Execute(ctx, bc); err == nil || err.Error() != "instances_unavailable" {
		t.Fatalf("reader fault must be instances_unavailable, got %v", err)
	}
}

func newFakeInstancesFixture() *fakeInstances {
	return &fakeInstances{list: []*domain.LaunchInstance{
		instance("i-1", "m-1", domain.InstanceStateRunning,
			map[string]string{"API_KEY": "secret-env"}, "/usr/bin/model", []string{"--flag"}),
		instance("i-2", "m-2", domain.InstanceStateExited, nil, "", nil),
	}}
}

// TestHandlers_QueryResourcesUnavailableIsNeverZero is the D-6 contract:
// an unavailable reading stays JSON null and the summary projection excludes
// process attribution and capabilities.
func TestHandlers_QueryResourcesUnavailableIsNeverZero(t *testing.T) {
	ctx := context.Background()
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(domain.BlockTypeQueryResources)

	ram := int64(17 * 1024 * 1024 * 1024)
	report := resource.ResourceReport{
		State: resource.StatePartial,
		System: &resource.SystemResources{
			RAM: resource.SystemRAM{
				Total:     resource.MeasuredReading(ram, resource.UnitBytes, "sys"),
				Available: resource.UnavailableReading(resource.UnitBytes, "sys", "provider_offline"),
				Used:      resource.MeasuredReading(0, resource.UnitBytes, "sys"), // a measured zero IS a value
			},
			CPU: resource.SystemCPU{
				LogicalCores: resource.MeasuredReading(8, resource.UnitCount, "sys"),
				Utilization:  resource.UnavailableReading(resource.UnitPercent, "sys", "no_samples"),
			},
		},
		Devices: []resource.ResourceDevice{{
			DeviceID: "gpu-0", Vendor: resource.VendorNVIDIA, Name: "RTX", MemoryClass: resource.MemoryDedicated,
			Resources: map[resource.ResourceType]resource.Reading{
				resource.ResourceVRAMUsed: resource.MeasuredReading(1024, resource.UnitBytes, "nvml"),
			},
		}},
		Processes: []resource.ProcessReading{{InstanceID: "i-1"}},
		Errors:    []resource.ProviderError{{Provider: "sys", State: resource.StateUnavailable, Reason: "down"}},
	}
	res := &fakeResources{report: report}
	bc := &BlockContext{Resources: res}
	out, err := bt.Execute(ctx, bc)
	if err != nil {
		t.Fatalf("Execute: %v", err)
	}
	summary := out["summary"].(map[string]any)
	ramMap := summary["system"].(map[string]any)["ram"].(map[string]any)
	avail := ramMap["available"].(map[string]any)
	if v, ok := avail["value"]; !ok || v != nil {
		t.Fatalf("unavailable reading must project as null, got %v (ok=%v)", v, ok)
	}
	used := ramMap["used"].(map[string]any)
	if v, ok := used["value"]; !ok || v != int64(0) {
		t.Fatalf("measured zero must stay 0, got %v", v)
	}
	if _, leaked := summary["processes"]; leaked {
		t.Fatal("summary must exclude process attribution")
	}
	if _, leaked := out["processes"]; leaked {
		t.Fatal("output must exclude process attribution")
	}
	if len(summary["errors"].([]any)) != 1 {
		t.Fatal("bounded provider errors must be projected")
	}

	// Reader fault and unwired seam are bounded.
	res.err = context.DeadlineExceeded
	if _, err := bt.Execute(ctx, bc); err == nil || err.Error() != "resources_unavailable" {
		t.Fatalf("reader fault must be resources_unavailable, got %v", err)
	}
	if _, err := bt.Execute(ctx, &BlockContext{}); err == nil || !strings.HasPrefix(err.Error(), "resources_unavailable") {
		t.Fatalf("unwired reader must be bounded, got %v", err)
	}
}

func TestHandlers_LogicCondition(t *testing.T) {
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(domain.BlockTypeLogicCondition)
	eval := func(op string, left, right any) (any, error) {
		bc := &BlockContext{Config: map[string]any{"op": op, "left": left, "right": right}, Vars: map[string]any{}}
		out, err := bt.Execute(context.Background(), bc)
		if err != nil {
			return nil, err
		}
		return out["value"], nil
	}
	cases := []struct {
		op          string
		left, right any
		want        any
		wantErr     bool
	}{
		{"eq", "a", "a", true, false},
		{"eq", float64(1), float64(1.0), true, false},
		{"ne", float64(1), float64(2), true, false},
		{"lt", float64(1), float64(2), true, false},
		{"le", "a", "b", true, false},
		{"gt", float64(3), float64(2), true, false},
		{"ge", float64(2), float64(2), true, false},
		{"lt", "a", float64(1), nil, true}, // mixed types
		{"lt", true, false, nil, true},     // ordering a bool
		{"eq", true, true, true, false},    // eq accepts any pair
		{"xor", 1, 1, nil, true},           // unknown op
	}
	for _, c := range cases {
		got, err := eval(c.op, c.left, c.right)
		if c.wantErr {
			if err == nil || !strings.HasPrefix(err.Error(), "invalid_comparison") {
				t.Fatalf("%s(%v,%v): want invalid_comparison, got %v / %v", c.op, c.left, c.right, got, err)
			}
			continue
		}
		if err != nil || got != c.want {
			t.Fatalf("%s(%v,%v) = %v, %v; want %v", c.op, c.left, c.right, got, err, c.want)
		}
	}
}

func TestHandlers_SetVariableAndInput(t *testing.T) {
	reg, _ := MVPRegistry()
	setVar, _ := reg.Lookup(domain.BlockTypeLogicSetVar)
	input, _ := reg.Lookup(domain.BlockTypeInput)

	vars := map[string]any{}
	bc := &BlockContext{Config: map[string]any{"name": "threshold", "value": float64(42)}, Vars: vars}
	out, err := setVar.Execute(context.Background(), bc)
	if err != nil || out["name"] != "threshold" || vars["threshold"] != float64(42) {
		t.Fatalf("set_variable: out=%v vars=%v err=%v", out, vars, err)
	}

	inputs := map[string]any{"model_id": "m-1"}
	bc2 := &BlockContext{Inputs: inputs, Vars: map[string]any{}}
	out, err = input.Execute(context.Background(), bc2)
	if err != nil {
		t.Fatalf("input: %v", err)
	}
	values := out["values"].(map[string]any)
	if values["model_id"] != "m-1" {
		t.Fatalf("input block must materialise the declared inputs: %v", out)
	}
}

func TestHandlers_Output(t *testing.T) {
	reg, _ := MVPRegistry()
	bt, _ := reg.Lookup(domain.BlockTypeOutput)
	bc := &BlockContext{
		Config: map[string]any{"fields": []any{
			map[string]any{"name": "summary", "source": map[string]any{"state": "ok"}},
			map[string]any{"name": "count", "source": float64(3)},
		}},
		Vars: map[string]any{},
	}
	out, err := bt.Execute(context.Background(), bc)
	if err != nil {
		t.Fatalf("output: %v", err)
	}
	result := out["result"].(map[string]any)
	if len(result) != 2 || result["count"] != float64(3) {
		t.Fatalf("unexpected result: %v", result)
	}
}
