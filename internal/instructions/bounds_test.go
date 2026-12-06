package instructions

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/resource"
)

// bounds_test.go covers the bounded I-2 review A conclusion: the 16 KiB
// per-step cap (MaxStepOutputBytes) always fires BEFORE the 64 KiB result cap
// (MaxResultBytes), because the run result is a sub-map of one block's step
// output — `result_too_large` is unreachable in a single pass and stays
// defense-in-depth. The fail-at-cap leg itself is TestEngine_StepOutputBound;
// these tests pin the two normal scenarios: a realistic-size query keeps FULL
// provenance (no silent truncation) and a large resources report succeeds with
// unavailable readings staying null, never a fabricated 0.

// TestBounds_QueryInstancesRealisticKeepsProvenance: 15 instances (a
// realistic fleet) fit under the step cap — every instance must appear, the
// whitelist projection must carry exactly {id, model_id, state} and must
// NEVER carry the executable, args or environment values.
func TestBounds_QueryInstancesRealisticKeepsProvenance(t *testing.T) {
	h := newHarness(t, 0)
	list := make([]*domain.LaunchInstance, 0, 15)
	for i := 0; i < 15; i++ {
		list = append(list, instance(
			fmt.Sprintf("inst-%02d", i), "m-real", domain.InstanceStateRunning,
			map[string]string{"SECRET_KEY": "sensitive-value"},
			"C:\\models\\server.exe", []string{"--port", "8188"}))
	}
	h.insts.list = list

	def := buildInstruction("i-1", "realistic",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryInstances, map[string]any{"model_id": "m-real"}),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "count", "source": "{{blocks.q1.output.count}}"},
				map[string]any{"name": "instances", "source": "{{blocks.q1.output.instances}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("q1", "out1")})
	def.Outputs = []domain.InstructionOutputField{
		{Name: "count", Type: domain.InstructionInputTypeNumber},
		{Name: "instances", Type: domain.InstructionInputTypeJSON},
	}
	h.store.put(def)

	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)

	if !numEqual(r.Result["count"], 15) {
		t.Fatalf("count = %v, want 15", r.Result["count"])
	}
	items, ok := r.Result["instances"].([]any)
	if !ok || len(items) != 15 {
		t.Fatalf("instances must keep all 15 entries, got %v (%T)", r.Result["instances"], r.Result["instances"])
	}
	// Whitelisted projection ONLY + no sensitive fields anywhere in the
	// serialized result (owner task §8: no secret leak through the projection).
	blob, err := json.Marshal(r.Result)
	if err != nil {
		t.Fatalf("marshal result: %v", err)
	}
	for _, banned := range []string{"server.exe", "8188", "sensitive-value", "SECRET_KEY", "Executable", "Args", "Environment"} {
		if strings.Contains(string(blob), banned) {
			t.Fatalf("result leaks %q: %s", banned, blob)
		}
	}
	first, _ := items[0].(map[string]any)
	if len(first) != 3 {
		t.Fatalf("entry keys = %v, want exactly id/model_id/state", first)
	}
}

