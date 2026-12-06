package platform

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"
)

// fakeGpu is the package-scoped fake nvidia-smi binary, built once for the test
// runner's GOOS/GOARCH. Each test copies it into its own t.TempDir with a sibling
// spec.json, so runs are isolated and no process-global environment is mutated.
var fakeGpu struct {
	once sync.Once
	dir  string
	path string
	err  error
}

func fakeGpuExeName() string {
	if runtime.GOOS == "windows" {
		return "nvidia-smi.exe"
	}
	return "nvidia-smi"
}

func buildFakeGpu() {
	dir, err := os.MkdirTemp("", "goal-fake-gpu-")
	if err != nil {
		fakeGpu.err = err
		return
	}
	fakeGpu.dir = dir
	fakeGpu.path = filepath.Join(dir, fakeGpuExeName())
	cmd := exec.Command("go", "build", "-o", fakeGpu.path, "./testdata/fakegpu")
	if out, buildErr := cmd.CombinedOutput(); buildErr != nil {
		fakeGpu.err = fmt.Errorf("go build fakegpu: %w\n%s", buildErr, out)
	}
}

func cleanupFakeGpu() error {
	if fakeGpu.dir == "" {
		return fakeGpu.err
	}
	if err := os.RemoveAll(fakeGpu.dir); err != nil {
		return err
	}
	return fakeGpu.err
}

type gpuSpec struct {
	CSV string `json:"csv"`
	// ComputeAppsCSV is the --query-compute-apps body (R-3.1), served
	// independently of CSV by the fake.
	ComputeAppsCSV string `json:"compute_apps_csv"`
	Stderr         string `json:"stderr"`
	ExitCode       int    `json:"exit_code"`
	SleepMS        int    `json:"sleep_ms"`
	Hang           bool   `json:"hang"`
	// RejectExtended models an older nvidia-smi that rejects the R-1 extended
	// fields (see the fake).
	RejectExtended bool `json:"reject_extended"`
}

func writeGpuSpec(t *testing.T, dir string, s gpuSpec) {
	t.Helper()
	data, err := json.Marshal(s)
	if err != nil {
		t.Fatalf("marshal spec: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "spec.json"), data, 0o644); err != nil {
		t.Fatalf("write spec: %v", err)
	}
}

// newFakeGpuProvider builds a real NvidiaSmiProvider whose discovery resolves to
// a per-test copy of the fake executable, exercising the real exec.CommandContext
// + parse + kill path without NVIDIA hardware (ADR 025 C-2).
func newFakeGpuProvider(t *testing.T, timeout time.Duration, s gpuSpec) (*NvidiaSmiProvider, string) {
	t.Helper()
	fakeGpu.once.Do(buildFakeGpu)
	if fakeGpu.err != nil {
		t.Fatalf("build fakegpu: %v", fakeGpu.err)
	}
	dir := t.TempDir()
	exe := filepath.Join(dir, fakeGpuExeName())
	data, err := os.ReadFile(fakeGpu.path)
	if err != nil {
		t.Fatalf("read fakegpu binary: %v", err)
	}
	if err := os.WriteFile(exe, data, 0o755); err != nil {
		t.Fatalf("write fakegpu copy: %v", err)
	}
	// Warm-up separation (2026-12-06 stabilization, TEST-FLAKE-DIAG-01): the
	// FIRST execution of a fresh exe copy pays the Windows process-creation
	// cost (image load / AV scan). Measured with an instrumented replica over
	// 150 fresh copies: cold p50 ≈ 0.97 s, max 3.99 s under 16-way CPU load —
	// above the 1.5-3 s deadlines several tests use; the provider then reports
	// its own context deadline (measurement_timeout, gpu.go checks ctx.Err()
	// before the child's exit) or the deadline-killed child never reaches its
	// runs.txt append (runs = N-1) — exactly the two observed flake
	// signatures, reproduced 15/25 under load with the fix absent. A warm-up
	// run on the SAME exe path with a harmless spec absorbs the cold start
	// (warm re-run measured ~3-7× faster). The warm run's runs.txt line is
	// removed, so every run-count assertion still sees only the measured
	// children; no assertion is weakened and no production code is touched.
	writeGpuSpec(t, dir, gpuSpec{})
	warmCtx, warmCancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer warmCancel()
	_ = exec.CommandContext(warmCtx, exe).Run()
	if err := os.Remove(filepath.Join(dir, "runs.txt")); err != nil && !os.IsNotExist(err) {
		t.Fatalf("remove warm-up runs.txt: %v", err)
	}
	writeGpuSpec(t, dir, s)
	p := &NvidiaSmiProvider{timeout: timeout, lookup: func() (string, error) { return exe, nil }}
	return p, dir
}

func gpuRunCount(t *testing.T, dir string) int {
	t.Helper()
	data, err := os.ReadFile(filepath.Join(dir, "runs.txt"))
	if os.IsNotExist(err) {
		return 0
	}
	if err != nil {
		t.Fatalf("read runs.txt: %v", err)
	}
	return len(strings.Fields(strings.TrimSpace(string(data))))
}

const validTwoGPU = "0, GPU-aaa, NVIDIA GeForce RTX 4090, 555.99, 24576, 1024, 23552\n" +
	"1, GPU-bbb, NVIDIA GeForce RTX 3080, 555.99, 10240, 512, 9728\n"

// validTwoGPUExt is the R-1 extended (10-column) form of validTwoGPU.
const validTwoGPUExt = "0, GPU-aaa, NVIDIA GeForce RTX 4090, 555.99, 24576, 1024, 23552, 87, 63, 350.50\n" +
	"1, GPU-bbb, NVIDIA GeForce RTX 3080, 555.99, 10240, 512, 9728, 12, 41, 210.25\n"

func TestGpuProviderValidMultiGPU(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{CSV: validTwoGPU})
	r := p.Sample(context.Background())

	if r.State != GpuStateOK {
		t.Fatalf("state = %q, want ok (error=%q)", r.State, r.Error)
	}
	if r.Error != "" {
		t.Fatalf("ok report carries error %q", r.Error)
	}
	if len(r.GPUs) != 2 {
		t.Fatalf("len(gpus) = %d, want 2", len(r.GPUs))
	}
	if r.SampledAt == "" {
		t.Fatal("ok report missing sampled_at")
	}
	if _, err := time.Parse(time.RFC3339Nano, r.SampledAt); err != nil {
		t.Fatalf("sampled_at %q is not RFC3339Nano: %v", r.SampledAt, err)
	}

	d0 := r.GPUs[0]
	if d0.UUID != "GPU-aaa" || d0.Index != 0 || d0.Name != "NVIDIA GeForce RTX 4090" || d0.Driver != "555.99" {
		t.Fatalf("device0 identity = %+v", d0)
	}
	if d0.TotalBytes != 24576*mib || d0.UsedBytes != 1024*mib || d0.FreeBytes != 23552*mib {
		t.Fatalf("device0 bytes = %+v", d0)
	}
	d1 := r.GPUs[1]
	if d1.UUID != "GPU-bbb" || d1.Index != 1 || d1.TotalBytes != 10240*mib {
		t.Fatalf("device1 = %+v", d1)
	}
	if d0.UUID == d1.UUID {
		t.Fatal("multi-GPU UUIDs are not distinct")
	}
}

