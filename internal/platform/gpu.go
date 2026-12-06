package platform

import (
	"context"
	"errors"
	"math"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"
)

// GPU telemetry states (ADR 025 D-6). The endpoint always answers HTTP 200 and
// carries one of these in the body; gpu_unavailable is a normal healthy outcome
// (no NVIDIA hardware / driver), not a request or process failure.
const (
	GpuStateOK          = "ok"
	GpuStateUnavailable = "gpu_unavailable"
	GpuStateFailed      = "measurement_failed"
)

// The fixed nvidia-smi query (ADR 025 D-5, extended R-1). Args are passed as
// []string, never through a shell (D-1). nounits makes the memory columns plain
// MiB integers and power.draw a fractional watt value. The R-1 optional
// extension requests utilization.gpu (percent), temperature.gpu (celsius) and
// power.draw (watts); parseGpuCSV reads them tolerantly so an unsupported field
// never fails the sample.
const (
	gpuQueryArg  = "--query-gpu=index,uuid,name,driver_version,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu,power.draw"
	gpuFormatArg = "--format=csv,noheader,nounits"

	// gpuBaseQueryArg is the legacy 7-field query, retained as a bounded
	// compatibility fallback (R-1): if an older driver rejects the extended
	// query, the VRAM-only sample is re-run once with this query so the
	// existing VRAM monitoring never regresses.
	gpuBaseQueryArg = "--query-gpu=index,uuid,name,driver_version,memory.total,memory.used,memory.free"

	// gpuExtendedColumns is the field count of the extended query; gpuBaseColumns
	// is the legacy count. parseGpuCSV accepts exactly one of the two.
	gpuExtendedColumns = 10
	gpuBaseColumns     = 7
)

// Execution bounds (ADR 025 D-3). gpuDefaultTimeout is the fixed per-sample
// deadline; gpuWaitDelay bounds the wait for I/O closure after the child is
// killed so a timed-out sample never leaks the calling goroutine.
const (
	gpuDefaultTimeout = 5 * time.Second
	gpuWaitDelay      = 2 * time.Second
)

const mib = 1024 * 1024

// GpuDevice is one enumerated GPU with whole-GPU VRAM totals in bytes (D-5, D-9).
// UUID is the stable identity; Index is the current enumeration position (D-8).
//
// The optional extended metrics (UtilPercent, TempMilliCelsius, PowerMilliwatts,
// R-1) are in-memory only (json:"-") so the legacy GET /system/gpu wire contract
// (GpuReport serialized verbatim, ADR 025 D-12 / ADR 026 D-12) is unchanged.
// Each is a pointer: nil means the field was not a usable numeric value
// (unsupported / N/A / malformed) — distinct from a measured 0 — and the reader
// must treat nil as "not measured", never a zero.
type GpuDevice struct {
	UUID       string `json:"uuid"`
	Index      int    `json:"index"`
	Name       string `json:"name"`
	Driver     string `json:"driver"`
	TotalBytes int64  `json:"total_bytes"`
	UsedBytes  int64  `json:"used_bytes"`
	FreeBytes  int64  `json:"free_bytes"`

	// Optional extended metrics (R-1.2). A nil value is not a usable numeric;
	// the companion reason then carries the bounded classification (R-1.3).
	UtilPercent      *int64 `json:"-"` // utilization.gpu, percent (0-100)
	TempMilliCelsius *int64 `json:"-"` // temperature.gpu, milli-celsius (celsius*1000, rounded)
	PowerMilliwatts  *int64 `json:"-"` // power.draw, milliwatts (watts*1000, rounded)

	// R-1.3 optional-metric reasons: meaningful only when the corresponding
	// value above is nil — GpuOptUnsupported or GpuOptInvalid. In-memory only
	// (json:"-") so the legacy wire contract is unchanged (R-1.6).
	UtilReason  string `json:"-"`
	TempReason  string `json:"-"`
	PowerReason string `json:"-"`
}