// TestBounds_QueryResourcesLargeFixtureKeepsProvenance: a large multi-device
// report (system + 16 devices + provider errors) stays under the step cap and
// succeeds; unavailable readings stay null (never a fabricated 0); the
// process RSS attribution and the GPU↔process association are EXCLUDED from
// the instruction projection.
func TestBounds_QueryResourcesLargeFixtureKeepsProvenance(t *testing.T) {
	h := newHarness(t, 0)
	report := resource.ResourceReport{
		State: resource.StatePartial,
		System: &resource.SystemResources{
			RAM: resource.SystemRAM{
				Total:     resource.MeasuredReading(32*1024*1024*1024, resource.UnitBytes, "sys"),
				Available: resource.MeasuredReading(8*1024*1024*1024, resource.UnitBytes, "sys"),
				Used:      resource.MeasuredReading(24*1024*1024*1024, resource.UnitBytes, "sys"),
			},
			CPU: resource.SystemCPU{
				LogicalCores: resource.MeasuredReading(16, resource.UnitCount, "sys"),
				Utilization:  resource.UnavailableReading(resource.UnitPercent, "sys", "no sample yet"),
			},
		},
		Processes: []resource.ProcessReading{{InstanceID: "ent-secret-instance", ModelID: "m-real"}},
		Errors: []resource.ProviderError{
			{Provider: "nvidia", State: resource.StateMeasurementFailed, Reason: "driver timeout"},
		},
	}
	for i := 0; i < 16; i++ {
		report.Devices = append(report.Devices, resource.ResourceDevice{
			DeviceID:    fmt.Sprintf("gpu-%02d", i),
			Vendor:      resource.VendorNVIDIA,
			Name:        "RTX Test Device",
			MemoryClass: resource.MemoryDedicated,
			Resources: map[resource.ResourceType]resource.Reading{
				resource.ResourceVRAMTotal: resource.MeasuredReading(16*1024*1024*1024, resource.UnitBytes, "nvml"),
				resource.ResourceVRAMUsed:  resource.MeasuredReading(int64(1024+i), resource.UnitBytes, "nvml"),
				resource.ResourceVRAMFree:  resource.UnavailableReading(resource.UnitBytes, "nvml", "not exposed"),
			},
		})
	}
	h.res.report = report

	def := buildInstruction("i-1", "bigresources",
		[]domain.InstructionBlock{
			block("q1", domain.BlockTypeQueryResources, nil),
			block("out1", domain.BlockTypeOutput, map[string]any{"fields": []any{
				map[string]any{"name": "state", "source": "{{blocks.q1.output.state}}"},
				map[string]any{"name": "summary", "source": "{{blocks.q1.output.summary}}"},
			}}),
		},
		[]domain.InstructionEdge{edge("q1", "out1")})
	def.Outputs = []domain.InstructionOutputField{
		{Name: "state", Type: domain.InstructionInputTypeString},
		{Name: "summary", Type: domain.InstructionInputTypeJSON},
	}
	h.store.put(def)

	hd := h.start(t, "i-1", nil, runSubject())
	waitForDone(t, h.engine, hd, 10*time.Second)
	r := h.mustState(t, hd.RunID, RunStateSucceeded)
	if r.Result["state"] != "partial" {
		t.Fatalf("state = %v", r.Result["state"])
	}

	summary, ok := r.Result["summary"].(map[string]any)
	if !ok {
		t.Fatalf("summary = %v", r.Result["summary"])
	}
	devices, _ := summary["devices"].([]any)
	if len(devices) != 16 {
		t.Fatalf("devices = %d, want 16 (no silent truncation)", len(devices))
	}
	first, _ := devices[0].(map[string]any)
	ress, _ := first["resources"].(map[string]any)
	free, _ := ress["vram_free"].(map[string]any)
	if free == nil {
		t.Fatalf("vram_free projection missing: %v", ress)
	}
	if free["value"] != nil {
		t.Fatalf("unavailable reading must stay null, got %v", free["value"])
	}
	if free["reason"] != "not exposed" || free["provenance"] != resource.ProvenanceUnavailable {
		t.Fatalf("unavailable provenance lost: %v", free)
	}
	sys, _ := summary["system"].(map[string]any)
	ram, _ := sys["ram"].(map[string]any)
	total, _ := ram["total"].(map[string]any)
	if !numEqual(total["value"], 32*1024*1024*1024) {
		t.Fatalf("measured RAM total lost: %v", total)
	}
	errs, _ := summary["errors"].([]any)
	if len(errs) != 1 {
		t.Fatalf("bounded provider errors lost: %v", summary["errors"])
	}

	// Process attribution and association are excluded from the projection.
	blob, err := json.Marshal(r.Result)
	if err != nil {
		t.Fatalf("marshal result: %v", err)
	}
	if strings.Contains(string(blob), "ent-secret-instance") || strings.Contains(string(blob), "process_rss") {
		t.Fatalf("projection must exclude process attribution: %s", blob)
	}
}