func TestGpuProviderNAFieldFails(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{CSV: "0, GPU-aaa, Name, 555.99, 24576, N/A, 23552\n"})
	r := p.Sample(context.Background())
	if r.State != GpuStateFailed || r.Error != "invalid_numeric_field" {
		t.Fatalf("state/error = %q/%q, want measurement_failed/invalid_numeric_field", r.State, r.Error)
	}
	if len(r.GPUs) != 0 || r.SampledAt != "" {
		t.Fatalf("failed report must have empty gpus and no sampled_at: %+v", r)
	}
}

func TestGpuProviderMalformedFails(t *testing.T) {
	// Warm-up absorbs the cold first execution of the fresh exe copy (Windows
	// process creation / AV scan can exceed a tight deadline); the cache-free
	// provider re-executes the child for the semantics check. 5s = gpuDefaultTimeout.
	p, dir := newFakeGpuProvider(t, 5*time.Second, gpuSpec{CSV: validTwoGPU})
	if warm := p.Sample(context.Background()); warm.State != GpuStateOK {
		t.Fatalf("warm-up state/error = %q/%q, want ok", warm.State, warm.Error)
	}
	writeGpuSpec(t, dir, gpuSpec{CSV: "0, GPU-aaa, Name\n"})
	r := p.Sample(context.Background())
	if r.State != GpuStateFailed || r.Error != "malformed_csv" {
		t.Fatalf("state/error = %q/%q (runs=%d), want measurement_failed/malformed_csv", r.State, r.Error, gpuRunCount(t, dir))
	}
}

func TestGpuProviderMissingBinaryUnavailable(t *testing.T) {
	p := &NvidiaSmiProvider{timeout: time.Second, lookup: func() (string, error) { return "", exec.ErrNotFound }}
	r := p.Sample(context.Background())
	if r.State != GpuStateUnavailable || r.Error != "nvidia_smi_not_found" {
		t.Fatalf("state/error = %q/%q, want gpu_unavailable/nvidia_smi_not_found", r.State, r.Error)
	}
	if len(r.GPUs) != 0 || r.SampledAt != "" {
		t.Fatalf("unavailable report must have empty gpus and no sampled_at: %+v", r)
	}
}

func TestGpuProviderNoDriverExitUnavailable(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{
		Stderr:   "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver. Make sure that the latest NVIDIA driver is installed and running.",
		ExitCode: 9,
	})
	r := p.Sample(context.Background())
	if r.State != GpuStateUnavailable || r.Error != "nvidia_driver_unavailable" {
		t.Fatalf("state/error = %q/%q, want gpu_unavailable/nvidia_driver_unavailable", r.State, r.Error)
	}
}

func TestGpuProviderUnclassifiedExitFails(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{Stderr: "unexpected internal error", ExitCode: 1})
	r := p.Sample(context.Background())
	if r.State != GpuStateFailed || r.Error != "nvidia_smi_exit_error" {
		t.Fatalf("state/error = %q/%q, want measurement_failed/nvidia_smi_exit_error", r.State, r.Error)
	}
}

func TestGpuProviderEmptyOutputUnavailable(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{CSV: "", ExitCode: 0})
	r := p.Sample(context.Background())
	if r.State != GpuStateUnavailable || r.Error != "no_devices" {
		t.Fatalf("state/error = %q/%q, want gpu_unavailable/no_devices", r.State, r.Error)
	}
}

