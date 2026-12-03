package resource

import (
	"context"

	"github.com/dsdred/goal/internal/platform"
)

// nvidiaProviderID is the stable provider id (D-3).
const nvidiaProviderID = "nvidia-smi"

// nvidiaSupportedMetrics is the static supported set (D-3 supported level): the
// three whole-GPU VRAM kinds plus the R-1 optional extended metrics (compute
// utilization, temperature, power draw). No per-process attribution (ADR 025 D-9).
var nvidiaSupportedMetrics = []ResourceType{
	ResourceVRAMTotal,
	ResourceVRAMUsed,
	ResourceVRAMFree,
	ResourceGPUUtil,
	ResourceGPUTemperature,
	ResourceGPUPower,
}

// nvidiaOptionalMetrics are the R-1 extended metrics that may be unsupported on
// a given device: a nil source value becomes an unavailable Reading (never a
// measured zero) and is not counted as sampled for that device.
var nvidiaOptionalMetrics = []ResourceType{
	ResourceGPUUtil,
	ResourceGPUTemperature,
	ResourceGPUPower,
}

// nvidiaMetricSource is the named nvidia-smi field behind each metric (D-9).
var nvidiaMetricSource = map[ResourceType]string{
	ResourceVRAMTotal:      "nvidia-smi memory.total",
	ResourceVRAMUsed:       "nvidia-smi memory.used",
	ResourceVRAMFree:       "nvidia-smi memory.free",
	ResourceGPUUtil:        "nvidia-smi utilization.gpu",
	ResourceGPUTemperature: "nvidia-smi temperature.gpu",
	ResourceGPUPower:       "nvidia-smi power.draw",
}

// nvidiaMetricUnit is the unit of each NVIDIA metric (D-5).
var nvidiaMetricUnit = map[ResourceType]Unit{
	ResourceVRAMTotal:      UnitBytes,
	ResourceVRAMUsed:       UnitBytes,
	ResourceVRAMFree:       UnitBytes,
	ResourceGPUUtil:        UnitPercent,
	ResourceGPUTemperature: UnitMillicelsius,
	ResourceGPUPower:       UnitMilliwatts,
}

// NvidiaAdapter is the first ResourceProvider (ADR 026 D-12/D-13): a pure-Go
// translation over the existing RES-02A platform.GpuProvider. It does not
// rewrite or re-launch nvidia-smi; it calls the wrapped provider's Sample exactly
// once per request and maps the report to the universal model. The provider's
// bounded / single-flight / no-cache behavior is unchanged.
type NvidiaAdapter struct {
	provider platform.GpuProvider
}

// NewNvidiaAdapter wraps an existing GPU provider (production:
// platform.NewNvidiaSmiProvider; tests: a fake or a fake-binary-backed provider).
func NewNvidiaAdapter(p platform.GpuProvider) *NvidiaAdapter {
	return &NvidiaAdapter{provider: p}
}

func (a *NvidiaAdapter) ID() string { return nvidiaProviderID }

func (a *NvidiaAdapter) Vendor() Vendor { return VendorNVIDIA }

// Capabilities returns the static supported-metric declaration (D-3).
func (a *NvidiaAdapter) Capabilities() Capabilities {
	supported := make(map[ResourceType]bool, len(nvidiaSupportedMetrics))
	for _, m := range nvidiaSupportedMetrics {
		supported[m] = true
	}
	return Capabilities{Supported: supported}
}

