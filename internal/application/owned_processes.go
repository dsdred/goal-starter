package application

import (
	"context"
	"sync"
	"time"

	"github.com/dsdred/goal/internal/platform"
	"github.com/dsdred/goal/internal/resource"
)

// ownedAnchor is one descendant process's OWN observed identity: its
// executable path and its own OS start time (R-3.1B, ADR 026 A-026-2 clause
// 1). The root's path and the instance's persisted StartedAt are NEVER used
// as a descendant's anchors: a runtime is entitled to launch children from
// other executables, and a legitimate descendant may predate the persisted
// start record. Anchors live in memory only — observation identity, not
// lifecycle state; a descendant has no persisted counterpart by design.
type ownedAnchor struct {
	executable string
	start      time.Time
	hasStart   bool
}

// ownedTracker holds the in-memory descendant anchors, bounded by the owned
// membership of the current sample (pruned on every sample).
type ownedTracker struct {
	mu      sync.Mutex
	anchors map[int]ownedAnchor
}

// confirm records or re-checks one descendant's own identity. An identity
// without both anchors (executable path + start time) is unconfirmed and is
// dropped. A changed observation under the same PID means the member process
// was replaced (the ownership mechanism admits only processes the owner
// created, so an unrelated PID reuse cannot enter a set): the sample is
// ambiguous and is NOT confirmed; the anchor moves to the fresh observation
// so the next consistent sample confirms the new member. Membership alone is
// never confirmation.
func (t *ownedTracker) confirm(pid int, id platform.ProcessIdentity) bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.anchors == nil {
		t.anchors = map[int]ownedAnchor{}
	}
	if id.ExecutablePath == "" || !id.HasStartTime {
		delete(t.anchors, pid)
		return false
	}
	prev, had := t.anchors[pid]
	if had && !(platform.SameProcessPath(prev.executable, id.ExecutablePath) && prev.start.Equal(id.StartTime)) {
		// The member process was REPLACED under the same PID: this sample is
		// ambiguous (two identities under one membership slot), so it is NOT
		// confirmed; the anchor moves to the fresh observation so the next
		// consistent sample confirms the new member.
		t.anchors[pid] = ownedAnchor{executable: id.ExecutablePath, start: id.StartTime, hasStart: true}
		return false
	}
	t.anchors[pid] = ownedAnchor{executable: id.ExecutablePath, start: id.StartTime, hasStart: true}
	return true
}

// dropUnconfirmedRoots returns the group sets restricted to the roots whose
// OWN observed identity confirms the instance record under the existing
// kill-tier composition (path equal AND both start anchors present AND
// within ±5 s). A root that exited, was replaced under its PID, or cannot be
// confirmed with both anchors never attributes its group to the stale
// record; the dropped roots simply yield no owned claims (partial, never
// fabricated). The identity probe is read-only and per-root, never a second
// /proc directory pass.
func dropUnconfirmedRoots(roots []resource.TrackedProcessSnapshot, sets map[int][]int, identify func(int) (platform.ProcessIdentity, error)) map[int][]int {
	out := make(map[int][]int, len(sets))
	for _, r := range roots {
		if r.PID <= 0 {
			continue
		}
		members, ok := sets[r.PID]
		if !ok {
			continue
		}
		id, err := identify(r.PID)
		if err != nil {
			continue
		}
		if !platform.LaunchIdentityConfirmed(r.Executable, r.HasStartedAt, r.StartedAt, id) {
			continue
		}
		out[r.PID] = members
	}
	return out
}

// prune drops anchors of PIDs that left the owned membership of the current
// sample, bounding the tracker's growth.
func (t *ownedTracker) prune(live map[int]bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	for pid := range t.anchors {
		if !live[pid] {
			delete(t.anchors, pid)
		}
	}
}

// TrackedOwnedProcesses returns the confirmed owned processes of the tracked
// live instances (R-3.1B): ONE platform ownership pass per sample for every
// root (Linux answers the whole sample from a single bounded /proc pass;
// Windows queries each existing Job Object), per-PID self-observed identity,
// and ambiguous membership dropped everywhere. A platform without a confirmed
// ownership mechanism (macOS) or a failed ownership pass yields no owned
// claims at all — an unavailable fact, never a fabricated tree.
func (s *InstanceService) TrackedOwnedProcesses(ctx context.Context) []resource.TrackedProcessSnapshot {
	roots := s.TrackedLiveInstances(ctx)
	if len(roots) == 0 {
		return nil
	}
	pgids := make([]int, 0, len(roots))
	for _, r := range roots {
		if r.PID > 0 {
			pgids = append(pgids, r.PID)
		}
	}
	sets, err := platform.OwnedSetsForSample(pgids, s.supervisor.ControlForPID)
	if err != nil {
		return nil
	}
	// The Linux group mechanism attributes by group identifier alone: the
	// root's OWN identity must confirm the instance record before any group
	// is attributed to it (an exited or replaced root must never adopt an
	// arbitrary group). The Windows job object answers from the instance's
	// own existing job handle and needs no such gate.
	if platform.OwnedAttributionRequiresRootIdentity() {
		sets = dropUnconfirmedRoots(roots, sets, s.supervisor.ProcessIdentityForPID)
	}
	// Ambiguity: a PID owned under more than one root is never confirmed.
	counts := make(map[int]int)
	for _, list := range sets {
		for _, pid := range list {
			counts[pid]++
		}
	}
	live := make(map[int]bool)
	out := make([]resource.TrackedProcessSnapshot, 0, len(sets))
	for _, r := range roots {
		for _, pid := range sets[r.PID] {
			if pid == r.PID || counts[pid] > 1 {
				continue
			}
			id, err := s.supervisor.ProcessIdentityForPID(pid)
			if err != nil {
				continue
			}
			if !s.owned.confirm(pid, id) {
				continue
			}
			live[pid] = true
			out = append(out, resource.TrackedProcessSnapshot{
				InstanceID:      r.InstanceID,
				ModelID:         r.ModelID,
				RuntimeID:       r.RuntimeID,
				PipelineID:      r.PipelineID,
				PipelineEntryID: r.PipelineEntryID,
				PID:             pid,
				Executable:      id.ExecutablePath,
				StartedAt:       id.StartTime,
				HasStartedAt:    id.HasStartTime,
			})
		}
	}
	s.owned.prune(live)
	return out
}
