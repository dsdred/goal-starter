// Package resource is the vendor-neutral resource observation model (ADR 026).
// It is pure Go and cross-platform: it makes no OS calls itself. Concrete
// vendor×OS providers live in internal/platform; this package imports platform
// for the provider seam, never the reverse (D-2). Monitoring is read-only and
// separate from Lifecycle and Scheduling (D-1).
package resource

import "context"

// Vendor identifies the hardware/source vendor (D-3).
type Vendor string

const (
	VendorNVIDIA Vendor = "nvidia"
	VendorAMD    Vendor = "amd"
	VendorIntel  Vendor = "intel"
	VendorApple  Vendor = "apple"
	VendorSystem Vendor = "system"
)

// ResourceType is an extensible metric enum (D-5). New types are additive and
// never break the slice-1 contract.
type ResourceType string

const (
	ResourceVRAMTotal ResourceType = "vram_total"
	ResourceVRAMUsed  ResourceType = "vram_used"
	ResourceVRAMFree  ResourceType = "vram_free"

	// System metrics (RES-03B). system_ram_available and cpu_logical_cores are
	// additive types under the D-5 extensibility clause; system RAM is never
	// GPU memory and is never summed with any GPU or unified total (D-4).
	ResourceSystemRAMTotal     ResourceType = "system_ram_total"
	ResourceSystemRAMAvailable ResourceType = "system_ram_available"
	ResourceSystemRAMUsed      ResourceType = "system_ram_used"
	ResourceCPULogicalCores    ResourceType = "cpu_logical_cores"
	ResourceCPUUtil            ResourceType = "cpu_util"

	// NVIDIA extended metrics (ADR 025 Amendment R-1, additive under ADR 026 D-5).
	// These are
	// distinct kinds from the VRAM metrics: GPU utilization is compute-core
	// occupancy (percent), NOT VRAM usage or bandwidth; temperature is the GPU
	// core temperature (milli-celsius), not CPU/memory/junction/hotspot; power is
	// the device's power draw (milliwatts), not system or power-limit. Each is
	// optional: an unsupported metric is an unavailable Reading, never a
	// measured zero, and its absence never downgrades the VRAM reading (D-7).
	ResourceGPUUtil        ResourceType = "gpu_util"
	ResourceGPUTemperature ResourceType = "gpu_temperature"
	ResourceGPUPower       ResourceType = "gpu_power"

	// ResourceProcessRSS is the per-process resident-set attribution reserved
	// by D-5 and ratified by ADR 026 Amendment A-026-1 (RES-05A). It is
	// accounting, not ownership: values are the OS charge to the verified PID
	// and are never summed across instances into system-RAM claims (A-6).
	ResourceProcessRSS ResourceType = "process_rss"
)

// Unit is the explicit unit of a Reading (D-5). Memory is bytes; utilization is
// percent; GPU temperature is milli-celsius and GPU power draw is milliwatts
// (exact integer units so a fractional source — 77.25 °C or 350.50 W — is
// preserved as 77250 mC or 350500 mW without truncation).
type Unit string

const (
	UnitBytes        Unit = "bytes"
	UnitPercent      Unit = "percent"
	UnitCount        Unit = "count"
	UnitMillicelsius Unit = "millicelsius"
	UnitMilliwatts   Unit = "milliwatts"
)

// Provenance distinguishes a measured counter from an estimate from absence
// (D-6). A measured zero IS a value; unavailable is nil, never 0 or -1.
type Provenance string

const (
	ProvenanceMeasured    Provenance = "measured"
	ProvenanceEstimated   Provenance = "estimated"
	ProvenanceUnavailable Provenance = "unavailable"
)

// MemoryClass is the kind of memory a device reports (D-4). A device reports
// either dedicated (+ optional shared) or unified, never both; the aggregator
// never sums across kinds.
type MemoryClass string

const (
	MemoryDedicated MemoryClass = "dedicated"
	MemoryShared    MemoryClass = "shared"
	MemoryUnified   MemoryClass = "unified"
)

// State is a report/provider outcome (D-7). Provider-level outcomes are ok /
// unavailable / measurement_failed; partial is an aggregate-only state reachable
// with ≥2 providers. unavailable (no source) ≠ measurement_failed (source broke).
type State string

const (
	StateOK                State = "ok"
	StatePartial           State = "partial"
	StateUnavailable       State = "unavailable"
	StateMeasurementFailed State = "measurement_failed"
)

// Reading is one metric value with explicit provenance (D-6). Value is nil
// (JSON null) when unavailable — never a fabricated 0 or -1.
type Reading struct {
	Value      *int64     `json:"value"`
	Unit       Unit       `json:"unit"`
	Provenance Provenance `json:"provenance"`
	Source     string     `json:"source"`
	Reason     string     `json:"reason,omitempty"`
}

