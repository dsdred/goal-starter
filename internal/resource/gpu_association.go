package resource

import (
	"context"

	"github.com/dsdred/goal/internal/platform"
)

// Per-process GPU compute association (R-3.1, ADR 025 D-9 / BACKLOG R-3.1).
//
// GpuAssociationProvider is the R-3.1 association ResourceProvider: it joins the
// nvidia-smi --query-compute-apps source (platform.GpuAppsSampler) to the tracked
// GoAl instances (InstanceAttributor), verifying each PID against its launch
// identity with the same kill-tier composition the recovery and per-process RSS
// paths use (platform.IdentityVerifier). The result is an OBSERVED many-to-many
// association, never an ownership or placement claim (D-9): it says nothing about
// which model's layers live on or are computed by an associated GPU.
//
// Vendor-neutrality lives in the model (Association), not here: today the only
// compute-apps source is nvidia-smi, so a vendor without one reports unavailable
// and the UI falls back to the per-device view. The join and identity logic are
// source-agnostic and would serve any future vendor's compute-apps source.
//
// State is deliberately decoupled from the aggregate report state: the provider
// returns ok only when the association source itself sampled cleanly, and
// unavailable (NOT measurement_failed) when it did not — so an additional-source
// failure can never push the report to partial/failed and break the main GPU
// telemetry (R-3.1). Fine-grained availability is carried by Association.Status,
// where an empty successful result (none_observed) is never conflated with a
// source error (unavailable) (D-8).

const gpuAssociationProviderID = "gpu-association"

const (
	// assocMemorySource names the nvidia-smi field behind the per-edge VRAM.
	assocMemorySource = "nvidia-smi used_gpu_memory"
	// assocMemoryUnavailable is the bounded reason for a [N/A]/unusable
	// per-process VRAM cell — never a fabricated zero (D-6).
	assocMemoryUnavailable = "nvidia_compute_apps_memory_unavailable"
	// assocReasonSourceUnavailable is the bounded reason when no compute-apps
	// source is addressable (no nvidia-smi, or a non-NVIDIA vendor).
	assocReasonSourceUnavailable = "nvidia_compute_apps_unavailable"
)

// GpuAssociationProvider produces the R-3.1 observed GPU↔process association.
// It is caller-driven: no polling, no cache; the sampler, the instance snapshot
// and the identity checks all run inside the current request.
type GpuAssociationProvider struct {
	sampler  platform.GpuAppsSampler
	attrib   InstanceAttributor
	verifier platform.IdentityVerifier
	owned    OwnedAttributor
}

// NewGpuAssociationProvider wraps the compute-apps source, the tracked-instance
// seam and the identity verifier.
func NewGpuAssociationProvider(s platform.GpuAppsSampler, a InstanceAttributor, v platform.IdentityVerifier) *GpuAssociationProvider {
	return &GpuAssociationProvider{sampler: s, attrib: a, verifier: v}
}

// NewGpuAssociationProviderWithOwned wraps the same seams plus the R-3.1B
// confirmed-owned-process seam: a compute-apps PID may then match a confirmed
// descendant of an instance, not only its root PID. A nil owned seam keeps the
// root-only matching of the R-3.1 contract.
func NewGpuAssociationProviderWithOwned(s platform.GpuAppsSampler, a InstanceAttributor, v platform.IdentityVerifier, o OwnedAttributor) *GpuAssociationProvider {
	return &GpuAssociationProvider{sampler: s, attrib: a, verifier: v, owned: o}
}

func (p *GpuAssociationProvider) ID() string { return gpuAssociationProviderID }

func (p *GpuAssociationProvider) Vendor() Vendor { return VendorNVIDIA }

// assocProviderCapabilities is the per-sample capability matrix: the association
// contributes a relational block, not a scalar metric, so the metric map is
// empty (present, never nil) for the provider id.
func (p *GpuAssociationProvider) assocProviderCapabilities() ProviderCapabilities {
	return ProviderCapabilities{Vendor: VendorNVIDIA, Metrics: map[ResourceType]CapabilityLevel{}}
}

// Capabilities declares no scalar metric: the provider contributes the
// relational Association block, not a Reading (D-5 extensibility is not
// exercised for a relation).
func (p *GpuAssociationProvider) Capabilities() Capabilities {
	return Capabilities{Supported: map[ResourceType]bool{}}
}

// Sample runs one compute-apps sample and one tracked-instance snapshot, then
// verifies and joins them. The fine-grained outcome lives in Association.Status.
func (p *GpuAssociationProvider) Sample(ctx context.Context) ProviderReport {
	ar := p.sampler.SampleComputeApps(ctx)

	if ar.State != platform.GpuStateOK {
		reason := ar.Error
		if reason == "" {
			reason = assocReasonSourceUnavailable
		}
		// unavailable (never measurement_failed): an association-source failure
		// must not break the aggregate report state (R-3.1).
		return ProviderReport{
			ProviderID:   gpuAssociationProviderID,
			Vendor:       VendorNVIDIA,
			State:        StateUnavailable,
			Association:  &Association{Status: AssocUnavailable, Rows: []ProcessGpuAssociation{}, Reason: reason},
			Capabilities: p.assocProviderCapabilities(),
			Error:        reason,
		}
	}

	return ProviderReport{
		ProviderID:   gpuAssociationProviderID,
		Vendor:       VendorNVIDIA,
		State:        StateOK,
		Association:  p.buildAssociation(ctx, ar.Rows),
		Capabilities: p.assocProviderCapabilities(),
		SampledAt:    ar.SampledAt,
	}
}

