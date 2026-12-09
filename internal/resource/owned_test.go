package resource

import (
	"context"
	"testing"

	"github.com/dsdred/goal/internal/platform"
)

type ownedAttributor struct{ snaps []TrackedProcessSnapshot }

func (f ownedAttributor) TrackedLiveInstances(context.Context) []TrackedProcessSnapshot { return nil }

func (f ownedAttributor) TrackedOwnedProcesses(context.Context) []TrackedProcessSnapshot {
	return f.snaps
}

func ownedSnap(instanceID string, pid int, exe string) TrackedProcessSnapshot {
	return TrackedProcessSnapshot{InstanceID: instanceID, PID: pid, Executable: exe, HasStartedAt: true}
}

// TestProcessAdapterOwnedTreeComposition pins the additive R-3.1B tree: the
// root reading carries its own RSS and a tree listing root + confirmed
// descendant with the descendant's OWN executable path and own RSS reading.
func TestProcessAdapterOwnedTreeComposition(t *testing.T) {
	prov := &fakeProcessMemProvider{report: platform.ProcessMemReport{
		State: platform.ProcessMemStateOK, SourceAvailable: true, SampledAt: "2026-12-09T00:00:00Z",
		Entries: []platform.ProcessMemEntry{
			{TrackedProcess: platform.TrackedProcess{InstanceID: "i1", PID: 100, Executable: "root.exe"},
				OK: true, Value: 1024, Source: "os"},
			{TrackedProcess: platform.TrackedProcess{InstanceID: "i1", PID: 200, Executable: "child.exe"},
				OK: true, Value: 2048, Source: "os"},
		},
	}}
	attr := &fakeAttributor{snapshots: []TrackedProcessSnapshot{{InstanceID: "i1", PID: 100, Executable: "root.exe", HasStartedAt: true}}}
	own := ownedAttributor{snaps: []TrackedProcessSnapshot{ownedSnap("i1", 200, "C:\\other\\child.exe")}}

	rep := NewProcessAdapterWithOwned(prov, attr, own).Sample(context.Background())
	if len(rep.Processes) != 1 {
		t.Fatalf("processes = %+v", rep.Processes)
	}
	owned := rep.Processes[0].Owned
	if len(owned) != 2 {
		t.Fatalf("owned = %+v, want root + descendant", owned)
	}
	if owned[0].Role != OwnedRoleRoot || owned[0].PID != 100 {
		t.Fatalf("root entry = %+v", owned[0])
	}
	if owned[1].Role != OwnedRoleDescendant || owned[1].PID != 200 {
		t.Fatalf("descendant entry = %+v", owned[1])
	}
	// The descendant's executable is its OWN observed path, never the root's.
	if owned[1].Executable != "C:\\other\\child.exe" {
		t.Fatalf("descendant executable = %q", owned[1].Executable)
	}
	if owned[1].Memory.Value == nil || *owned[1].Memory.Value != 2048 {
		t.Fatalf("descendant memory = %+v", owned[1].Memory)
	}
	// RSS is never summed: the root reading keeps its own value.
	rootRSS := rep.Processes[0].Resources[ResourceProcessRSS]
	if rootRSS.Value == nil || *rootRSS.Value != 1024 {
		t.Fatalf("root rss = %+v", rootRSS)
	}
}

// TestProcessAdapterOwnedUnavailableNeverZero pins that an unmeasured or
// unconfirmed descendant renders as an unavailable reading with a bounded
// reason, never as a fabricated zero.
func TestProcessAdapterOwnedUnavailableNeverZero(t *testing.T) {
	prov := &fakeProcessMemProvider{report: platform.ProcessMemReport{
		State: platform.ProcessMemStateOK, SourceAvailable: true, SampledAt: "2026-12-09T00:00:00Z",
		Entries: []platform.ProcessMemEntry{
			{TrackedProcess: platform.TrackedProcess{InstanceID: "i1", PID: 100, Executable: "root.exe"},
				OK: true, Value: 1024, Source: "os"},
			{TrackedProcess: platform.TrackedProcess{InstanceID: "i1", PID: 200, Executable: "child.exe"},
				Reason: platform.ProcessMemReasonIdentityUnconfirmed},
		},
	}}
	attr := &fakeAttributor{snapshots: []TrackedProcessSnapshot{{InstanceID: "i1", PID: 100, Executable: "root.exe", HasStartedAt: true}}}
	own := ownedAttributor{snaps: []TrackedProcessSnapshot{ownedSnap("i1", 200, "child.exe")}}

	rep := NewProcessAdapterWithOwned(prov, attr, own).Sample(context.Background())
	owned := rep.Processes[0].Owned
	if len(owned) != 2 {
		t.Fatalf("owned = %+v", owned)
	}
	if owned[1].Memory.Value != nil || owned[1].Memory.Provenance != "unavailable" ||
		owned[1].Memory.Reason != platform.ProcessMemReasonIdentityUnconfirmed {
		t.Fatalf("unconfirmed descendant memory = %+v", owned[1].Memory)
	}
}