// MeasuredReading builds a measured Reading from a real counter value (a
// measured zero is a value, D-6).
func MeasuredReading(value int64, unit Unit, source string) Reading {
	v := value
	return Reading{Value: &v, Unit: unit, Provenance: ProvenanceMeasured, Source: source}
}

// UnavailableReading builds an unavailable Reading: Value nil, bounded reason.
func UnavailableReading(unit Unit, source, reason string) Reading {
	return Reading{Value: nil, Unit: unit, Provenance: ProvenanceUnavailable, Source: source, Reason: reason}
}

// ResourceDevice is one enumerated device with a stable vendor-namespaced
// DeviceID (identity) and a current Index (position) (D-9).
type ResourceDevice struct {
	DeviceID    string                   `json:"device_id"`
	Index       int                      `json:"index"`
	Vendor      Vendor                   `json:"vendor"`
	Name        string                   `json:"name"`
	Driver      string                   `json:"driver"`
	MemoryClass MemoryClass              `json:"memory_class"`
	Resources   map[ResourceType]Reading `json:"resources"`
}

// CapabilityLevel is the three distinct capability levels for one metric (D-3):
// supported (static design fact), available (source addressable this request),
// sampled (value obtained this sample). They are never conflated.
type CapabilityLevel struct {
	Supported bool `json:"supported"`
	Available bool `json:"available"`
	Sampled   bool `json:"sampled"`
}

// ProviderCapabilities is the per-metric three-level capability matrix of one
// provider, derived within the current request from its single sample (D-3).
type ProviderCapabilities struct {
	Vendor  Vendor                           `json:"vendor"`
	Metrics map[ResourceType]CapabilityLevel `json:"metrics"`
}

// Capabilities is the provider's static supported-metric declaration (D-3
// supported level). It changes only when the provider implementation changes.
type Capabilities struct {
	Supported map[ResourceType]bool
}

// ProviderError is a bounded error entry for a provider that did not succeed
// (D-11): provider id, outcome state, bounded reason token — never raw text.
type ProviderError struct {
	Provider string `json:"provider"`
	State    State  `json:"state"`
	Reason   string `json:"reason"`
}

// ProviderReport is the outcome of one provider's single bounded sample.
// System is non-nil only for the system provider's successful sample (RES-03B).
// Processes is populated only by the process provider (RES-05A).
type ProviderReport struct {
	ProviderID string
	Vendor     Vendor
	State      State
	Devices    []ResourceDevice
	System     *SystemResources
	Processes  []ProcessReading
	// Association is non-nil only for the R-3.1 association provider; the
	// aggregator surfaces it on the report (exactly one such provider).
	Association  *Association
	Capabilities ProviderCapabilities
	Error        string
	SampledAt    string
}

// SystemResources is the machine-wide system RAM/CPU observation (D-8, D-11
// `system: { ram, cpu }`), populated by the system provider (RES-03B). It is
// nil (JSON null) when no system provider is wired or its sample did not
// succeed. System RAM is a distinct memory kind, never summed with GPU memory
// (D-4).
type SystemResources struct {
	RAM SystemRAM `json:"ram"`
	CPU SystemCPU `json:"cpu"`
}

// SystemRAM carries the machine physical-memory readings in bytes. Used is a
// named estimate (total - available), never a measured counter.
type SystemRAM struct {
	Total     Reading `json:"total"`
	Available Reading `json:"available"`
	Used      Reading `json:"used"`
}

// SystemCPU carries the logical-core count and the utilization rate between
// two counter samples (D-5), as an integer percent 0..100.
type SystemCPU struct {
	LogicalCores Reading `json:"logical_cores"`
	Utilization  Reading `json:"utilization"`
}

// ProcessReading is one per-process RSS attribution entry (ADR 026 Amendment
// A-026-1 A-1, RES-05A): the join key to the launch record plus the identity
// IDs, never a duplicate instance state. PID is a fact of the launch record,
// not a claim that it is still this instance's process. resources.process_rss
// is always present; its Reading is unavailable (value null), never a zero,
// whenever the A-3 identity composition did not confirm (D-6).
type ProcessReading struct {
	InstanceID      string                   `json:"instance_id"`
	ModelID         string                   `json:"model_id"`
	RuntimeID       string                   `json:"runtime_id"`
	PipelineID      string                   `json:"pipeline_id,omitempty"`
	PipelineEntryID string                   `json:"pipeline_entry_id,omitempty"`
	PID             int                      `json:"pid"`
	Resources       map[ResourceType]Reading `json:"resources"`
	// Owned is the R-3.1B process tree of this instance: the root PID first
	// (role "root"), then every confirmed owned descendant (role
	// "descendant") with its OWN observed executable path, start-time-backed
	// identity and per-process RSS reading. It is always present (never null):
	// a platform without a confirmed ownership mechanism lists the root only.
	Owned []OwnedProcessReading `json:"owned"`
}

