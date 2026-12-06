package resource

import (
	"context"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/platform"
)

// Fakes for the association provider seams (R-3.1). All deterministic: the
// compute-apps source, the tracked-instance snapshot and the identity verdicts
// are canned, so the join logic is exercised without hardware or a live process.

type assocAppsSampler struct{ report platform.GpuAppsReport }

func (f assocAppsSampler) SampleComputeApps(ctx context.Context) platform.GpuAppsReport {
	return f.report
}

type assocAttributor struct{ snaps []TrackedProcessSnapshot }

func (f assocAttributor) TrackedLiveInstances(ctx context.Context) []TrackedProcessSnapshot {
	return f.snaps
}

// assocVerifier verifies every PID except those listed in unverified (which fail
// with the given reason).
type assocVerifier struct {
	unverified map[int]bool
	reason     string
}

func (f assocVerifier) VerifyTracked(ctx context.Context, t platform.TrackedProcess) (bool, string) {
	if f.unverified[t.PID] {
		return false, f.reason
	}
	return true, ""
}

type assocGpuProvider struct{ report platform.GpuReport }

func (f assocGpuProvider) Sample(ctx context.Context) platform.GpuReport { return f.report }

func snap(id, model string, pid int) TrackedProcessSnapshot {
	return TrackedProcessSnapshot{
		InstanceID: id, ModelID: model, RuntimeID: "rt", PID: pid,
		Executable: "/bin/llama-server", StartedAt: time.Now(), HasStartedAt: true,
	}
}

func appRow(uuid string, pid int, mem *int64) platform.GpuComputeAppsRow {
	return platform.GpuComputeAppsRow{GPUUUID: uuid, PID: pid, ProcessName: "llama-server.exe", UsedMemory: mem}
}

func okApps(rows ...platform.GpuComputeAppsRow) platform.GpuAppsReport {
	return platform.GpuAppsReport{State: platform.GpuStateOK, Rows: rows, SampledAt: "t0"}
}

func p64(v int64) *int64 { return &v }

// Case 1 — single GPU / single process.
func TestAssociation_SingleGPU_SingleProcess(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, p64(1<<30)))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	a := p.Sample(context.Background()).Association
	if a.Status != AssocObserved {
		t.Fatalf("status=%q, want observed", a.Status)
	}
	if len(a.Rows) != 1 || a.Rows[0].InstanceID != "i1" || len(a.Rows[0].Gpus) != 1 {
		t.Fatalf("rows=%+v", a.Rows)
	}
	if a.Rows[0].Gpus[0].DeviceID != "GPU-aaa" || a.Rows[0].Gpus[0].Memory.Value == nil || *a.Rows[0].Gpus[0].Memory.Value != int64(1)<<30 {
		t.Fatalf("edge=%+v", a.Rows[0].Gpus[0])
	}
}

// Case 2 — multi-GPU / single process: one row with ≥2 GPU edges, first-seen order.
func TestAssociation_MultiGPU_SingleProcess(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, p64(1<<30)), appRow("GPU-bbb", 123, nil))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	a := p.Sample(context.Background()).Association
	if a.Status != AssocObserved || len(a.Rows) != 1 {
		t.Fatalf("status=%q rows=%d", a.Status, len(a.Rows))
	}
	gpus := a.Rows[0].Gpus
	if len(gpus) != 2 || gpus[0].DeviceID != "GPU-aaa" || gpus[1].DeviceID != "GPU-bbb" {
		t.Fatalf("gpus=%+v", gpus)
	}
	// second edge [N/A] → unavailable, value nil
	if gpus[1].Memory.Value != nil || gpus[1].Memory.Provenance != ProvenanceUnavailable {
		t.Fatalf("edge1 memory=%+v, want unavailable nil", gpus[1].Memory)
	}
}

// Case 3 — single-GPU / multi-process: two distinct rows, one edge each.
func TestAssociation_SingleGPU_MultiProcess(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, p64(1<<20)), appRow("GPU-aaa", 456, nil))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123), snap("i2", "m2", 456)}},
		assocVerifier{},
	)
	a := p.Sample(context.Background()).Association
	if a.Status != AssocObserved || len(a.Rows) != 2 {
		t.Fatalf("status=%q rows=%d", a.Status, len(a.Rows))
	}
	for _, r := range a.Rows {
		if len(r.Gpus) != 1 || r.Gpus[0].DeviceID != "GPU-aaa" {
			t.Fatalf("row=%+v", r)
		}
	}
}

