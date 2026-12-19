//go:build linux

package process

import (
	"context"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/platform"
	fakeruntime "github.com/dsdred/goal/testdata/fake-runtime/testutil"
)

// readChildPID reads the fixture marker file written by orphaning-leader
// after the child has started.
func readChildPID(t *testing.T, markerDir string) int {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		data, err := os.ReadFile(filepath.Join(markerDir, "child.pid"))
		if err == nil {
			pid, convErr := strconv.Atoi(strings.TrimSpace(string(data)))
			if convErr == nil && pid > 0 {
				return pid
			}
		}
		if time.Now().After(deadline) {
			t.Fatalf("child.pid not published within 10s (last err: %v)", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// readChildReady waits for the child's readiness barrier: child-ready.json is
// published by the fixture child AFTER its signal.Notify registered the
// SIGTERM-ignore handler. Stop must not begin before this barrier, or the
// group SIGTERM could race the child's default disposition and the test would
// pass vacuously (the ARB-12 coverage gap).
func readChildReady(t *testing.T, markerDir string) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		_, err := os.Stat(filepath.Join(markerDir, "child-ready.json"))
		if err == nil {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("child-ready.json not published within 10s - the child's handler-readiness is unconfirmed (last err: %v)", err)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func pidAlive(t *testing.T, pid int) bool {
	t.Helper()
	alive, err := platform.NewRecoveryProber().IsProcessAlive(pid)
	if err != nil {
		t.Fatalf("liveness probe pid %d: %v", pid, err)
	}
	return alive
}

// TestGroupDrain_StopConfirmsGroupDead is the MMRR-004 end-to-end regression:
// the leader exits promptly on SIGTERM while its child (same process group)
// ignores SIGTERM. A stop that only confirms the leader returns success while
// the child stays alive; the group drain must complete the cleanup so that
// Stop's success implies the whole group is dead.
//
// RED on the pre-drain bytes: the post-Stop liveness assertion fails with the
// child alive. GREEN on the drained bytes: the child is dead AT THE BOUNDARY —
// the moment Stop returns nil (the drain runs inside wait() before done
// closes). Strengthened by ARB-12: a child-readiness barrier (the SIGTERM-ignore
// handler registered) before Stop, and the child-exit marker must be ABSENT —
// a clean child exit would invalidate the attribution to the drain.
func TestGroupDrain_StopConfirmsGroupDead(t *testing.T) {
	fake := fakeruntime.Path(t)
	markerDir := t.TempDir()

	mgr := NewManager()

	spec := CommandSpec{
		Executable: fake,
		Args:       []string{"orphaning-leader", markerDir},
	}
	if err := mgr.Start(context.Background(), spec); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = mgr.Stop(ctx)
		if done := mgr.GetDoneChannel(); done != nil {
			select {
			case <-done:
			case <-ctx.Done():
			}
		}
	})

	childPID := readChildPID(t, markerDir)
	// ARB-12 readiness barrier: the child's SIGTERM-ignore handler must be
	// registered BEFORE Stop begins — otherwise the group SIGTERM could kill
	// the child by its default disposition and the drain would never be proven.
	readChildReady(t, markerDir)
	// Precondition: the child is alive while the leader runs. Without this the
	// test could pass vacuously on a fixture that never spawned the child.
	if !pidAlive(t, childPID) {
		t.Fatalf("precondition failed: child %d is not alive before Stop", childPID)
	}

	stopCtx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	start := time.Now()
	stopErr := mgr.Stop(stopCtx)
	elapsed := time.Since(start)
	if stopErr != nil {
		t.Fatalf("Stop returned %v after %s", stopErr, elapsed)
	}

	// ARB-12 boundary verification: the group drain runs inside wait() BEFORE
	// done closes, so Stop's nil return IS the confirmation boundary — the
	// child must be dead AT THAT MOMENT, not merely within a later grace
	// window. The old 5 s re-probe could not attribute the death to the drain
	// (a child killed early by the group SIGTERM's default disposition also
	// satisfied it); the readiness barrier above plus the marker check below
	// make the attribution sound and the boundary check strict.
	if pidAlive(t, childPID) {
		t.Errorf("MMRR-004/ARB-12 defect signature: Stop returned nil after %s but child %d is STILL ALIVE at the confirmation boundary — the group was not drained", elapsed, childPID)
	} else {
		t.Logf("group drained: Stop returned nil after %s, child %d dead at the boundary", elapsed, childPID)
	}

	// ARB-12 meaningful marker check: the drain kills with the group SIGKILL,
	// which skips the child's defers — child-exit.json is written ONLY by a
	// clean return, so it must be ABSENT. Its presence would mean the child
	// exited on its own and the drain's contribution is unproven (an invalid
	// fixture outcome, never a silent pass).
	if data, rerr := os.ReadFile(filepath.Join(markerDir, "child-exit.json")); rerr == nil {
		t.Errorf("invalid fixture outcome: the child exited CLEANLY (marker: %s) — the drain's contribution is unproven", strings.TrimSpace(string(data)))
	}
}