// TestProcessAdapterNoOwnedSeamListsRootOnly pins the additive compatibility:
// without an owned seam every instance lists its root only.
func TestProcessAdapterNoOwnedSeamListsRootOnly(t *testing.T) {
	prov := &fakeProcessMemProvider{report: platform.ProcessMemReport{
		State: platform.ProcessMemStateOK, SourceAvailable: true, SampledAt: "2026-12-09T00:00:00Z",
		Entries: []platform.ProcessMemEntry{
			{TrackedProcess: platform.TrackedProcess{InstanceID: "i1", PID: 100, Executable: "root.exe"},
				OK: true, Value: 1024, Source: "os"},
		},
	}}
	attr := &fakeAttributor{snapshots: []TrackedProcessSnapshot{{InstanceID: "i1", PID: 100, Executable: "root.exe", HasStartedAt: true}}}

	rep := NewProcessAdapter(prov, attr).Sample(context.Background())
	owned := rep.Processes[0].Owned
	if len(owned) != 1 || owned[0].Role != OwnedRoleRoot || owned[0].PID != 100 {
		t.Fatalf("owned = %+v, want root only", owned)
	}
}

// TestGpuAssociationMatchesConfirmedDescendant pins the R-3.1B extension: a
// compute-apps PID owned as a confirmed descendant joins its instance, while
// the same PID owned under two instances is ambiguous and never associates.
func TestGpuAssociationMatchesConfirmedDescendant(t *testing.T) {
	sampler := assocAppsSampler{report: okApps(appRow("GPU-aaa", 200, p64(1<<30)))}
	attr := assocAttributor{snaps: []TrackedProcessSnapshot{snap("i1", "m1", 100)}}
	own := ownedAttributor{snaps: []TrackedProcessSnapshot{ownedSnap("i1", 200, "child.exe")}}

	rep := NewGpuAssociationProviderWithOwned(sampler, attr, assocVerifier{}, own).Sample(context.Background())
	rows := rep.Association.Rows
	if len(rows) != 1 || rows[0].InstanceID != "i1" {
		t.Fatalf("rows = %+v, want the i1 row", rows)
	}
	// PID stays the instance root PID for compatibility; the OS PID the
	// source actually observed is the additive matched_pids field.
	if rows[0].PID != 100 {
		t.Fatalf("row pid = %d, want the root PID 100", rows[0].PID)
	}
	if len(rows[0].MatchedPIDs) != 1 || rows[0].MatchedPIDs[0] != 200 {
		t.Fatalf("matched pids = %+v, want [200]", rows[0].MatchedPIDs)
	}
}

func TestGpuAssociationAmbiguousOwnedPIDDropped(t *testing.T) {
	sampler := assocAppsSampler{report: okApps(appRow("GPU-aaa", 200, p64(1<<30)))}
	attr := assocAttributor{snaps: []TrackedProcessSnapshot{
		snap("i1", "m1", 100),
		snap("i2", "m2", 200), // the same PID as a root of another instance
	}}
	own := ownedAttributor{snaps: []TrackedProcessSnapshot{ownedSnap("i1", 200, "child.exe")}}

	rep := NewGpuAssociationProviderWithOwned(sampler, attr, assocVerifier{}, own).Sample(context.Background())
	for _, row := range rep.Association.Rows {
		if row.PID == 200 {
			t.Fatalf("ambiguous PID associated: %+v", rep.Association.Rows)
		}
	}
}
