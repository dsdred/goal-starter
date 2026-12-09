package application

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/platform"
	"github.com/dsdred/goal/internal/resource"
)

func TestOwnedTrackerConfirmAnchorsOwnIdentity(t *testing.T) {
	var tr ownedTracker
	start := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	id := platform.ProcessIdentity{ExecutablePath: "C:\\a\\child.exe", StartTime: start, HasStartTime: true}

	if !tr.confirm(200, id) {
		t.Fatal("first complete observation must confirm")
	}
	// Same process observed again: identical own identity stays confirmed.
	if !tr.confirm(200, id) {
		t.Fatal("repeated identical observation must stay confirmed")
	}
	// An incomplete identity (no start time) is unconfirmed and drops the anchor.
	if tr.confirm(200, platform.ProcessIdentity{ExecutablePath: "C:\\a\\child.exe", HasStartTime: false}) {
		t.Fatal("observation without a start time must not confirm")
	}
	// After the drop, a fresh complete observation confirms again.
	if !tr.confirm(200, id) {
		t.Fatal("fresh complete observation after a drop must confirm")
	}
	// A replaced member (different own start time under the same PID) re-anchors
	// on its own fresh observation: membership admits only owner-created
	// processes, so this is a new child, not the old one continuing.
	replaced := platform.ProcessIdentity{ExecutablePath: "C:\\a\\child.exe", StartTime: start.Add(time.Hour), HasStartTime: true}
	if tr.confirm(200, replaced) {
		t.Fatal("a replaced member identity is ambiguous within the sample and must not confirm")
	}
	// The stale identity no longer confirms under the moved anchor.
	if tr.confirm(200, id) {
		t.Fatal("stale identity must not confirm under the moved anchor")
	}
	// The fresh identity needs one consistent sample to move the anchor and
	// the next one to confirm: the first matching observation re-anchors.
	if tr.confirm(200, replaced) {
		t.Fatal("first matching observation after a mismatch only re-anchors")
	}
	if !tr.confirm(200, replaced) {
		t.Fatal("fresh identity must confirm on its next consistent sample")
	}
}

// TestDropUnconfirmedRootsGatesOnRootIdentity pins the Linux group-
// attribution gate: a group set is kept only when the root's OWN observed
// identity confirms the instance record under the kill-tier composition.
// An exited/replaced root (probe error, exe mismatch, start mismatch,
// missing anchor) never attributes its group to the stale record; the
// dropped roots simply yield no owned claims.
func TestDropUnconfirmedRootsGatesOnRootIdentity(t *testing.T) {
	start := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)
	roots := []resource.TrackedProcessSnapshot{
		{InstanceID: "ok", PID: 100, Executable: "/bin/runtime", StartedAt: start, HasStartedAt: true},
		{InstanceID: "exe-mismatch", PID: 200, Executable: "/bin/runtime", StartedAt: start, HasStartedAt: true},
		{InstanceID: "start-mismatch", PID: 300, Executable: "/bin/runtime", StartedAt: start, HasStartedAt: true},
		{InstanceID: "record-no-start", PID: 400, Executable: "/bin/runtime", HasStartedAt: false},
		{InstanceID: "probe-error", PID: 500, Executable: "/bin/runtime", StartedAt: start, HasStartedAt: true},
		{InstanceID: "obs-no-start", PID: 600, Executable: "/bin/runtime", StartedAt: start, HasStartedAt: true},
		{InstanceID: "within-tolerance", PID: 700, Executable: "/bin/runtime", StartedAt: start, HasStartedAt: true},
	}
	sets := map[int][]int{
		100: {100, 101}, 200: {200}, 300: {300}, 400: {400}, 500: {500},
		600: {600}, 700: {700}, 900: {900}, // 900 is not a tracked root: stale, never copied
	}
	identify := func(pid int) (platform.ProcessIdentity, error) {
		switch pid {
		case 200:
			return platform.ProcessIdentity{ExecutablePath: "/usr/bin/other", StartTime: start, HasStartTime: true}, nil
		case 300:
			return platform.ProcessIdentity{ExecutablePath: "/bin/runtime", StartTime: start.Add(-time.Hour), HasStartTime: true}, nil
		case 500:
			return platform.ProcessIdentity{}, errors.New("probe failed")
		case 600:
			return platform.ProcessIdentity{ExecutablePath: "/bin/runtime", StartTime: start, HasStartTime: false}, nil
		case 700:
			return platform.ProcessIdentity{ExecutablePath: "/bin/runtime", StartTime: start.Add(4 * time.Second), HasStartTime: true}, nil
		default:
			return platform.ProcessIdentity{ExecutablePath: "/bin/runtime", StartTime: start, HasStartTime: true}, nil
		}
	}

	out := dropUnconfirmedRoots(roots, sets, identify)
	if !reflect.DeepEqual(out[100], []int{100, 101}) {
		t.Fatalf("confirmed root set = %v, want [100 101]", out[100])
	}
	if _, ok := out[700]; !ok {
		t.Fatal("a root inside the ±5 s tolerance must be kept")
	}
	for _, pid := range []int{200, 300, 400, 500, 600, 900} {
		if _, ok := out[pid]; ok {
			t.Fatalf("root %d must be dropped (unconfirmed or not a tracked root)", pid)
		}
	}
	if len(out) != 2 {
		t.Fatalf("kept roots = %d, want exactly 2 (100, 700): %v", len(out), out)
	}
}

func TestOwnedTrackerPruneBoundsGrowth(t *testing.T) {
	var tr ownedTracker
	start := time.Date(2026, 12, 9, 0, 0, 0, 0, time.UTC)
	for _, pid := range []int{200, 201, 202} {
		if !tr.confirm(pid, platform.ProcessIdentity{ExecutablePath: "c.exe", StartTime: start, HasStartTime: true}) {
			t.Fatalf("confirm %d", pid)
		}
	}
	tr.prune(map[int]bool{201: true})
	tr.mu.Lock()
	defer tr.mu.Unlock()
	if len(tr.anchors) != 1 {
		t.Fatalf("anchors after prune = %+v, want only the live PID", tr.anchors)
	}
	if _, ok := tr.anchors[201]; !ok {
		t.Fatal("live PID anchor missing")
	}
}