func TestGpuProviderTimeoutKillsChild(t *testing.T) {
	// The deadline must exceed process-startup latency (notably on Windows) so
	// the child reaches its hang loop and is then killed by the timeout.
	p, dir := newFakeGpuProvider(t, 2*time.Second, gpuSpec{Hang: true})
	start := time.Now()
	r := p.Sample(context.Background())
	elapsed := time.Since(start)

	if r.State != GpuStateFailed || r.Error != "measurement_timeout" {
		t.Fatalf("state/error = %q/%q, want measurement_failed/measurement_timeout", r.State, r.Error)
	}
	if elapsed > 6*time.Second {
		t.Fatalf("hanging child not bounded: took %v", elapsed)
	}
	if n := gpuRunCount(t, dir); n != 1 {
		t.Fatalf("runs = %d, want 1", n)
	}
}

func TestGpuProviderSingleFlight(t *testing.T) {
	p, dir := newFakeGpuProvider(t, 5*time.Second, gpuSpec{SleepMS: 300, CSV: validTwoGPU})
	const n = 8
	reports := make([]GpuReport, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			reports[i] = p.Sample(context.Background())
		}(i)
	}
	wg.Wait()

	for i, r := range reports {
		if r.State != GpuStateOK {
			t.Fatalf("caller %d state = %q, want ok", i, r.State)
		}
		if r.SampledAt != reports[0].SampledAt {
			t.Fatalf("caller %d sampled_at = %q, want shared %q (not single-flight)", i, r.SampledAt, reports[0].SampledAt)
		}
	}
	if got := gpuRunCount(t, dir); got != 1 {
		t.Fatalf("concurrent callers spawned %d children, want 1 (single-flight)", got)
	}
}

func TestGpuProviderNoCache(t *testing.T) {
	p, dir := newFakeGpuProvider(t, 3*time.Second, gpuSpec{CSV: validTwoGPU})
	r1 := p.Sample(context.Background())
	if r1.State != GpuStateOK {
		t.Fatalf("first sample state = %q, want ok", r1.State)
	}

	// A subsequent failed read must never return the prior ok (D-7).
	writeGpuSpec(t, dir, gpuSpec{CSV: "0, GPU-aaa, Name, 555.99, 24576, N/A, 23552\n"})
	r2 := p.Sample(context.Background())
	if r2.State != GpuStateFailed {
		t.Fatalf("second sample state = %q, want measurement_failed (no stale ok)", r2.State)
	}
	if r2.SampledAt != "" || len(r2.GPUs) != 0 {
		t.Fatalf("failed read leaked prior success: %+v", r2)
	}

	// A fresh ok carries a new timestamp, never the stored one.
	writeGpuSpec(t, dir, gpuSpec{CSV: validTwoGPU})
	r3 := p.Sample(context.Background())
	if r3.State != GpuStateOK {
		t.Fatalf("third sample state = %q, want ok", r3.State)
	}
	if r3.SampledAt == r1.SampledAt {
		t.Fatalf("sampled_at reused across samples (%q) — cached", r3.SampledAt)
	}
}

func TestGpuProviderWaiterCancellation(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 5*time.Second, gpuSpec{SleepMS: 600, CSV: validTwoGPU})
	ownerDone := make(chan GpuReport, 1)
	go func() { ownerDone <- p.Sample(context.Background()) }()

	// Wait until the owner's sample is the in-flight call, deterministically.
	deadline := time.Now().Add(3 * time.Second)
	for {
		p.mu.Lock()
		inflight := p.inflight
		p.mu.Unlock()
		if inflight != nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("owner sample never became in-flight")
		}
		time.Sleep(time.Millisecond)
	}

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	r := p.Sample(ctx)
	if r.State != GpuStateFailed || r.Error != "request_cancelled" {
		t.Fatalf("cancelled waiter state/error = %q/%q, want measurement_failed/request_cancelled", r.State, r.Error)
	}

	// The shared sample is undisturbed and still completes ok.
	owner := <-ownerDone
	if owner.State != GpuStateOK {
		t.Fatalf("owner state = %q, want ok (waiter cancellation disturbed the shared sample)", owner.State)
	}
}