// Case 4 — duplicate model instances are never merged: two rows share the model
// id but keep distinct instance ids.
func TestAssociation_DuplicateModelInstances(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, p64(1)), appRow("GPU-aaa", 456, p64(1)))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "SAME", 123), snap("i2", "SAME", 456)}},
		assocVerifier{},
	)
	a := p.Sample(context.Background()).Association
	if len(a.Rows) != 2 {
		t.Fatalf("rows=%d, want 2 (duplicates not merged)", len(a.Rows))
	}
	ids := map[string]bool{}
	for _, r := range a.Rows {
		ids[r.InstanceID] = true
		if r.ModelID != "SAME" {
			t.Fatalf("model=%q, want SAME", r.ModelID)
		}
	}
	if !ids["i1"] || !ids["i2"] {
		t.Fatalf("instance ids=%v, want i1 and i2 both present", ids)
	}
}

// Case 5 — duplicate source rows dedupe to one edge per (instance, GPU); the
// first measured value wins (deterministic).
func TestAssociation_DuplicateSourceRows(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, p64(100)), appRow("GPU-aaa", 123, p64(200)))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	a := p.Sample(context.Background()).Association
	if len(a.Rows) != 1 || len(a.Rows[0].Gpus) != 1 {
		t.Fatalf("rows=%+v, want 1 row / 1 edge", a.Rows)
	}
	if *a.Rows[0].Gpus[0].Memory.Value != 100 {
		t.Fatalf("memory=%d, want first value 100", *a.Rows[0].Gpus[0].Memory.Value)
	}
}

// Case 6 — WDDM [N/A] memory: the edge is present, the memory is an explicit
// unavailable (value nil), never 0.
func TestAssociation_WDDMNAMemory(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, nil))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	a := p.Sample(context.Background()).Association
	if a.Status != AssocObserved {
		t.Fatalf("status=%q, want observed (association survives [N/A] memory)", a.Status)
	}
	m := a.Rows[0].Gpus[0].Memory
	if m.Value != nil || m.Provenance != ProvenanceUnavailable {
		t.Fatalf("memory=%+v, want unavailable nil", m)
	}
}

// Case 7 — a measured zero memory IS a value.
func TestAssociation_MeasuredZeroMemory(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, p64(0)))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	m := p.Sample(context.Background()).Association.Rows[0].Gpus[0].Memory
	if m.Value == nil || *m.Value != 0 || m.Provenance != ProvenanceMeasured {
		t.Fatalf("memory=%+v, want measured 0", m)
	}
}

// Case 9 — unknown GPU UUID: the edge is emitted keyed by its stable device id
// with no resolved index/name (the aggregator leaves it unresolved, never drops
// or re-attributes it).
func TestAssociation_UnknownGPUUUID(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-unknown", 123, p64(1)))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	a := p.Sample(context.Background()).Association
	if a.Status != AssocObserved || len(a.Rows) != 1 || a.Rows[0].Gpus[0].DeviceID != "GPU-unknown" {
		t.Fatalf("rows=%+v", a.Rows)
	}
	if a.Rows[0].Gpus[0].GpuIndex != 0 || a.Rows[0].Gpus[0].GpuName != "" {
		t.Fatalf("edge=%+v, want unresolved (index 0, empty name) at provider level", a.Rows[0].Gpus[0])
	}
}

// Case 10 — an unrelated OS process (a PID no tracked instance owns) is never
// shown as a GoAl instance: no rows, none_observed.
func TestAssociation_UnrelatedOSProcess(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 999, p64(1)))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	a := p.Sample(context.Background()).Association
	if a.Status != AssocNoneObserved || len(a.Rows) != 0 {
		t.Fatalf("status=%q rows=%+v, want none_observed / empty", a.Status, a.Rows)
	}
}

// Case 11 — PID reuse / identity mismatch: the source reports a tracked PID but
// the live process no longer matches; it is dropped, never associated.
func TestAssociation_PIDReuseIdentityMismatch(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, p64(1)))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{unverified: map[int]bool{123: true}, reason: platform.ProcessMemReasonIdentityMismatch},
	)
	a := p.Sample(context.Background()).Association
	if a.Status != AssocNoneObserved || len(a.Rows) != 0 {
		t.Fatalf("status=%q rows=%+v, want none_observed (dropped on identity mismatch)", a.Status, a.Rows)
	}
}

// Case 12 — the process exited during sampling: verification fails, dropped.
func TestAssociation_ProcessExitedDuringSampling(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-aaa", 123, p64(1)))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{unverified: map[int]bool{123: true}, reason: platform.ProcessMemReasonProcessExited},
	)
	a := p.Sample(context.Background()).Association
	if a.Status != AssocNoneObserved || len(a.Rows) != 0 {
		t.Fatalf("status=%q rows=%+v, want none_observed (dropped on exit)", a.Status, a.Rows)
	}
}

// Case 13 — source unavailable: the association is unavailable with a bounded
// reason; the provider reports unavailable (never measurement_failed).
func TestAssociation_SourceUnavailable(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{platform.GpuAppsReport{State: platform.GpuStateUnavailable, Error: "nvidia_driver_unavailable"}},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	pr := p.Sample(context.Background())
	if pr.State != StateUnavailable {
		t.Fatalf("provider state=%q, want unavailable", pr.State)
	}
	if pr.Association.Status != AssocUnavailable || pr.Association.Reason != "nvidia_driver_unavailable" || len(pr.Association.Rows) != 0 {
		t.Fatalf("association=%+v", pr.Association)
	}
}

