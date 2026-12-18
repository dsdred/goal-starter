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
// child alive. GREEN on the drained bytes: the child is dead within a bounded
// window after Stop returns nil.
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
	if data, rerr := os.ReadFile(filepath.Join(markerDir, "child-exit.json")); rerr == nil {
		t.Logf("fixture child-exit marker (a clean child exit would invalidate the test): %s", strings.TrimSpace(string(data)))
	}

	// The group drain runs inside wait() before done closes, so the child must
	// already be dead when Stop returns; the bounded re-probe only absorbs OS
	// scheduling jitter and must never carry a survivor for long.
	deadBy := 5 * time.Second
	deadline := time.Now().Add(deadBy)
	alive := true
	for time.Now().Before(deadline) {
		if !pidAlive(t, childPID) {
			alive = false
			break
		}
		time.Sleep(50 * time.Millisecond)
	}
	if alive {
		t.Errorf("MMRR-004 defect signature: Stop returned nil after %s but child %d is STILL ALIVE %s later — the group was not drained", elapsed, childPID, deadBy)
	} else {
		t.Logf("group drained: Stop returned nil after %s, child %d dead within the bound", elapsed, childPID)
	}
}