func TestParseGpuCSVStrict(t *testing.T) {
	cases := []struct {
		name    string
		csv     string
		wantErr error
		wantN   int
	}{
		{"valid", "0, GPU-x, Name, 555.99, 1, 1, 0\n", nil, 1},
		{"valid extended 10col", "0, GPU-x, Name, 555.99, 1, 1, 0, 50, 30, 12.5\n", nil, 1},
		{"extended unsupported optionals", "0, GPU-x, Name, 555.99, 1, 1, 0, N/A, [N/A], N/A\n", nil, 1},
		{"blank lines skipped", "\n\n0, GPU-x, Name, 555.99, 1, 1, 0\n\n", nil, 1},
		{"negative index", "-1, GPU-x, Name, 555.99, 1, 1, 0\n", errInvalidNumeric, 0},
		{"non-numeric index", "abc, GPU-x, Name, 555.99, 1, 1, 0\n", errInvalidNumeric, 0},
		{"empty uuid", "0, , Name, 555.99, 1, 1, 0\n", errMissingIdentity, 0},
		{"uuid N/A", "0, N/A, Name, 555.99, 1, 1, 0\n", errMissingIdentity, 0},
		{"empty name", "0, GPU-x, , 555.99, 1, 1, 0\n", errMalformedCSV, 0},
		{"empty driver", "0, GPU-x, Name, , 1, 1, 0\n", errMalformedCSV, 0},
		{"total N/A", "0, GPU-x, Name, 555.99, N/A, 1, 0\n", errInvalidNumeric, 0},
		{"used N/A", "0, GPU-x, Name, 555.99, 1, N/A, 0\n", errInvalidNumeric, 0},
		{"free N/A", "0, GPU-x, Name, 555.99, 1, 1, N/A\n", errInvalidNumeric, 0},
		{"negative memory", "0, GPU-x, Name, 555.99, 1, -1, 0\n", errInvalidNumeric, 0},
		{"too few columns", "0, GPU-x, Name, 555.99, 1, 1\n", errMalformedCSV, 0},
		{"too many columns", "0, GPU-x, Name, 555.99, 1, 1, 0, extra\n", errMalformedCSV, 0},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			devices, err := parseGpuCSV(tc.csv)
			if tc.wantErr != nil {
				if err != tc.wantErr {
					t.Fatalf("err = %v, want %v", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if len(devices) != tc.wantN {
				t.Fatalf("len = %d, want %d", len(devices), tc.wantN)
			}
		})
	}
}

func TestParseMiBConversion(t *testing.T) {
	got, err := parseMiB("1")
	if err != nil || got != 1048576 {
		t.Fatalf("parseMiB(1) = %d, %v; want 1048576, nil", got, err)
	}
	got, err = parseMiB("24576")
	if err != nil || got != 24576*1024*1024 {
		t.Fatalf("parseMiB(24576) = %d, %v", got, err)
	}
	if _, err := parseMiB("N/A"); err != errInvalidNumeric {
		t.Fatalf("parseMiB(N/A) err = %v, want errInvalidNumeric", err)
	}
}

// TestParseGpuCSVOptionalMetrics pins the tolerant parsing of the R-1 extended
// columns: usable values parse, unsupported/malformed/out-of-range values are
// nil (never a fabricated zero), and the mandatory columns are unaffected. The
// reason distinguishes a device-reported "not a value" marker (unsupported) from
// a present-but-invalid cell (invalid) — the R-1.3 A/C distinction.
func TestParseGpuCSVOptionalMetrics(t *testing.T) {
	cases := []struct {
		name        string
		csv         string
		wantUtil    *int64
		wantUtilRsn string
		wantTemp    *int64
		wantTempRsn string
		wantPowerMW *int64
		wantPwrRsn  string
	}{
		{"all present", "0, GPU-x, Name, 555.99, 1, 1, 0, 50, 30, 12.5\n", i64p(50), "", i64p(30000), "", i64p(12500), ""},
		{"measured zero util", "0, GPU-x, Name, 555.99, 1, 1, 0, 0, 30, 7.0\n", i64p(0), "", i64p(30000), "", i64p(7000), ""},
		{"unsupported util", "0, GPU-x, Name, 555.99, 1, 1, 0, N/A, 30, 7.0\n", nil, GpuOptUnsupported, i64p(30000), "", i64p(7000), ""},
		{"bracketed N/A temp", "0, GPU-x, Name, 555.99, 1, 1, 0, 50, [N/A], 7.0\n", i64p(50), "", nil, GpuOptUnsupported, i64p(7000), ""},
		{"not supported power", "0, GPU-x, Name, 555.99, 1, 1, 0, 50, 30, Not Supported\n", i64p(50), "", i64p(30000), "", nil, GpuOptUnsupported},
		{"malformed util", "0, GPU-x, Name, 555.99, 1, 1, 0, abc, 30, 7.0\n", nil, GpuOptInvalid, i64p(30000), "", i64p(7000), ""},
		{"util over 100", "0, GPU-x, Name, 555.99, 1, 1, 0, 150, 30, 7.0\n", nil, GpuOptInvalid, i64p(30000), "", i64p(7000), ""},
		{"malformed power", "0, GPU-x, Name, 555.99, 1, 1, 0, 50, 30, xxx\n", i64p(50), "", i64p(30000), "", nil, GpuOptInvalid},
		{"empty optionals", "0, GPU-x, Name, 555.99, 1, 1, 0, , , \n", nil, GpuOptUnsupported, nil, GpuOptUnsupported, nil, GpuOptUnsupported},
		{"temp high measured", "0, GPU-x, Name, 555.99, 1, 1, 0, 50, 200, 7.0\n", i64p(50), "", i64p(200000), "", i64p(7000), ""},
		{"temp negative", "0, GPU-x, Name, 555.99, 1, 1, 0, 50, -5, 7.0\n", i64p(50), "", nil, GpuOptInvalid, i64p(7000), ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			devs, err := parseGpuCSV(tc.csv)
			if err != nil {
				t.Fatalf("unexpected err: %v", err)
			}
			if len(devs) != 1 {
				t.Fatalf("len = %d, want 1", len(devs))
			}
			d := devs[0]
			if !ptrEq(d.UtilPercent, tc.wantUtil) || d.UtilReason != tc.wantUtilRsn {
				t.Fatalf("util = %v/%q, want %v/%q", ptrVal(d.UtilPercent), d.UtilReason, ptrVal(tc.wantUtil), tc.wantUtilRsn)
			}
			if !ptrEq(d.TempMilliCelsius, tc.wantTemp) || d.TempReason != tc.wantTempRsn {
				t.Fatalf("temp = %v/%q, want %v/%q", ptrVal(d.TempMilliCelsius), d.TempReason, ptrVal(tc.wantTemp), tc.wantTempRsn)
			}
			if !ptrEq(d.PowerMilliwatts, tc.wantPowerMW) || d.PowerReason != tc.wantPwrRsn {
				t.Fatalf("power = %v/%q, want %v/%q", ptrVal(d.PowerMilliwatts), d.PowerReason, ptrVal(tc.wantPowerMW), tc.wantPwrRsn)
			}
			// Mandatory columns remain valid.
			if d.TotalBytes != 1048576 || d.UUID != "GPU-x" {
				t.Fatalf("mandatory fields changed: %+v", d)
			}
		})
	}
}

