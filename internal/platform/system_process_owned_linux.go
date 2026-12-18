//go:build linux

package platform

import (
	"bytes"
	"fmt"
	"os"
	"sort"
	"strconv"
	"strings"
)

// ownedProcRecord is one /proc/<pid>/stat projection of the single bounded
// pass: pgrp (field 5), session (field 6) and starttime (field 22, clock
// ticks since boot). The pass is never repeated per instance.
type ownedProcRecord struct {
	pgrp  int
	sid   int
	start int64
}

// ownedGroupPIDs returns the members of one process group with a single
// bounded /proc pass. A vanished entry is skipped: a process that exited
// between the directory read and its stat read is not a member fact, never
// an error. A root that is not observed in the pass gets no attribution.
func ownedGroupPIDs(pgid int) ([]int, error) {
	m, err := processGroupMembersMap([]int{pgid})
	if err != nil {
		return nil, err
	}
	return m[pgid], nil
}

// processGroupMembersMap performs ONE bounded /proc pass answering every
// requested PGID at once: sampling code calls it once per sample, never once
// per instance. Identity (exe path + start time) is a separate concern
// verified upstream by the recovery prober, never inferred from the group
// membership alone.
func processGroupMembersMap(pgids []int) (map[int][]int, error) {
	records, err := procPassRecords()
	if err != nil {
		return nil, err
	}
	return ownedGroupSets(records, pgids), nil
}

// procPassRecords is the single bounded pass: one /proc directory read plus
// one stat read per numeric entry. A vanished or unreadable entry is skipped.
func procPassRecords() (map[int]ownedProcRecord, error) {
	entries, err := os.ReadDir("/proc")
	if err != nil {
		return nil, fmt.Errorf("proc pass: %w", err)
	}
	records := make(map[int]ownedProcRecord, len(entries))
	for _, e := range entries {
		if !e.IsDir() {
			continue
		}
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		raw, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		rec, err := procStatOwnedRecord(raw)
		if err != nil {
			continue
		}
		records[pid] = rec
	}
	return records, nil
}

// ownedGroupSets is the pure group matcher (unit-testable without /proc): a
// group is attributed to a requested root ONLY when the root itself is
// observed in the pass and leads the requested group (pgrp == root PID, set
// at launch by Setpgid) — a root that exited or was replaced under its PID
// never attributes an arbitrary group to a stale instance record. Members
// must match the group identifier (field 5) AND the root's OWN observed
// session (field 6), which is what a group-identifier reuse across sessions
// cannot pass. The starttime (field 22) is collected in the same pass for
// group-identifier-reuse analysis; the root's field-22 comparison against the
// persisted launch record happens at the application identity gate through
// the recovery prober. A runtime calling setsid leaves both the group and
// the session and is undiscoverable here by design: the answer is partial,
// never silently zero.
func ownedGroupSets(records map[int]ownedProcRecord, pgids []int) map[int][]int {
	want := make(map[int]bool, len(pgids))
	for _, p := range pgids {
		if p > 0 {
			want[p] = true
		}
	}
	out := make(map[int][]int, len(want))
	if len(want) == 0 {
		return out
	}
	for root := range want {
		rootRec, ok := records[root]
		if !ok || rootRec.pgrp != root {
			continue
		}
		var members []int
		for pid, rec := range records {
			if rec.pgrp == root && rec.sid == rootRec.sid {
				members = append(members, pid)
			}
		}
		sort.Ints(members)
		if len(members) > 0 {
			out[root] = members
		}
	}
	return out
}

// procStatOwnedRecord reads fields 5 (pgrp), 6 (session) and 22 (starttime)
// of /proc/<pid>/stat. The last ')' is the only safe split point because
// comm may contain spaces and parentheses.
func procStatOwnedRecord(raw []byte) (ownedProcRecord, error) {
	var rec ownedProcRecord
	i := bytes.LastIndexByte(raw, ')')
	if i < 0 || i+1 >= len(raw) {
		return rec, fmt.Errorf("stat: no comm terminator")
	}
	fields := strings.Fields(string(raw[i+1:]))
	// After comm: state(0) ppid(1) pgrp(2) session(3) ... starttime(19).
	if len(fields) < 4 {
		return rec, fmt.Errorf("stat: short field list")
	}
	pgrp, err := strconv.Atoi(fields[2])
	if err != nil {
		return rec, fmt.Errorf("stat: pgrp: %w", err)
	}
	sid, err := strconv.Atoi(fields[3])
	if err != nil {
		return rec, fmt.Errorf("stat: session: %w", err)
	}
	rec.pgrp, rec.sid = pgrp, sid
	if len(fields) > 19 {
		if start, err := strconv.ParseInt(fields[19], 10, 64); err == nil {
			rec.start = start
		}
	}
	return rec, nil
}

// OwnedSetsForSample answers the ownership of every root PID in ONE /proc
// pass (Linux). The Windows implementation queries per existing job; the
// unsupported platforms answer ErrOwnershipUnsupported.
func OwnedSetsForSample(roots []int, controlFor func(int) ProcessControl) (map[int][]int, error) {
	return processGroupMembersMap(roots)
}

// drainGroupSessionScan answers the live members of one process group with
// each member's session ID (field 6), in ONE bounded /proc pass. Unlike
// ownedGroupSets it does NOT require the root to be alive and leading: the
// group-cleanup drain runs after the leader exited, and the session ID is the
// identity anchor the caller compares against the value captured at spawn. A
// member whose session differs proves the group identifier was recycled by an
// unrelated group, which the caller must never signal.
func drainGroupSessionScan(pgid int) (map[int]int, error) {
	records, err := procPassRecords()
	if err != nil {
		return nil, err
	}
	out := make(map[int]int)
	for pid, rec := range records {
		if rec.pgrp == pgid {
			out[pid] = rec.sid
		}
	}
	return out, nil
}

// unixGroupSessionID reads the session ID (field 6 of /proc/<pid>/stat) of a
// live process. It returns 0 when the process is gone or unreadable, which
// makes the group identity unconfirmable — DrainGroup then refuses to signal.
func unixGroupSessionID(pid int) int {
	if pid <= 0 {
		return 0
	}
	raw, err := os.ReadFile("/proc/" + strconv.Itoa(pid) + "/stat")
	if err != nil {
		return 0
	}
	rec, err := procStatOwnedRecord(raw)
	if err != nil {
		return 0
	}
	return rec.sid
}

// OwnedAttributionRequiresRootIdentity reports whether the platform's
// ownership mechanism attributes by group identifier alone (Linux process
// group): there the caller must confirm the root's OWN identity against the
// instance record before attributing a group to it. The Windows job-object
// mechanism answers from the instance's own existing job handle and needs no
// such gate.
func OwnedAttributionRequiresRootIdentity() bool { return true }

// ProcessOwnershipSupported reports whether this build offers a confirmed
// process-ownership mechanism (Resources UI renders the owned tree only when
// the mechanism exists; absence is an availability fact, never a failure).
func ProcessOwnershipSupported() bool { return true }