// Case 14 — successful empty result: a healthy source with no rows is
// none_observed (distinct from unavailable), provider state ok.
func TestAssociation_SuccessfulEmpty(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{okApps()},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	pr := p.Sample(context.Background())
	if pr.State != StateOK {
		t.Fatalf("provider state=%q, want ok", pr.State)
	}
	a := pr.Association
	if a.Status != AssocNoneObserved || a.Rows == nil || len(a.Rows) != 0 {
		t.Fatalf("association=%+v, want none_observed / empty non-nil", a)
	}
}

// Case 15 — partial/malformed source response (measurement_failed): the provider
// reports unavailable (NOT measurement_failed) so it cannot push the aggregate
// report to partial/failed; the fine-grained reason is preserved.
func TestAssociation_MalformedSourceDoesNotBreakState(t *testing.T) {
	p := NewGpuAssociationProvider(
		assocAppsSampler{platform.GpuAppsReport{State: platform.GpuStateFailed, Error: "malformed_csv"}},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	pr := p.Sample(context.Background())
	if pr.State != StateUnavailable {
		t.Fatalf("provider state=%q, want unavailable (never measurement_failed)", pr.State)
	}
	if pr.Association.Status != AssocUnavailable || pr.Association.Reason != "malformed_csv" {
		t.Fatalf("association=%+v", pr.Association)
	}
}

// Case 16 — preservation of existing GPU telemetry: a broken association source
// does not change the aggregate report state or the VRAM devices.
func TestAssociation_PreservationOfGPUTelemetry(t *testing.T) {
	gpu := assocGpuProvider{platform.GpuReport{
		State:     platform.GpuStateOK,
		GPUs:      []platform.GpuDevice{{Index: 0, UUID: "GPU-aaa", Name: "RTX 5060 Ti", TotalBytes: 16 << 30, UsedBytes: 8 << 30, FreeBytes: 8 << 30}},
		SampledAt: "t0",
	}}
	assoc := NewGpuAssociationProvider(
		assocAppsSampler{platform.GpuAppsReport{State: platform.GpuStateFailed, Error: "measurement_timeout"}},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	agg := NewAggregator(NewNvidiaAdapter(gpu), assoc)
	rep := agg.Report(context.Background())

	if rep.State != StateOK {
		t.Fatalf("report state=%q, want ok (association failure must not break it)", rep.State)
	}
	if len(rep.Devices) != 1 || rep.Devices[0].DeviceID != "GPU-aaa" || rep.Devices[0].Name != "RTX 5060 Ti" {
		t.Fatalf("devices=%+v, want preserved VRAM device", rep.Devices)
	}
	if rep.Association == nil || rep.Association.Status != AssocUnavailable {
		t.Fatalf("association=%+v, want unavailable", rep.Association)
	}
}

// Aggregator resolves each association edge's index/name from the enumerated
// devices (case 9 at the wire level); an unknown uuid stays unresolved.
func TestAggregator_ResolvesAssociationGpuNames(t *testing.T) {
	gpu := assocGpuProvider{platform.GpuReport{
		State:     platform.GpuStateOK,
		GPUs:      []platform.GpuDevice{{Index: 1, UUID: "GPU-bbb", Name: "RTX 5060 Ti", TotalBytes: 16 << 30, UsedBytes: 1, FreeBytes: 15 << 30}},
		SampledAt: "t0",
	}}
	assoc := NewGpuAssociationProvider(
		assocAppsSampler{okApps(appRow("GPU-bbb", 123, p64(1)), appRow("GPU-ghost", 123, nil))},
		assocAttributor{[]TrackedProcessSnapshot{snap("i1", "m1", 123)}},
		assocVerifier{},
	)
	rep := NewAggregator(NewNvidiaAdapter(gpu), assoc).Report(context.Background())

	if len(rep.Association.Rows) != 1 || len(rep.Association.Rows[0].Gpus) != 2 {
		t.Fatalf("rows=%+v", rep.Association.Rows)
	}
	g0, g1 := rep.Association.Rows[0].Gpus[0], rep.Association.Rows[0].Gpus[1]
	if g0.DeviceID != "GPU-bbb" || g0.GpuIndex != 1 || g0.GpuName != "RTX 5060 Ti" {
		t.Fatalf("resolved edge=%+v, want index 1 / RTX 5060 Ti", g0)
	}
	if g1.DeviceID != "GPU-ghost" || g1.GpuIndex != 0 || g1.GpuName != "" {
		t.Fatalf("unknown edge=%+v, want unresolved (index 0, empty name)", g1)
	}
}
