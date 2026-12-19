//go:build linux

package platform

import (
	"errors"
	"sync"
	"testing"
	"time"
)

// These legs exercise the MMRR-004 drain decision logic through the injected
// seams (drainGroupScan / drainGroupKill) so the bounded loop, the
// identity-anchored foreign-process guard and the "never report an unconfirmed
// cleanup as success" contract are proven without real processes. The real
// /proc scan and group SIGKILL are proven end-to-end by
// internal/process.TestGroupDrain_StopConfirmsGroupDead.

func newSeamControl(pid, sid int, scan func(int) (map[int]int, error), kill func(int) error) *unixControl {
	return &unixControl{pid: pid, sid: sid, drainGroupScan: scan, drainGroupKill: kill}
}

// TestDrainGroup_EmptyGroupConfirmedEmpty: a group with no live members is
// confirmed empty — nil, and the kill is never invoked.
func TestDrainGroup_EmptyGroupConfirmedEmpty(t *testing.T) {
	var killCalls int
	c := newSeamControl(4242, 4242,
		func(int) (map[int]int, error) { return map[int]int{}, nil },
		func(int) error { killCalls++; return nil },
	)
	if err := c.DrainGroup(); err != nil {
		t.Fatalf("DrainGroup on an empty group: %v", err)
	}
	if killCalls != 0 {
		t.Fatalf("kill invoked %d times on an already-empty group; want 0", killCalls)
	}
}

// TestDrainGroup_SurvivorKilledAndConfirmed: a survivor in the owned session
// is SIGKILLed and the group is re-scanned to confirmation. The scan reports
// the survivor on the first pass and an empty group afterwards (the kill
// succeeded), so DrainGroup returns nil.
func TestDrainGroup_SurvivorKilledAndConfirmed(t *testing.T) {
	var mu sync.Mutex
	kills := 0
	pass := 0
	c := newSeamControl(4242, 4242,
		func(int) (map[int]int, error) {
			mu.Lock()
			defer mu.Unlock()
			pass++
			if pass == 1 {
				return map[int]int{4243: 4242}, nil // survivor in the owned session
			}
			return map[int]int{}, nil // killed
		},
		func(int) error { mu.Lock(); kills++; mu.Unlock(); return nil },
	)
	if err := c.DrainGroup(); err != nil {
		t.Fatalf("DrainGroup with a killable survivor: %v", err)
	}
	if kills != 1 {
		t.Fatalf("kill invoked %d times; want exactly 1", kills)
	}
}

// TestDrainGroup_RecycledGroupNeverSignalled: a member whose session differs
// from the recorded leader session proves the PGID was recycled by an
// unrelated group. DrainGroup must NOT signal and must return an error — an
// unconfirmed/foreign outcome is never a success and a foreign process is
// never touched.
func TestDrainGroup_RecycledGroupNeverSignalled(t *testing.T) {
	var killCalls int
	c := newSeamControl(4242, 4242,
		func(int) (map[int]int, error) { return map[int]int{9999: 7777}, nil }, // foreign session
		func(int) error { killCalls++; return nil },
	)
	err := c.DrainGroup()
	if err == nil {
		t.Fatal("DrainGroup on a recycled (foreign-session) group returned nil; want an error")
	}
	if killCalls != 0 {
		t.Fatalf("kill invoked %d times on a foreign group; want 0", killCalls)
	}
}

// TestDrainGroup_NoIdentityAnchorRefuses: without a recorded session (sid<=0)
// membership can never be confirmed, so the group is never signalled and the
// outcome is ErrOwnershipUnsupported — never a fabricated success.
func TestDrainGroup_NoIdentityAnchorRefuses(t *testing.T) {
	var killCalls int
	c := newSeamControl(4242, 0,
		func(int) (map[int]int, error) { return map[int]int{4243: 1}, nil },
		func(int) error { killCalls++; return nil },
	)
	err := c.DrainGroup()
	if err == nil {
		t.Fatal("DrainGroup without an identity anchor returned nil; want ErrOwnershipUnsupported")
	}
	if err != ErrOwnershipUnsupported {
		t.Fatalf("DrainGroup without an identity anchor: got %v, want ErrOwnershipUnsupported", err)
	}
	if killCalls != 0 {
		t.Fatalf("kill invoked %d times without an identity anchor; want 0", killCalls)
	}
}