// (D): a fractional watt value converts to an exact integer milliwatt value with
// round-half-up rounding, never a truncated watt.
func TestParseGpuPowerRounding(t *testing.T) {
	cases := []struct {
		in   string
		want int64
	}{
		{"350.50", 350500},
		{"2", 2000},
		{"0.0005", 1}, // 0.5 mW rounds to 1
		{"12.25", 12250},
		{"7.0", 7000},
	}
	for _, tc := range cases {
		got, reason := parseGpuPowerMilliwatts(tc.in)
		if reason != "" {
			t.Fatalf("parseGpuPowerMilliwatts(%q) reason = %q, want measured (empty)", tc.in, reason)
		}
		if !ptrEq(got, i64p(tc.want)) {
			t.Fatalf("parseGpuPowerMilliwatts(%q) = %v, want %d", tc.in, ptrVal(got), tc.want)
		}
	}
	if got, reason := parseGpuPowerMilliwatts("N/A"); got != nil || reason != GpuOptUnsupported {
		t.Fatalf("unsupported power = %v/%q, want nil/unsupported", ptrVal(got), reason)
	}
	if got, reason := parseGpuPowerMilliwatts("-3"); got != nil || reason != GpuOptInvalid {
		t.Fatalf("negative power = %v/%q, want nil/invalid", ptrVal(got), reason)
	}
	if got, reason := parseGpuPowerMilliwatts("NaN"); got != nil || reason != GpuOptInvalid {
		t.Fatalf("non-finite power = %v/%q, want nil/invalid", ptrVal(got), reason)
	}
	if got, reason := parseGpuPowerMilliwatts("Inf"); got != nil || reason != GpuOptInvalid {
		t.Fatalf("non-finite power = %v/%q, want nil/invalid", ptrVal(got), reason)
	}
	// Finite values whose milliwatt result cannot fit a non-negative int64 are
	// invalid, not wrapped: 9.3e15 W rounds to 9.3e18 mW (> 2^63), and a value
	// whose watt*1000 product overflows float64 to +Inf is likewise invalid.
	if got, reason := parseGpuPowerMilliwatts("9.3e15"); got != nil || reason != GpuOptInvalid {
		t.Fatalf("out-of-int64 power = %v/%q, want nil/invalid", ptrVal(got), reason)
	}
	if got, reason := parseGpuPowerMilliwatts("1e306"); got != nil || reason != GpuOptInvalid {
		t.Fatalf("overflowing power = %v/%q, want nil/invalid", ptrVal(got), reason)
	}
}

// TestParseGpuTempMilliCelsius pins the corrected fixed-point temperature parser
// (A–L): real Owner decimals, integers, measured zero, fractional precision,
// tolerant unsupported markers, and full numeric validation (malformed, negative,
// non-finite, multiplication overflow, out-of-int64-range) with the exact
// unsupported/invalid reason contract. There is deliberately no upper temperature
// bound.
func TestParseGpuTempMilliCelsius(t *testing.T) {
	valid := []struct {
		in   string
		want int64
	}{
		// A. actual Owner hardware values (nvidia-smi COMMAND 1 & 2).
		{"72.30", 72300}, {"60.08", 60080}, {"77.25", 77250}, {"63.49", 63490},
		// B. integer temperatures.
		{"64", 64000}, {"200", 200000},
		// C. measured zero is a value, not nil.
		{"0", 0}, {"0.0", 0}, {"0.00", 0},
		// D. fractional precision and deterministic rounding (>3 digits).
		{"0.5", 500}, {"2.5", 2500}, {"1.999", 1999}, {"12.3456", 12346}, {"9.9999", 10000},
		// D-tie. exact .5 mC boundary (a float64-tie, not an approximation):
		// 45.0005 × 1000 == 45000.5 and 41.0005 × 1000 == 41000.5 are both exact.
		// math.Round ties half AWAY FROM ZERO ⇒ 45001 / 41001; a half-to-even rule
		// would give 45000 / 41000 (both integer parts are even). These pin the
		// tie-break direction — a swap of math.Round for math.RoundToEven fails here.
		{"45.0005", 45001}, {"41.0005", 41001},
		// Go's ParseFloat accepts a trailing dot, so "77." is a valid 77.0.
		{"77.", 77000},
		// L. a large but safely representable value (9e15 mC < 2^63).
		{"9000000000000.0", 9000000000000000},
	}
	for _, tc := range valid {
		got, reason := parseGpuTempMilliCelsius(tc.in)
		if reason != "" || !ptrEq(got, i64p(tc.want)) {
			t.Fatalf("parseGpuTempMilliCelsius(%q) = %v/%q, want %d/measured", tc.in, ptrVal(got), reason, tc.want)
		}
	}
	// E. unsupported source markers → unavailable (GpuOptUnsupported), never a zero.
	for _, in := range []string{"N/A", "[N/A]", "Not Supported", "[Not Supported]", ""} {
		if got, reason := parseGpuTempMilliCelsius(in); got != nil || reason != GpuOptUnsupported {
			t.Fatalf("unsupported temp %q = %v/%q, want nil/unsupported", in, ptrVal(got), reason)
		}
	}
	// G. malformed present values → invalid (GpuOptInvalid).
	for _, in := range []string{"abc", "77.25x", "12.34.56"} {
		if got, reason := parseGpuTempMilliCelsius(in); got != nil || reason != GpuOptInvalid {
			t.Fatalf("malformed temp %q = %v/%q, want nil/invalid", in, ptrVal(got), reason)
		}
	}
	// H. negative temperatures are invalid per the existing NVIDIA metric contract.
	for _, in := range []string{"-5", "-0.5"} {
		if got, reason := parseGpuTempMilliCelsius(in); got != nil || reason != GpuOptInvalid {
			t.Fatalf("negative temp %q = %v/%q, want nil/invalid", in, ptrVal(got), reason)
		}
	}
	// I. non-finite values are invalid.
	for _, in := range []string{"NaN", "Inf", "-Inf"} {
		if got, reason := parseGpuTempMilliCelsius(in); got != nil || reason != GpuOptInvalid {
			t.Fatalf("non-finite temp %q = %v/%q, want nil/invalid", in, ptrVal(got), reason)
		}
	}
	// J. finite input whose milli-celsius result overflows float64 to +Inf is invalid.
	if got, reason := parseGpuTempMilliCelsius("1e306"); got != nil || reason != GpuOptInvalid {
		t.Fatalf("overflowing temp 1e306 = %v/%q, want nil/invalid", ptrVal(got), reason)
	}
	// K. a finite value whose milli-celsius result is beyond int64 representability is invalid.
	if got, reason := parseGpuTempMilliCelsius("1e16"); got != nil || reason != GpuOptInvalid {
		t.Fatalf("out-of-int64 temp 1e16 = %v/%q, want nil/invalid", ptrVal(got), reason)
	}
}