// GpuReport is the complete outcome of one sample attempt (ADR 025 D-6). The
// three states fully encode every result, so the report is self-describing and
// the handler serializes it directly with HTTP 200 (D-4). GPUs is empty (never
// null) for the non-ok states; Error is a bounded token; SampledAt is present
// only with state ok (D-7).
type GpuReport struct {
	State     string      `json:"state"`
	GPUs      []GpuDevice `json:"gpus"`
	Error     string      `json:"error,omitempty"`
	SampledAt string      `json:"sampled_at,omitempty"`
}

// GpuProvider is the seam the HTTP handler delegates to (ADR 025 D-10). The
// subprocess stays inside internal/platform; the handler never manages exec.Cmd.
type GpuProvider interface {
	Sample(ctx context.Context) GpuReport
}

// NvidiaSmiProvider samples GPU state by invoking nvidia-smi directly (ADR 025
// D-1..D-9). It is caller-driven (no polling, no timer, no auto-retry), keeps at
// most one in-flight child (single-flight), and never caches a prior result.
type NvidiaSmiProvider struct {
	timeout time.Duration
	lookup  func() (string, error)

	mu       sync.Mutex
	inflight *gpuCall
	// appsInflight is the independent single-flight for the compute-apps
	// association sample (R-3.1), sharing the mutex but separate from the
	// VRAM sample's inflight so the two nvidia-smi children never contend.
	appsInflight *appsCall
}

// gpuCall is one shared in-flight sample. report is written before done is
// closed, so waiters observe it only after the happens-before edge of the close.
type gpuCall struct {
	done   chan struct{}
	report GpuReport
}

// NewNvidiaSmiProvider returns the production provider: platform binary
// discovery and the fixed 5 s deadline.
func NewNvidiaSmiProvider() *NvidiaSmiProvider {
	return &NvidiaSmiProvider{timeout: gpuDefaultTimeout, lookup: discoverNvidiaSmi}
}

// Sample returns one fresh GPU report. Concurrent callers share the single
// in-flight child and its deadline (D-3); a caller whose own context is cancelled
// stops waiting without disturbing the shared sample. There is no cache: every
// call either joins the current fresh sample or starts a new one (D-7).
func (p *NvidiaSmiProvider) Sample(ctx context.Context) GpuReport {
	p.mu.Lock()
	if c := p.inflight; c != nil {
		p.mu.Unlock()
		select {
		case <-c.done:
			return c.report
		case <-ctx.Done():
			return gpuFailed("request_cancelled")
		}
	}
	c := &gpuCall{done: make(chan struct{})}
	p.inflight = c
	p.mu.Unlock()

	c.report = p.measure()

	p.mu.Lock()
	p.inflight = nil
	p.mu.Unlock()
	close(c.done)
	return c.report
}

// measure runs the bounded nvidia-smi sample and maps the outcome to a state.
// The child runs under its own fixed deadline (independent of any single caller)
// so the shared sample has exactly one bounded lifetime; CommandContext kills it
// on expiry and WaitDelay bounds I/O closure (D-3). Output owns the single Wait
// (D-1).
//
// R-1: the primary query requests the extended fields (utilization/temperature/
// power). If that single child exits non-zero with the recognized signature of
// an older driver rejecting an extended field (R-1.4) — and only then — one
// bounded fallback re-runs the legacy 7-field query so the existing VRAM-only
// sample never regresses. The fallback runs at most once and is marker-gated,
// never a blind retry; a timeout, driver-unavailable or unrelated exit does not
// re-run the query.
func (p *NvidiaSmiProvider) measure() GpuReport {
	path, err := p.lookup()
	if err != nil || path == "" {
		return gpuUnavailable("nvidia_smi_not_found")
	}

	ctx, cancel := context.WithTimeout(context.Background(), p.timeout)
	defer cancel()

	report, retriable := p.runQuery(ctx, path, gpuQueryArg)
	if report.State == GpuStateOK || !retriable {
		return report
	}
	if base, _ := p.runQuery(ctx, path, gpuBaseQueryArg); base.State == GpuStateOK {
		return base
	}
	return report
}