// buildAssociation joins the verified compute-apps rows to the tracked
// instances. It is deterministic: rows are emitted in tracked-instance order and
// each instance's GPUs in first-seen order. A PID is associated only when its
// live process passes the kill-tier identity check — a bare PID (or a process
// name) is never sufficient (D-9, PID reuse/exit/restart).
func (p *GpuAssociationProvider) buildAssociation(ctx context.Context, rows []platform.GpuComputeAppsRow) *Association {
	tracked := p.attrib.TrackedLiveInstances(ctx)
	var ownedSnap []TrackedProcessSnapshot
	if p.owned != nil {
		ownedSnap = p.owned.TrackedOwnedProcesses(ctx)
	}

	byPID := make(map[int][]platform.TrackedProcess)
	for _, s := range append(append([]TrackedProcessSnapshot{}, tracked...), ownedSnap...) {
		if s.PID <= 0 {
			continue
		}
		byPID[s.PID] = append(byPID[s.PID], platform.TrackedProcess{
			InstanceID:      s.InstanceID,
			ModelID:         s.ModelID,
			RuntimeID:       s.RuntimeID,
			PipelineID:      s.PipelineID,
			PipelineEntryID: s.PipelineEntryID,
			PID:             s.PID,
			Executable:      s.Executable,
			StartedAt:       s.StartedAt,
			HasStartedAt:    s.HasStartedAt,
		})
	}

	// Ambiguity (R-3.1B, A-026-2 clause 1): a PID owned under more than one
	// instance never becomes a confirmed association; it is dropped here so
	// the kill-tier check below never sees it.
	for pid, list := range byPID {
		if len(list) > 1 {
			delete(byPID, pid)
		}
	}

	// procName records the source-reported executable name per PID (display
	// hint only; identity was already decided by the kill-tier check above).
	procName := make(map[int]string)
	for _, row := range rows {
		if _, ok := procName[row.PID]; !ok {
			procName[row.PID] = row.ProcessName
		}
	}

	type instAssoc struct {
		gpus    map[string]*GpuAssociation // gpuUUID → edge
		order   []string                   // first-seen gpuUUID order
		matched []int                      // R-3.1B: OS PIDs actually observed
	}
	instances := make(map[string]*instAssoc)

	for _, row := range rows {
		cands, ok := byPID[row.PID]
		if !ok {
			continue // unrelated OS process, or a PID no tracked instance owns
		}
		for _, t := range cands {
			verified, _ := p.verifier.VerifyTracked(ctx, t)
			if !verified {
				continue // PID reuse / exit / restart raced the sample: drop it
			}
			ia, exists := instances[t.InstanceID]
			if !exists {
				ia = &instAssoc{gpus: make(map[string]*GpuAssociation)}
				instances[t.InstanceID] = ia
			}
			if _, dup := ia.gpus[row.GPUUUID]; !dup {
				ia.order = append(ia.order, row.GPUUUID)
			}
			seen := false
			for _, mp := range ia.matched {
				if mp == row.PID {
					seen = true
					break
				}
			}
			if !seen {
				ia.matched = append(ia.matched, row.PID)
			}
			// Prefer a measured value over an unavailable one; keep the first
			// value otherwise, so duplicate source rows are deterministic.
			if existing, dup := ia.gpus[row.GPUUUID]; dup && existing.Memory.Value != nil {
				continue
			}
			ia.gpus[row.GPUUUID] = &GpuAssociation{DeviceID: row.GPUUUID, Memory: assocMemory(row.UsedMemory)}
		}
	}

	out := make([]ProcessGpuAssociation, 0, len(instances))
	for _, s := range tracked {
		ia, exists := instances[s.InstanceID]
		if !exists {
			continue
		}
		gpus := make([]GpuAssociation, 0, len(ia.order))
		for _, id := range ia.order {
			gpus = append(gpus, *ia.gpus[id])
		}
		out = append(out, ProcessGpuAssociation{
			InstanceID:      s.InstanceID,
			ModelID:         s.ModelID,
			RuntimeID:       s.RuntimeID,
			PipelineID:      s.PipelineID,
			PipelineEntryID: s.PipelineEntryID,
			MatchedPIDs:     ia.matched,
			PID:             s.PID,
			ProcessName:     procName[s.PID],
			Gpus:            gpus,
		})
	}

	status := AssocNoneObserved
	if len(out) > 0 {
		status = AssocObserved
	}
	return &Association{Status: status, Rows: out}
}

// assocMemory maps a per-edge used-memory cell to a Reading: a nil cell
// ([N/A], the common WDDM case) is unavailable, never a fabricated zero; a
// non-nil value is measured (a measured 0 is a value) (D-6).
func assocMemory(used *int64) Reading {
	if used == nil {
		return UnavailableReading(UnitBytes, assocMemorySource, assocMemoryUnavailable)
	}
	return MeasuredReading(*used, UnitBytes, assocMemorySource)
}