// (A): the provider surfaces the extended metrics on a full 10-column sample.
func TestGpuProviderExtendedMetrics(t *testing.T) {
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{CSV: validTwoGPUExt})
	r := p.Sample(context.Background())
	if r.State != GpuStateOK {
		t.Fatalf("state = %q, want ok (error=%q)", r.State, r.Error)
	}
	d0 := r.GPUs[0]
	if !ptrEq(d0.UtilPercent, i64p(87)) || !ptrEq(d0.TempMilliCelsius, i64p(63000)) || !ptrEq(d0.PowerMilliwatts, i64p(350500)) {
		t.Fatalf("device0 extended = util=%v temp=%v power=%v, want 87/63/350500",
			ptrVal(d0.UtilPercent), ptrVal(d0.TempMilliCelsius), ptrVal(d0.PowerMilliwatts))
	}
}

// Bounded older-driver compatibility (R-1.4): when the extended query is
// rejected by the driver, the legacy 7-field query is re-run once and the VRAM
// sample is preserved; the extended metrics are then unavailable.
func TestGpuProviderOlderDriverFallback(t *testing.T) {
	p, dir := newFakeGpuProvider(t, 3*time.Second, gpuSpec{
		CSV:            validTwoGPU,
		RejectExtended: true,
	})
	// Warm-up separation (2026-12-06 round-3 diagnosis): the measured Sample
	// runs BOTH children under one shared 3 s budget. A cold first execution of
	// the fresh exe copy (Windows process creation / AV scan — instrumented
	// replica measured p50 ≈ 0.6 s idle, ≈ 1.2 s under full-suite load, max
	// > 2.5 s) can consume that budget; the base fallback is then killed by the
	// deadline (measurement_timeout) and measure() masks that result by
	// returning the extended child's own exit_error report — the exact flake
	// shape observed at the state assertion below. A warm-up Sample on the SAME
	// exe path with a generous deadline absorbs the cold start (instrumented
	// replica: masked failures 4/150 under load → 0/150, warm child start
	// p50 ≈ 85 ms). The measured provider keeps its 3 s budget and every
	// semantic assertion is unchanged; only the run count becomes a delta —
	// the warm-up itself consumes exactly two children.
	exe := filepath.Join(dir, fakeGpuExeName())
	warm := &NvidiaSmiProvider{timeout: 15 * time.Second, lookup: func() (string, error) { return exe, nil }}
	if w := warm.Sample(context.Background()); w.State != GpuStateOK {
		t.Fatalf("warm-up state/error = %q/%q, want ok", w.State, w.Error)
	}
	warmRuns := gpuRunCount(t, dir)
	if warmRuns != 2 {
		t.Fatalf("warm-up runs = %d, want 2 (extended rejected + base fallback)", warmRuns)
	}
	r := p.Sample(context.Background())
	if r.State != GpuStateOK {
		t.Fatalf("state = %q, want ok after fallback (error=%q)", r.State, r.Error)
	}
	d0 := r.GPUs[0]
	if d0.TotalBytes != 24576*mib {
		t.Fatalf("fallback vram_total = %d, want the measured VRAM value", d0.TotalBytes)
	}
	// The base query carries no extended columns ⇒ unavailable, not zero.
	if d0.UtilPercent != nil || d0.TempMilliCelsius != nil || d0.PowerMilliwatts != nil {
		t.Fatalf("fallback extended metrics = %v/%v/%v, want all nil",
			ptrVal(d0.UtilPercent), ptrVal(d0.TempMilliCelsius), ptrVal(d0.PowerMilliwatts))
	}
	// Absent (7-field) ⇒ unsupported reason, never invalid (R-1.3).
	if d0.UtilReason != GpuOptUnsupported || d0.TempReason != GpuOptUnsupported || d0.PowerReason != GpuOptUnsupported {
		t.Fatalf("fallback reasons = %q/%q/%q, want all unsupported", d0.UtilReason, d0.TempReason, d0.PowerReason)
	}
	// Exactly two children in the MEASURED sample: the rejected extended query
	// + the base fallback (delta over the warm-up's two runs).
	if n := gpuRunCount(t, dir) - warmRuns; n != 2 {
		t.Fatalf("measured runs = %d, want 2 (extended rejected + base fallback)", n)
	}
}