// runQuery runs one nvidia-smi query with the given --query-gpu argument under
// the caller's context and maps the outcome to a report. The second result is
// true only for the one case where measure() is allowed the bounded legacy
// fallback: a non-driver non-zero exit (an older driver rejecting an extended
// field). Timeouts, driver-unavailable, exec errors and parse failures are all
// non-retriable.
func (p *NvidiaSmiProvider) runQuery(ctx context.Context, path, query string) (GpuReport, bool) {
	cmd := exec.CommandContext(ctx, path, query, gpuFormatArg)
	cmd.WaitDelay = gpuWaitDelay
	out, err := cmd.Output()

	if ctx.Err() == context.DeadlineExceeded {
		return gpuFailed("measurement_timeout"), false
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			// Non-zero exit is classified by stderr, never by a numeric code (D-2).
			if isNoDriverStderr(string(exitErr.Stderr)) {
				return gpuUnavailable("nvidia_driver_unavailable"), false
			}
			// The bounded legacy fallback is authorized only by the recognized
			// signature of an older driver rejecting the R-1 extended field
			// (R-1.4); any other non-driver exit does not re-run the query.
			retriable := isUnrecognizedFieldStderr(string(exitErr.Stderr))
			return gpuFailed("nvidia_smi_exit_error"), retriable
		}
		return gpuFailed("nvidia_smi_exec_error"), false
	}

	devices, parseErr := parseGpuCSV(string(out))
	if parseErr != nil {
		return gpuFailed(parseErr.Error()), false
	}
	if len(devices) == 0 {
		return gpuUnavailable("no_devices"), false
	}
	return GpuReport{
		State:     GpuStateOK,
		GPUs:      devices,
		SampledAt: time.Now().UTC().Format(time.RFC3339Nano),
	}, false
}

// Bounded parse-failure tokens (D-6): never raw cell content or process text.
var (
	errMalformedCSV    = errors.New("malformed_csv")
	errInvalidNumeric  = errors.New("invalid_numeric_field")
	errMissingIdentity = errors.New("missing_gpu_identity")
)

// parseGpuCSV strictly parses the noheader CSV. Every device row must carry
// either the legacy seven columns or the extended ten columns (R-1); any other
// width is malformed. The seven mandatory columns are parsed exactly as before —
// a required numeric field that is N/A or unparseable fails the whole report
// (measurement_failed), and partial/zero totals are never ok (D-5). The three
// extended columns (utilization/temperature/power) are OPTIONAL and parsed
// tolerantly: an unsupported (N/A / [N/A] / Not Supported), empty or malformed
// value leaves that metric nil (unavailable downstream) and never fails the
// sample and never becomes a measured zero (R-1.3).
func parseGpuCSV(s string) ([]GpuDevice, error) {
	devices := []GpuDevice{}
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Split(line, ",")
		if len(fields) != gpuBaseColumns && len(fields) != gpuExtendedColumns {
			return nil, errMalformedCSV
		}
		for i := range fields {
			fields[i] = strings.TrimSpace(fields[i])
		}

		index, err := strconv.Atoi(fields[0])
		if err != nil || index < 0 {
			return nil, errInvalidNumeric
		}
		uuid := fields[1]
		if uuid == "" || uuid == "N/A" {
			return nil, errMissingIdentity
		}
		name := fields[2]
		driver := fields[3]
		if name == "" || driver == "" {
			return nil, errMalformedCSV
		}
		total, err := parseMiB(fields[4])
		if err != nil {
			return nil, errInvalidNumeric
		}
		used, err := parseMiB(fields[5])
		if err != nil {
			return nil, errInvalidNumeric
		}
		free, err := parseMiB(fields[6])
		if err != nil {
			return nil, errInvalidNumeric
		}

		dev := GpuDevice{
			UUID:       uuid,
			Index:      index,
			Name:       name,
			Driver:     driver,
			TotalBytes: total,
			UsedBytes:  used,
			FreeBytes:  free,
		}
		if len(fields) == gpuExtendedColumns {
			// Optional extended metrics (R-1.3): nil + bounded reason on any
			// unsupported/invalid value; never a failure and never a fabricated
			// zero.
			dev.UtilPercent, dev.UtilReason = parseGpuPercent(fields[7])
			dev.TempMilliCelsius, dev.TempReason = parseGpuTempMilliCelsius(fields[8])
			dev.PowerMilliwatts, dev.PowerReason = parseGpuPowerMilliwatts(fields[9])
		} else {
			// Legacy 7-field form: the extended metrics were not queried, so they
			// are absent ⇒ unsupported (not invalid) for this device (R-1.3).
			dev.UtilReason = GpuOptUnsupported
			dev.TempReason = GpuOptUnsupported
			dev.PowerReason = GpuOptUnsupported
		}
		devices = append(devices, dev)
	}
	return devices, nil
}

