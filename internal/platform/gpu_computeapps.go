package platform

import (
	"context"
	"errors"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

// Per-process GPU compute association (R-3.1, ADR 025 D-9 / BACKLOG R-3.1).
// nvidia-smi --query-compute-apps reports which processes hold a GPU context
// and on which GPU. This is an OBSERVED association, never an ownership or
// placement claim (D-9): it says nothing about which model's layers live on or
// are computed by an associated GPU. The query is a separate, independent
// nvidia-smi child from the VRAM query (gpu.go); its failure never affects the
// VRAM sample, and it reuses the same bounded / single-flight / no-cache
// machinery (D-3).

// gpuComputeAppsQueryArg requests the per-process association fields
// (R-3.1). nounits keeps used_gpu_memory a plain MiB integer. process_name is
// a display hint only — it is never an identity anchor (the kill-tier
// composition is applied against the tracked instance, not this name).
const gpuComputeAppsQueryArg = "--query-compute-apps=gpu_uuid,pid,process_name,used_gpu_memory"

// GpuComputeAppsRow is one parsed compute-apps row. GPUUUID is the stable GPU
// identity (the same UUID the VRAM sample exposes as a device id). UsedMemory
// is nil when the source returned a "not a value" marker ([N/A], common on
// Windows WDDM), an empty cell, or an invalid value — never a fabricated 0
// (D-6). A measured 0 is a value.
type GpuComputeAppsRow struct {
	GPUUUID     string
	PID         int
	ProcessName string
	UsedMemory  *int64 // bytes, or nil when unavailable
}

// GpuAppsReport is the outcome of one compute-apps sample. State uses the same
// three-state vocabulary as the VRAM sample. Rows is empty (never nil) for the
// non-ok states; an ok sample with zero rows is a healthy "no association"
// (distinct from unavailable).
type GpuAppsReport struct {
	State     string
	Rows      []GpuComputeAppsRow
	Error     string
	SampledAt string
}

// GpuAppsSampler samples the per-process GPU compute association (R-3.1). It
// is caller-driven: no polling, no timer, no cache.
type GpuAppsSampler interface {
	SampleComputeApps(ctx context.Context) GpuAppsReport
}

// appsCall is one shared in-flight compute-apps sample (single-flight, D-3).
type appsCall struct {
	done   chan struct{}
	report GpuAppsReport
}

// SampleComputeApps runs one bounded nvidia-smi --query-compute-apps sample.
// Concurrent callers share the single in-flight child and its deadline,
// independent of the VRAM sample's single-flight (a slow association query
// never delays the VRAM read, and vice versa). A caller whose context is
// cancelled stops waiting without disturbing the shared sample.
func (p *NvidiaSmiProvider) SampleComputeApps(ctx context.Context) GpuAppsReport {
	p.mu.Lock()
	if c := p.appsInflight; c != nil {
		p.mu.Unlock()
		select {
		case <-c.done:
			return c.report
		case <-ctx.Done():
			return gpuAppsFailed("request_cancelled")
		}
	}
	c := &appsCall{done: make(chan struct{})}
	p.appsInflight = c
	p.mu.Unlock()

	c.report = p.measureComputeApps(ctx)

	p.mu.Lock()
	p.appsInflight = nil
	p.mu.Unlock()
	close(c.done)
	return c.report
}

// measureComputeApps runs the bounded query and maps the outcome to a report.
// It mirrors runQuery's classification: missing binary / no driver →
// unavailable; timeout / exec / parse error → measurement_failed. An ok sample
// may carry zero rows (no process holds a GPU context) — that is a healthy
// "no association observed", not an error.
func (p *NvidiaSmiProvider) measureComputeApps(ctx context.Context) GpuAppsReport {
	path, err := p.lookup()
	if err != nil || path == "" {
		return gpuAppsUnavailable("nvidia_smi_not_found")
	}

	ctx, cancel := context.WithTimeout(ctx, p.timeout)
	defer cancel()

	cmd := exec.CommandContext(ctx, path, gpuComputeAppsQueryArg, gpuFormatArg)
	cmd.WaitDelay = gpuWaitDelay
	out, err := cmd.Output()

	if ctx.Err() == context.DeadlineExceeded {
		return gpuAppsFailed("measurement_timeout")
	}
	if err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			if isNoDriverStderr(string(exitErr.Stderr)) {
				return gpuAppsUnavailable("nvidia_driver_unavailable")
			}
			return gpuAppsFailed("nvidia_smi_exit_error")
		}
		return gpuAppsFailed("nvidia_smi_exec_error")
	}

	rows, parseErr := parseComputeAppsCSV(string(out))
	if parseErr != nil {
		return gpuAppsFailed(parseErr.Error())
	}
	return GpuAppsReport{
		State:     GpuStateOK,
		Rows:      rows,
		SampledAt: time.Now().UTC().Format(time.RFC3339Nano),
	}
}

// parseComputeAppsCSV parses the noheader CSV from --query-compute-apps.
// Every row has exactly four columns (gpu_uuid, pid, process_name,
// used_gpu_memory). An empty body yields an empty (non-nil) row slice — a
// healthy "no association". A malformed row width or an unparseable
// gpu_uuid/pid fails the sample (bounded tokens, never raw cell text, D-6).
// used_gpu_memory is parsed tolerantly: a [N/A]/empty/invalid cell leaves
// UsedMemory nil (unavailable), never a fabricated zero.
func parseComputeAppsCSV(s string) ([]GpuComputeAppsRow, error) {
	rows := []GpuComputeAppsRow{}
	for _, line := range strings.Split(s, "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		fields := strings.Split(line, ",")
		if len(fields) != 4 {
			return nil, errMalformedCSV
		}
		for i := range fields {
			fields[i] = strings.TrimSpace(fields[i])
		}
		gpuUUID := fields[0]
		if gpuUUID == "" || gpuUUID == "N/A" {
			return nil, errMissingIdentity
		}
		pid, err := strconv.Atoi(fields[1])
		if err != nil || pid <= 0 {
			return nil, errInvalidNumeric
		}
		rows = append(rows, GpuComputeAppsRow{
			GPUUUID:     gpuUUID,
			PID:         pid,
			ProcessName: fields[2],
			UsedMemory:  parseComputeAppsMemoryMiB(fields[3]),
		})
	}
	return rows, nil
}

// parseComputeAppsMemoryMiB reads the used_gpu_memory cell (MiB, nounits) into
// bytes, or nil when it is not a usable value. A [N/A]/empty cell is
// unavailable (the common WDDM case); a negative or non-numeric cell is also
// nil (invalid), never a fabricated zero. A measured 0 is 0 bytes.
func parseComputeAppsMemoryMiB(s string) *int64 {
	if gpuUnsupported(s) {
		return nil
	}
	n, err := strconv.ParseInt(s, 10, 64)
	if err != nil || n < 0 {
		return nil
	}
	v := n * mib
	return &v
}

func gpuAppsUnavailable(reason string) GpuAppsReport {
	return GpuAppsReport{State: GpuStateUnavailable, Rows: []GpuComputeAppsRow{}, Error: reason}
}

func gpuAppsFailed(reason string) GpuAppsReport {
	return GpuAppsReport{State: GpuStateFailed, Rows: []GpuComputeAppsRow{}, Error: reason}
}