// TestGpuProviderNoFallbackOnUnrelatedExit pins R-1.4: a non-driver non-zero
// exit that is NOT a recognized field-rejection signature must not trigger the
// legacy fallback — exactly one child runs, and the failure is preserved.
func TestGpuProviderNoFallbackOnUnrelatedExit(t *testing.T) {
	p, dir := newFakeGpuProvider(t, 3*time.Second, gpuSpec{
		Stderr:   "unexpected internal error",
		ExitCode: 1,
	})
	r := p.Sample(context.Background())
	if r.State != GpuStateFailed || r.Error != "nvidia_smi_exit_error" {
		t.Fatalf("state/error = %q/%q, want measurement_failed/nvidia_smi_exit_error", r.State, r.Error)
	}
	if n := gpuRunCount(t, dir); n != 1 {
		t.Fatalf("runs = %d, want 1 (no fallback on an unrelated exit)", n)
	}
}

// TestGpuProviderNoFallbackOnDriverUnavailable pins R-1.4: a driver-unavailable
// exit is classified gpu_unavailable and must not trigger the legacy fallback.
func TestGpuProviderNoFallbackOnDriverUnavailable(t *testing.T) {
	p, dir := newFakeGpuProvider(t, 3*time.Second, gpuSpec{
		Stderr:   "NVIDIA-SMI has failed because it couldn't communicate with the NVIDIA driver.",
		ExitCode: 9,
	})
	r := p.Sample(context.Background())
	if r.State != GpuStateUnavailable || r.Error != "nvidia_driver_unavailable" {
		t.Fatalf("state/error = %q/%q, want gpu_unavailable/nvidia_driver_unavailable", r.State, r.Error)
	}
	if n := gpuRunCount(t, dir); n != 1 {
		t.Fatalf("runs = %d, want 1 (no fallback on driver-unavailable)", n)
	}
}

// TestGpuProviderFallbackSharesDeadline pins R-1.4: the rejected extended query
// and the base fallback run under one shared deadline (no per-attempt reset).
// The extended query rejects immediately, then the base query is killed by the
// remaining shared budget; the total wall time stays within one deadline.
func TestGpuProviderFallbackSharesDeadline(t *testing.T) {
	// 2026-12-06 (R-3.1 Part B): the fixture budget was raised 1.5s -> 2.5s.
	// Measured cause (cold-start replica + post-fix residual logs): under CPU
	// saturation the first measured child's spawn tail (warm p50 ~0.1s, max
	// ~1.2s at 8 burners, worse at 16) can exceed a 1.5s budget, producing a
	// measurement_timeout on the extended query even though the shared-deadline
	// semantics are correct. The base child's SleepMS 5000 still exceeds any
	// budget below it, so the semantics pinned here are unchanged; all three
	// assertions below are byte-identical. The 4s elapsed bound keeps discriminating
	// a reset deadline (a reset would take ~2x the budget = ~5s > 4s; at the old
	// 1.5s budget a reset took ~3s and was NOT caught by that bound). This is a
	// test fixture value only; production timeouts (gpuDefaultTimeout 5s) are
	// untouched.
	const timeout = 2500 * time.Millisecond
	p, dir := newFakeGpuProvider(t, timeout, gpuSpec{
		CSV:            validTwoGPU,
		SleepMS:        5000,
		RejectExtended: true,
	})
	start := time.Now()
	r := p.Sample(context.Background())
	elapsed := time.Since(start)

	// The base fallback also fails (it exceeds the shared budget), so measure()
	// returns the extended query's own error; the observable guarantee is that
	// the whole attempt stays within one shared deadline, not two.
	if r.State != GpuStateFailed || r.Error != "nvidia_smi_exit_error" {
		t.Fatalf("state/error = %q/%q, want measurement_failed/nvidia_smi_exit_error", r.State, r.Error)
	}
	if elapsed > 4*time.Second {
		t.Fatalf("shared deadline not respected: took %v (a reset deadline would let the base query run a second full budget)", elapsed)
	}
	if n := gpuRunCount(t, dir); n != 2 {
		t.Fatalf("runs = %d, want 2 (rejected extended + base)", n)
	}
}

