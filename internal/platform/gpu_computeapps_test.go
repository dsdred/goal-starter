package platform

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

const (
	appsTwoGPUOneProc = "GPU-aaa,123,llama-server.exe,8192\n" +
		"GPU-bbb,123,llama-server.exe,[N/A]\n"
	appsOneGPUTwoProc = "GPU-aaa,123,llama-server.exe,4096\n" +
		"GPU-aaa,456,ollama.exe,[N/A]\n"
)

// Case 1 & 2 (single GPU/single process and multi-GPU/single process) at the
// source level: the compute-apps sample parses every row, keeps the stable GPU
// UUID, and maps used_gpu_memory to bytes with a nil for [N/A] (never 0).
func TestMeasureComputeApps_ParsesRows(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{ComputeAppsCSV: appsTwoGPUOneProc})
	r := p.SampleComputeApps(context.Background())

	if r.State != GpuStateOK {
		t.Fatalf("state=%q err=%q, want ok", r.State, r.Error)
	}
	if len(r.Rows) != 2 {
		t.Fatalf("len(rows)=%d, want 2", len(r.Rows))
	}
	if r.Rows[0].GPUUUID != "GPU-aaa" || r.Rows[0].PID != 123 || r.Rows[0].ProcessName != "llama-server.exe" {
		t.Fatalf("row0 identity = %+v", r.Rows[0])
	}
	if r.Rows[0].UsedMemory == nil || *r.Rows[0].UsedMemory != int64(8192)*1024*1024 {
		t.Fatalf("row0 used = %v, want 8192 MiB in bytes", r.Rows[0].UsedMemory)
	}
	if r.Rows[1].GPUUUID != "GPU-bbb" || r.Rows[1].PID != 123 {
		t.Fatalf("row1 = %+v, want GPU-bbb pid 123", r.Rows[1])
	}
	if r.Rows[1].UsedMemory != nil {
		t.Fatalf("row1 used = %v, want nil for [N/A]", *r.Rows[1].UsedMemory)
	}
	if r.SampledAt == "" {
		t.Fatal("ok sample missing sampled_at")
	}
}

// Case 3 (single-GPU/multi-process) at the source level.
func TestMeasureComputeApps_MultiProcessOneGPU(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{ComputeAppsCSV: appsOneGPUTwoProc})
	r := p.SampleComputeApps(context.Background())
	if r.State != GpuStateOK || len(r.Rows) != 2 {
		t.Fatalf("state=%q rows=%d, want ok/2", r.State, len(r.Rows))
	}
	if r.Rows[0].GPUUUID != "GPU-aaa" || r.Rows[0].PID != 123 || r.Rows[1].PID != 456 {
		t.Fatalf("rows = %+v", r.Rows)
	}
}

// Case 14 (successful empty result): a clean source with no compute-apps is a
// healthy ok with zero rows, NOT unavailable and NOT an error.
func TestMeasureComputeApps_EmptyIsHealthy(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{ComputeAppsCSV: "", ExitCode: 0})
	r := p.SampleComputeApps(context.Background())
	if r.State != GpuStateOK {
		t.Fatalf("state=%q err=%q, want ok (empty)", r.State, r.Error)
	}
	if r.Rows == nil || len(r.Rows) != 0 {
		t.Fatalf("rows=%v, want empty non-nil", r.Rows)
	}
	if r.Error != "" {
		t.Fatalf("empty ok carries error %q", r.Error)
	}
}

// Case 13 (source unavailable): no nvidia-smi binary → unavailable.
func TestMeasureComputeApps_MissingBinaryUnavailable(t *testing.T) {
	p := &NvidiaSmiProvider{timeout: time.Second, lookup: func() (string, error) { return "", errors.New("not found") }}
	r := p.SampleComputeApps(context.Background())
	if r.State != GpuStateUnavailable || r.Error != "nvidia_smi_not_found" {
		t.Fatalf("state/error = %q/%q, want unavailable/nvidia_smi_not_found", r.State, r.Error)
	}
}

// Case 13 (source unavailable): no driver → unavailable (bounded token).
func TestMeasureComputeApps_NoDriverUnavailable(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{
		Stderr:   "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver. Make sure that the latest NVIDIA driver is installed and running.",
		ExitCode: 9,
	})
	r := p.SampleComputeApps(context.Background())
	if r.State != GpuStateUnavailable || r.Error != "nvidia_driver_unavailable" {
		t.Fatalf("state/error = %q/%q, want unavailable/nvidia_driver_unavailable", r.State, r.Error)
	}
}

// Case 15 (partial/malformed source response): a malformed row width fails the
// sample (bounded token), never a partial row set.
func TestMeasureComputeApps_MalformedFails(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{ComputeAppsCSV: "GPU-aaa,123,llama-server.exe\n"})
	r := p.SampleComputeApps(context.Background())
	if r.State != GpuStateFailed {
		t.Fatalf("state=%q err=%q, want measurement_failed", r.State, r.Error)
	}
	if len(r.Rows) != 0 {
		t.Fatalf("failed sample leaked rows: %+v", r.Rows)
	}
}