// Optional-metric reasons (R-1.3): bounded tokens carried on GpuDevice when an
// extended metric value is nil. Meaningful only with a nil value.
//
//   - GpuOptUnsupported: the source did not return a usable value — a "not a
//
//     value" marker (N/A / [N/A] / Not Supported), an empty cell, or a field the
//     query did not ask for (the legacy 7-column form). This is a fact about
//     THIS source's response, NOT a proven hardware capability limitation: a
//     driver may omit a field for reasons beyond absence of the sensor, so a UI
//     presents it as "unavailable", never as "hardware not supported".
//
//   - GpuOptInvalid: the source returned a present-but-unusable value
//
//     (non-numeric / negative / out of the int64 range) that could not be
//     trusted.
//
// In-memory only (json:"-"); the resource adapter maps them to universal reason
// codes (nvidia_metric_unsupported / nvidia_metric_invalid), and the legacy wire
// contract never sees them (R-1.6).
const (
	GpuOptUnsupported = "unsupported"
	GpuOptInvalid     = "invalid"
)

// gpuUnsupported reports whether a cell is one of the nvidia-smi "not a value"
// markers (R-1). Empty cells and the parenthesized [N/A] form are also treated
// as unsupported.
func gpuUnsupported(s string) bool {
	switch s {
	case "", "N/A", "[N/A]", "Not Supported", "[Not Supported]":
		return true
	}
	return false
}