// TestGpuTempDecimalHardware pins the corrected parsing of the physical Owner
// CSV (2× RTX 5060 Ti, driver 621.24): decimal Celsius temperatures (77.25 /
// 63.49) now parse to exact milli-celsius values (77250 / 63490) with the other
// extended metrics intact. This is the deterministic regression for the GPU
// temperature defect, where the previous integer-only parser rejected both
// decimal readings as invalid.
func TestGpuTempDecimalHardware(t *testing.T) {
	ownerCSV := "0, GPU-45b825c3-189f-4ae5-ccb2-fcc216836b95, NVIDIA GeForce RTX 5060 Ti, 621.24, 16311, 15334, 717, 87, 77.25, 139.76\n" +
		"1, GPU-533dfe81-5abf-797b-3abe-d97ed3fc6bf1, NVIDIA GeForce RTX 5060 Ti, 621.24, 16311, 13350, 2701, 64, 63.49, 136.23\n"
	devs, err := parseGpuCSV(ownerCSV)
	if err != nil {
		t.Fatalf("parseGpuCSV(owner CSV) = err %v", err)
	}
	if len(devs) != 2 {
		t.Fatalf("len(devs) = %d, want 2", len(devs))
	}
	// GPU 0.
	d0 := devs[0]
	if d0.UUID != "GPU-45b825c3-189f-4ae5-ccb2-fcc216836b95" || d0.Index != 0 || d0.Name != "NVIDIA GeForce RTX 5060 Ti" || d0.Driver != "621.24" {
		t.Fatalf("gpu0 identity = %+v", d0)
	}
	if d0.TotalBytes != 16311*mib || d0.UsedBytes != 15334*mib || d0.FreeBytes != 717*mib {
		t.Fatalf("gpu0 vram bytes = %+v (source MiB preserved, free NOT recomputed)", d0)
	}
	if !ptrEq(d0.UtilPercent, i64p(87)) {
		t.Fatalf("gpu0 util = %v, want 87", ptrVal(d0.UtilPercent))
	}
	if !ptrEq(d0.TempMilliCelsius, i64p(77250)) || d0.TempReason != "" {
		t.Fatalf("gpu0 temperature = %v/%q, want 77250 millicelsius (measured)", ptrVal(d0.TempMilliCelsius), d0.TempReason)
	}
	if !ptrEq(d0.PowerMilliwatts, i64p(139760)) {
		t.Fatalf("gpu0 power = %v, want 139760 milliwatts", ptrVal(d0.PowerMilliwatts))
	}
	// GPU 1 (a distinct, independent fractional reading).
	d1 := devs[1]
	if d1.UUID != "GPU-533dfe81-5abf-797b-3abe-d97ed3fc6bf1" || d1.Index != 1 {
		t.Fatalf("gpu1 identity = %+v", d1)
	}
	if d1.TotalBytes != 16311*mib || d1.UsedBytes != 13350*mib || d1.FreeBytes != 2701*mib {
		t.Fatalf("gpu1 vram bytes = %+v", d1)
	}
	if !ptrEq(d1.UtilPercent, i64p(64)) {
		t.Fatalf("gpu1 util = %v, want 64", ptrVal(d1.UtilPercent))
	}
	if !ptrEq(d1.TempMilliCelsius, i64p(63490)) || d1.TempReason != "" {
		t.Fatalf("gpu1 temperature = %v/%q, want 63490 millicelsius (measured)", ptrVal(d1.TempMilliCelsius), d1.TempReason)
	}
	if !ptrEq(d1.PowerMilliwatts, i64p(136230)) {
		t.Fatalf("gpu1 power = %v, want 136230 milliwatts", ptrVal(d1.PowerMilliwatts))
	}
}

// (N + O): one GPU's invalid temperature never affects another GPU's valid
// reading, and an invalid temperature never discards the sibling VRAM, identity,
// utilization or power of its own GPU.
func TestGpuProviderMixedTempValidInvalid(t *testing.T) {
	// GPU 0 has a valid fractional temperature; GPU 1 has an invalid (malformed)
	// one. Both GPUs must still parse and the report stays ok.
	csv := "0, GPU-aaa, NVIDIA GeForce RTX 5060 Ti, 621.24, 16311, 15334, 717, 87, 77.25, 139.76\n" +
		"1, GPU-bbb, NVIDIA GeForce RTX 5060 Ti, 621.24, 16311, 13350, 2701, 64, garbage, 136.23\n"
	p, _ := newFakeGpuProvider(t, 3*time.Second, gpuSpec{CSV: csv})
	r := p.Sample(context.Background())
	if r.State != GpuStateOK {
		t.Fatalf("state = %q, want ok (one invalid temp never downgrades the report)", r.State)
	}
	if len(r.GPUs) != 2 {
		t.Fatalf("len(gpus) = %d, want 2", len(r.GPUs))
	}
	g0 := r.GPUs[0]
	if !ptrEq(g0.TempMilliCelsius, i64p(77250)) {
		t.Fatalf("gpu0 temp = %v, want 77250 (a sibling's invalid temp is independent)", ptrVal(g0.TempMilliCelsius))
	}
	g1 := r.GPUs[1]
	// The invalid temperature is unavailable (invalid), never a zero.
	if !ptrEq(g1.TempMilliCelsius, nil) || g1.TempReason != GpuOptInvalid {
		t.Fatalf("gpu1 temp = %v/%q, want nil/invalid", ptrVal(g1.TempMilliCelsius), g1.TempReason)
	}
	// The GPU 1 sibling metrics are fully preserved.
	if g1.UUID != "GPU-bbb" || g1.TotalBytes != 16311*mib || g1.UsedBytes != 13350*mib || g1.FreeBytes != 2701*mib {
		t.Fatalf("gpu1 identity/vram not preserved with an invalid temp: %+v", g1)
	}
	if !ptrEq(g1.UtilPercent, i64p(64)) || !ptrEq(g1.PowerMilliwatts, i64p(136230)) {
		t.Fatalf("gpu1 util/power not preserved with an invalid temp: util=%v power=%v",
			ptrVal(g1.UtilPercent), ptrVal(g1.PowerMilliwatts))
	}
}

// i64p / ptrEq / ptrVal are small test helpers for the *int64 optional metrics.
func i64p(v int64) *int64 { return &v }

func ptrEq(a, b *int64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func ptrVal(p *int64) any {
	if p == nil {
		return nil
	}
	return *p
}