// Case 15 (source broke): a non-driver exit is a measurement failure.
func TestMeasureComputeApps_UnclassifiedExitFails(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{ComputeAppsCSV: "GPU-aaa,123,x,1\n", Stderr: "unexpected internal error", ExitCode: 1})
	r := p.SampleComputeApps(context.Background())
	if r.State != GpuStateFailed || r.Error != "nvidia_smi_exit_error" {
		t.Fatalf("state/error = %q/%q, want measurement_failed/nvidia_smi_exit_error", r.State, r.Error)
	}
}

// The association sample is bounded by the same fixed deadline as the VRAM read.
func TestMeasureComputeApps_TimeoutKillsChild(t *testing.T) {
	p, dir := newFakeGpuProvider(t, 2*time.Second, gpuSpec{Hang: true})
	start := time.Now()
	r := p.SampleComputeApps(context.Background())
	if r.State != GpuStateFailed || r.Error != "measurement_timeout" {
		t.Fatalf("state/error = %q/%q, want measurement_failed/measurement_timeout", r.State, r.Error)
	}
	if time.Since(start) > 6*time.Second {
		t.Fatal("hanging child not bounded")
	}
	if n := gpuRunCount(t, dir); n != 1 {
		t.Fatalf("runs = %d, want 1", n)
	}
}

// The association sample has its own single-flight, independent of the VRAM
// sample: concurrent compute-apps callers share one child.
func TestMeasureComputeApps_SingleFlight(t *testing.T) {
	p, dir := newFakeGpuProvider(t, 5*time.Second, gpuSpec{SleepMS: 300, ComputeAppsCSV: appsOneGPUTwoProc})
	const n = 8
	reports := make([]GpuAppsReport, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			reports[i] = p.SampleComputeApps(context.Background())
		}(i)
	}
	wg.Wait()
	for i, r := range reports {
		if r.State != GpuStateOK || r.SampledAt != reports[0].SampledAt {
			t.Fatalf("caller %d state=%q sampled=%q, want shared ok", i, r.State, r.SampledAt)
		}
	}
	if got := gpuRunCount(t, dir); got != 1 {
		t.Fatalf("concurrent compute-apps callers spawned %d children, want 1", got)
	}
}

// parseComputeAppsCSV: strict four-column rows; empty body is a healthy empty;
// bad width / uuid / pid fail with bounded tokens.
func TestParseComputeAppsCSV(t *testing.T) {
	tests := []struct {
		name    string
		in      string
		rows    int
		wantErr error
	}{
		{"empty is healthy", "", 0, nil},
		{"single", "GPU-aaa,123,llama-server.exe,4096\n", 1, nil},
		{"multi multi-gpu", appsTwoGPUOneProc, 2, nil},
		{"trailing newline", "GPU-aaa,123,x,1\n\n", 1, nil},
		{"bad width", "GPU-aaa,123,x\n", 0, errMalformedCSV},
		{"too many columns", "GPU-aaa,123,x,1,extra\n", 0, errMalformedCSV},
		{"empty uuid", ",123,x,1\n", 0, errMissingIdentity},
		{"na uuid", "N/A,123,x,1\n", 0, errMissingIdentity},
		{"zero pid", "GPU-aaa,0,x,1\n", 0, errInvalidNumeric},
		{"non-numeric pid", "GPU-aaa,abc,x,1\n", 0, errInvalidNumeric},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			rows, err := parseComputeAppsCSV(tc.in)
			if tc.wantErr != nil {
				if !errors.Is(err, tc.wantErr) {
					t.Fatalf("err=%v, want %v", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("err=%v, want nil", err)
			}
			if len(rows) != tc.rows {
				t.Fatalf("len(rows)=%d, want %d", len(rows), tc.rows)
			}
		})
	}
}

// parseComputeAppsMemoryMiB: [N/A]/empty/negative/non-numeric are nil (never 0);
// 0 is a measured 0; a valid MiB value maps to bytes.
func TestParseComputeAppsMemoryMiB(t *testing.T) {
	tests := []struct {
		in   string
		want *int64
	}{
		{"[N/A]", nil},
		{"N/A", nil},
		{"", nil},
		{"-1", nil},
		{"abc", nil},
		{"0", ptr0()},
		{"1024", ptr64(1024 * 1024 * 1024)},
	}
	for _, tc := range tests {
		got := parseComputeAppsMemoryMiB(tc.in)
		if tc.want == nil {
			if got != nil {
				t.Fatalf("parse(%q)=%v, want nil", tc.in, *got)
			}
			continue
		}
		if got == nil || *got != *tc.want {
			gv := int64(-1)
			if got != nil {
				gv = *got
			}
			t.Fatalf("parse(%q)=%v, want %d", tc.in, gv, *tc.want)
		}
	}
}

func ptr0() *int64         { v := int64(0); return &v }
func ptr64(v int64) *int64 { return &v }