// parseGpuPercent reads an optional utilization.gpu cell (percent, 0-100). It
// returns nil for any unsupported, malformed, negative or >100 value so the
// metric is unavailable rather than failing the sample or becoming zero
// (R-1.3). The reason distinguishes an unsupported marker/empty cell
// (GpuOptUnsupported) from a present-but-invalid value (GpuOptInvalid).
func parseGpuPercent(s string) (*int64, string) {
	if gpuUnsupported(s) {
		return nil, GpuOptUnsupported
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 || n > 100 {
		return nil, GpuOptInvalid
	}
	v := int64(n)
	return &v, ""
}

// parseGpuTempMilliCelsius reads an optional temperature.gpu cell and returns it
// as an exact integer milli-celsius value (Celsius × 1000), mirroring the GPU
// power fixed-point conversion (R-1). nvidia-smi reports temperature as a DECIMAL
// celsius value (e.g. "77.25"), so the cell is parsed as a float64 and rounded to
// whole milli-celsius (77.25 → 77250); the previous integer-only parser rejected
// every decimal reading as invalid. A measured 0.0 °C is a value (0). There is
// deliberately no upper bound: an integer degree reading is a value on its own
// authority, and an arbitrary "plausibility" cap would discard a valid
// measurement (R-1.3). Same tolerant reason contract as parseGpuPercent: an
// unsupported marker / empty cell is unavailable (GpuOptUnsupported); a
// present-but-unusable value — non-numeric, negative, non-finite, or whose
// milli-celsius result cannot fit a non-negative int64 — is GpuOptInvalid.
func parseGpuTempMilliCelsius(s string) (*int64, string) {
	if gpuUnsupported(s) {
		return nil, GpuOptUnsupported
	}
	c, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(c) || math.IsInf(c, 0) || c < 0 {
		return nil, GpuOptInvalid
	}
	// Convert in float64 first and bound-check before the int64 conversion:
	// c*1000 can overflow to +Inf, and a finite product past the int64 range
	// would make int64(...) undefined (a wrapped value), so both are invalid.
	// 2^63 is the smallest float64 strictly above math.MaxInt64, so mc >= 2^63
	// rejects every value the int64 conversion cannot represent.
	const int64Ceil = 1 << 63
	mc := math.Round(c * 1000)
	if math.IsInf(mc, 0) || mc >= int64Ceil {
		return nil, GpuOptInvalid
	}
	v := int64(mc)
	return &v, ""
}

// parseGpuPowerMilliwatts reads an optional power.draw cell. nvidia-smi reports
// power as a fractional watt value (e.g. "350.50"); it is converted to an exact
// integer milliwatt value (rounded, watts×1000) so no fractional draw is
// silently truncated (R-1.3). A measured 0.0 W is a value. Non-finite values
// (e.g. "Inf"/"NaN"), negatives, and values whose milliwatt result does not fit
// a non-negative int64 are invalid, not fabricated or wrapped values.
func parseGpuPowerMilliwatts(s string) (*int64, string) {
	if gpuUnsupported(s) {
		return nil, GpuOptUnsupported
	}
	w, err := strconv.ParseFloat(s, 64)
	if err != nil || math.IsNaN(w) || math.IsInf(w, 0) || w < 0 {
		return nil, GpuOptInvalid
	}
	// Convert in float64 first and bound-check before the int64 conversion:
	// w*1000 can overflow to +Inf, and a finite product past the int64 range
	// would make int64(...) undefined (a wrapped value), so both are invalid.
	// 2^63 is the smallest float64 strictly above math.MaxInt64, so mw >= 2^63
	// rejects every value the int64 conversion cannot represent.
	const int64Ceil = 1 << 63
	mw := math.Round(w * 1000)
	if math.IsInf(mw, 0) || mw >= int64Ceil {
		return nil, GpuOptInvalid
	}
	v := int64(mw)
	return &v, ""
}

// parseMiB converts a nounits MiB cell to bytes. N/A, empty, negative or
// non-numeric cells are rejected (D-5 defensive parsing).
func parseMiB(s string) (int64, error) {
	if s == "" || s == "N/A" {
		return 0, errInvalidNumeric
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 0 {
		return 0, errInvalidNumeric
	}
	return n * mib, nil
}

// isNoDriverStderr classifies a non-zero exit as gpu_unavailable when stderr
// reports the driver/device is unusable (D-2). The markers are bounded substrings;
// the exit code itself is never trusted as a stable value.
func isNoDriverStderr(s string) bool {
	lower := strings.ToLower(s)
	for _, marker := range []string{
		"couldn't communicate with the nvidia driver",
		"no devices were found",
		"nvidia driver is not loaded",
		"failed to initialize nvml",
		"driver/library version mismatch",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

// isUnrecognizedFieldStderr reports whether a non-zero exit carries the bounded
// signature of an older driver rejecting the R-1 extended field (e.g.
// "Invalid field utilization.gpu"). Only this outcome authorizes the one bounded
// legacy fallback (R-1.4); the exit code is never trusted as a stable value (D-2).
func isUnrecognizedFieldStderr(s string) bool {
	lower := strings.ToLower(s)
	for _, marker := range []string{
		"invalid field",
		"unknown field",
		"not a valid field",
		"unrecognized field",
	} {
		if strings.Contains(lower, marker) {
			return true
		}
	}
	return false
}

func gpuUnavailable(reason string) GpuReport {
	return GpuReport{State: GpuStateUnavailable, GPUs: []GpuDevice{}, Error: reason}
}

func gpuFailed(reason string) GpuReport {
	return GpuReport{State: GpuStateFailed, GPUs: []GpuDevice{}, Error: reason}
}

// discoverNvidiaSmi resolves the binary once per sample attempt (D-2) via the
// platform-specific lookup.
func discoverNvidiaSmi() (string, error) {
	return lookupNvidiaSmi()
}