// Sample takes one bounded sample from the wrapped provider and derives the
// three-level capabilities from that same sample (D-3): available from the
// source-discovery outcome, sampled from the measurement outcome. No extra child
// is spawned to determine capabilities. A transient measurement failure leaves
// supported and available unchanged (only sampled becomes false).
func (a *NvidiaAdapter) Sample(ctx context.Context) ProviderReport {
	gr := a.provider.Sample(ctx)

	available := gr.State != platform.GpuStateUnavailable
	ok := gr.State == platform.GpuStateOK

	devices := []ResourceDevice{}
	if ok {
		for _, d := range gr.GPUs {
			devices = append(devices, nvidiaDevice(d))
		}
	}

	// Per-metric sampled level (D-3): a metric is sampled only if a value was
	// actually obtained for it. VRAM kinds are present on every device; the R-1
	// optional metrics are sampled only when at least one device reported a value.
	metrics := make(map[ResourceType]CapabilityLevel, len(nvidiaSupportedMetrics))
	for _, m := range nvidiaSupportedMetrics {
		metrics[m] = CapabilityLevel{
			Supported: true,
			Available: available,
			Sampled:   ok && metricSampled(m, devices),
		}
	}

	return ProviderReport{
		ProviderID:   nvidiaProviderID,
		Vendor:       VendorNVIDIA,
		State:        nvidiaState(gr.State),
		Devices:      devices,
		Capabilities: ProviderCapabilities{Vendor: VendorNVIDIA, Metrics: metrics},
		Error:        gr.Error,
		SampledAt:    gr.SampledAt,
	}
}

// nvidiaDevice maps one platform.GpuDevice to the universal model. VRAM kinds are
// always measured on an ok sample; the R-1 optional metrics map a nil source
// value to an unavailable Reading (never a measured zero).
func nvidiaDevice(d platform.GpuDevice) ResourceDevice {
	res := map[ResourceType]Reading{
		ResourceVRAMTotal: MeasuredReading(d.TotalBytes, UnitBytes, nvidiaMetricSource[ResourceVRAMTotal]),
		ResourceVRAMUsed:  MeasuredReading(d.UsedBytes, UnitBytes, nvidiaMetricSource[ResourceVRAMUsed]),
		ResourceVRAMFree:  MeasuredReading(d.FreeBytes, UnitBytes, nvidiaMetricSource[ResourceVRAMFree]),
	}
	setOptionalMetric(res, ResourceGPUUtil, d.UtilPercent, d.UtilReason)
	setOptionalMetric(res, ResourceGPUTemperature, d.TempMilliCelsius, d.TempReason)
	setOptionalMetric(res, ResourceGPUPower, d.PowerMilliwatts, d.PowerReason)
	return ResourceDevice{
		DeviceID:    d.UUID,
		Index:       d.Index,
		Vendor:      VendorNVIDIA,
		Name:        d.Name,
		Driver:      d.Driver,
		MemoryClass: MemoryDedicated,
		Resources:   res,
	}
}

// setOptionalMetric records an R-1 optional metric (R-1.3): a non-nil source
// value is measured (a measured zero is a value); a nil value is unavailable,
// carrying the reason mapped from the platform's bounded token so a
// device-reported "not a value" marker (nvidia_metric_unsupported) is never
// conflated with a present-but-invalid cell (nvidia_metric_invalid).
func setOptionalMetric(res map[ResourceType]Reading, m ResourceType, value *int64, reason string) {
	if value == nil {
		res[m] = UnavailableReading(nvidiaMetricUnit[m], nvidiaMetricSource[m], nvidiaMetricReason(reason))
		return
	}
	res[m] = MeasuredReading(*value, nvidiaMetricUnit[m], nvidiaMetricSource[m])
}

// nvidiaMetricReason maps the platform's bounded optional-metric reason to the
// universal reason code (R-1.3): GpuOptInvalid → nvidia_metric_invalid; anything
// else (GpuOptUnsupported, or the empty reason of the legacy 7-field form where
// the field is absent) → nvidia_metric_unsupported.
func nvidiaMetricReason(reason string) string {
	if reason == platform.GpuOptInvalid {
		return "nvidia_metric_invalid"
	}
	return "nvidia_metric_unsupported"
}

// metricSampled reports whether a value was obtained for m in this request (the
// D-3 sampled level): true when some device carries a non-nil reading for it.
func metricSampled(m ResourceType, devices []ResourceDevice) bool {
	for _, d := range devices {
		if r, present := d.Resources[m]; present && r.Value != nil {
			return true
		}
	}
	return false
}

// nvidiaState maps the RES-02A state vocabulary to the universal one. The legacy
// gpu_unavailable (no source) becomes unavailable; measurement_failed is preserved.
func nvidiaState(s string) State {
	switch s {
	case platform.GpuStateOK:
		return StateOK
	case platform.GpuStateUnavailable:
		return StateUnavailable
	default:
		return StateMeasurementFailed
	}
}