// OwnedProcessReading is one process of an instance confirmed by the platform
// ownership mechanism (R-3.1B, ADR 026 A-026-2). Role is "root" for the
// instance's own PID and "descendant" for a confirmed owned child; a
// descendant's executable path and start time are its own observations, never
// inherited from the root, and its RSS is its own reading — a child's RSS is
// never summed into the model's RAM figure.
type OwnedProcessReading struct {
	PID        int     `json:"pid"`
	Role       string  `json:"role"`
	Executable string  `json:"executable,omitempty"`
	Memory     Reading `json:"memory"`
}

// Owned process roles on the R-3.1B wire.
const (
	OwnedRoleRoot       = "root"
	OwnedRoleDescendant = "descendant"
)

// AssociationStatus distinguishes the three R-3.1 association outcomes
// (D-9 / BACKLOG R-3.1): observed (≥1 verified association), none_observed
// (the association source sampled OK but reported no GoAl process holding a
// GPU — a healthy empty, NOT an error), and unavailable (no source / source
// broke / vendor without a compute-apps source). A healthy empty is never
// conflated with a source error (D-8).
type AssociationStatus string

const (
	AssocObserved     AssociationStatus = "observed"
	AssocNoneObserved AssociationStatus = "none_observed"
	AssocUnavailable  AssociationStatus = "unavailable"
)

// GpuAssociation is one (GPU ↔ GoAl process) edge of a process row (R-3.1).
// It carries the GPU's stable identity (DeviceID) plus its current Index/Name
// for display, and the per-(GPU,process) VRAM reading when the source reports
// it. Memory is nil-able: a [N/A] / unavailable value is an unavailable
// Reading, never a fabricated zero (D-6).
type GpuAssociation struct {
	DeviceID string  `json:"device_id"`
	GpuIndex int     `json:"gpu_index"`
	GpuName  string  `json:"gpu_name"`
	Memory   Reading `json:"memory"`
}

// ProcessGpuAssociation is one verified GoAl-instance → GPUs association
// (R-3.1, many-to-many). It is an OBSERVED association, never an ownership or
// placement claim (D-9): it does not say the instance's model layers live on
// or are computed by an associated GPU. Gpus is a non-empty slice (≥1 GPU);
// ProcessName is the source-reported executable name, a display hint only —
// the identity was verified by the kill-tier composition, never by this name.
type ProcessGpuAssociation struct {
	InstanceID      string           `json:"instance_id"`
	ModelID         string           `json:"model_id"`
	RuntimeID       string           `json:"runtime_id"`
	PipelineID      string           `json:"pipeline_id,omitempty"`
	PipelineEntryID string           `json:"pipeline_entry_id,omitempty"`
	PID             int              `json:"pid"`
	ProcessName     string           `json:"process_name,omitempty"`
	Gpus            []GpuAssociation `json:"gpus"`
	// MatchedPIDs is the additive R-3.1B field: the OS PIDs the source
	// actually observed holding a GPU for this instance — the root PID and/or
	// confirmed owned descendants. PID stays the instance root PID for
	// compatibility with existing clients.
	MatchedPIDs []int `json:"matched_pids,omitempty"`
}

// Association is the R-3.1 top-level block on ResourceReport: the observed
// GPU↔process mapping. It is nil (JSON null) only when no association-capable
// provider is wired at all; otherwise it is always present and self-describing
// via Status. Rows is empty (never null) when no association was observed.
type Association struct {
	Status AssociationStatus       `json:"status"`
	Rows   []ProcessGpuAssociation `json:"rows"`
	Reason string                  `json:"reason,omitempty"`
}

// ResourceReport is the universal API body (D-11). Devices and Processes are
// empty arrays never null; System is null unless the system provider succeeded
// (RES-03B); Association is null only when no association provider is wired
// (R-3.1); SampledAt is present only when state ok/partial (D-7).
type ResourceReport struct {
	State        State                           `json:"state"`
	Devices      []ResourceDevice                `json:"devices"`
	System       *SystemResources                `json:"system"`
	Processes    []ProcessReading                `json:"processes"`
	Association  *Association                    `json:"association"`
	Capabilities map[string]ProviderCapabilities `json:"capabilities"`
	SampledAt    string                          `json:"sampled_at,omitempty"`
	Errors       []ProviderError                 `json:"errors"`
	// OwnedSupport is the additive R-3.1B availability fact for the process
	// tree: "supported" when the platform offers a confirmed ownership
	// mechanism, "unavailable" when it does not (macOS). It is an availability
	// fact, never a failure of an existing mechanism.
	OwnedSupport string `json:"owned_support"`
}

// ResourceProvider is the seam the aggregator consumes (D-3). Implementations
// wrap a concrete platform provider; the HTTP handler never manages exec.Cmd.
type ResourceProvider interface {
	ID() string
	Vendor() Vendor
	Capabilities() Capabilities
	Sample(ctx context.Context) ProviderReport
}