// TestDrainGroup_UneveralableSurvivorIsBounded: a survivor that never dies is
// reported as an error (never a silent success) and the loop terminates within
// the bounded deadline — it is never an infinite loop.
func TestDrainGroup_UneveralableSurvivorIsBounded(t *testing.T) {
	start := time.Now()
	c := newSeamControl(4242, 4242,
		func(int) (map[int]int, error) { return map[int]int{4243: 4242}, nil }, // always alive
		func(int) error { return nil },
	)
	err := c.DrainGroup()
	elapsed := time.Since(start)
	if err == nil {
		t.Fatal("DrainGroup with an unkillable survivor returned nil; want an error (unconfirmed != success)")
	}
	if elapsed > groupDrainDeadline+2*time.Second {
		t.Fatalf("DrainGroup ran %s; want bounded by ~%s", elapsed, groupDrainDeadline)
	}
	t.Logf("bounded drain of an unkillable survivor returned an error after %s", elapsed.Round(10*time.Millisecond))
}

// TestDrainGroup_NoProcessStarted: pid<=0 means nothing was ever started; the
// group cannot exist and DrainGroup confirms it empty without scanning.
func TestDrainGroup_NoProcessStarted(t *testing.T) {
	var scanCalls, killCalls int
	c := newSeamControl(0, 0,
		func(int) (map[int]int, error) { scanCalls++; return map[int]int{1: 1}, nil },
		func(int) error { killCalls++; return nil },
	)
	if err := c.DrainGroup(); err != nil {
		t.Fatalf("DrainGroup with no process started: %v", err)
	}
	if scanCalls != 0 || killCalls != 0 {
		t.Fatalf("scan/kill invoked (%d/%d) with no process started; want 0/0", scanCalls, killCalls)
	}
}

// TestDrainGroup_FinalScanErrorIsNeverSuccess is the ARB-10 seam-level
// regression: when the FINAL scan after the bounded loop is exhausted errors,
// the error must never be discarded - an unreadable group is UNCONFIRMED and
// must not be reported as "confirmed empty". On the pre-fix bytes the final
// scan dropped the error (sessions, _ := scan(pid)), so the injected failure
// yielded a nil return: a false cleanup confirmation (the Q1 guarantee).

// The injection is deterministic: the first scan outlasts the drain deadline,
// so the inner rescan loop never runs - every outer iteration performs
// exactly one scan and the final scan after groupDrainMax iterations is call
// number groupDrainMax+1. The call-count assertion proves the injection landed
// on the FINAL-scan site, never an in-loop site (those already surface errors).
func TestDrainGroup_FinalScanErrorIsNeverSuccess(t *testing.T) {
	injected := errors.New("injected final-scan failure (e.g. EMFILE under fd pressure)")
	calls := 0
	c := newSeamControl(4242, 4242,
		func(int) (map[int]int, error) {
			calls++
			if calls == 1 {
				// Outlast the drain deadline inside the first scan so the inner
				// rescan loop is deterministically skipped.
				time.Sleep(groupDrainDeadline + 200*time.Millisecond)
			}
			if calls > groupDrainMax {
				return nil, injected
			}
			return map[int]int{4243: 4242}, nil // unkillable survivor in the owned session
		},
		func(int) error { return nil }, // the kill is a no-op: the survivor lives
	)
	err := c.DrainGroup()
	if err == nil {
		t.Fatal("ARB-10 defect: the final scan errored but DrainGroup returned nil - a false confirmation of an unconfirmed group cleanup")
	}
	if !errors.Is(err, injected) {
		t.Fatalf("DrainGroup returned %v, which does not propagate the injected final-scan error", err)
	}
	if calls != groupDrainMax+1 {
		t.Fatalf("scan calls = %d, want %d - the injection must land on the final scan", calls, groupDrainMax+1)
	}
}
