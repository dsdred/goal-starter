package process

import (
	"context"
	"errors"
	"os/exec"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/platform"
	fakeruntime "github.com/dsdred/goal/testdata/fake-runtime/testutil"
)

// drainOverrideControl wraps a real ProcessControl and forces DrainGroup to a
// controlled outcome while delegating every other method (GracefulStop,
// ForceKill, Close, ...) to the real control. This makes the MMRR-004 / Cycle C
// Q1 false-success fix testable deterministically on EVERY platform, without a
// real orphan process: the wrapper controls exactly the drain verdict Stop
// observes. Injected via the prepareOverride seam (MMRR-007), which is nil in
// production.
type drainOverrideControl struct {
	platform.ProcessControl
	drainErr error
}

func (c drainOverrideControl) DrainGroup() error { return c.drainErr }

// stopWithForcedDrain starts the fake-runtime graceful fixture (which waits for
// SIGTERM and then exits, so the leader exit is real and the exit class is the
// genuine ExitSignaled) under a control whose DrainGroup is forced to drainErr,
// then stops it and returns (stopErr, manager status).
func stopWithForcedDrain(t *testing.T, drainErr error) (error, Status) {
	t.Helper()
	fake := fakeruntime.Path(t)
	mgr := NewManager()
	mgr.prepareOverride = func(cmd *exec.Cmd) (platform.ProcessControl, error) {
		real, err := platform.Prepare(cmd)
		if err != nil {
			return nil, err
		}
		return drainOverrideControl{ProcessControl: real, drainErr: drainErr}, nil
	}
	spec := CommandSpec{Executable: fake, Args: []string{"graceful"}}
	if err := mgr.Start(context.Background(), spec); err != nil {
		t.Fatalf("Start: %v", err)
	}
	// Let the fixture reach its signal wait so Stop's graceful path is exercised.
	time.Sleep(200 * time.Millisecond)
	stopErr := mgr.Stop(context.Background())
	return stopErr, mgr.Status()
}

// TestStop_ConfirmedCleanupReturnsSuccess: when the group drain IS confirmed
// (drainErr == nil), Stop returns success (no false error) and the leader's
// exit class is the genuine ExitSignaled. This preserves the existing lifecycle
// contract — a confirmed clean stop is still a clean stop.
func TestStop_ConfirmedCleanupReturnsSuccess(t *testing.T) {
	stopErr, status := stopWithForcedDrain(t, nil)
	if stopErr != nil {
		t.Fatalf("confirmed cleanup: Stop returned %v, want nil (no false error)", stopErr)
	}
	if status.ExitClass != ExitSignaled {
		t.Fatalf("confirmed cleanup: leader ExitClass = %q, want %q (intentional stop)", status.ExitClass, ExitSignaled)
	}
	if status.State != StateExited {
		t.Fatalf("confirmed cleanup: State = %q, want %q", status.State, StateExited)
	}
}

// TestStop_UnconfirmedCleanupReturnsSentinel: when the group drain is NOT
// confirmed (drainErr != nil), Stop must NOT return a false success — it returns
// an error matching ErrGroupCleanupUnconfirmed — while the leader's ACTUAL exit
// class is preserved (still ExitSignaled, never reclassified to an error/exit
// failure). This is the MMRR-004 / Cycle C Q1 fix. RED without the fix (Stop
// returned nil = false success); GREEN with it.
func TestStop_UnconfirmedCleanupReturnsSentinel(t *testing.T) {
	forced := errors.New("simulated unconfirmed group cleanup")
	stopErr, status := stopWithForcedDrain(t, forced)
	if stopErr == nil {
		t.Fatal("MMRR-004/Q1 defect: Stop returned nil (FALSE SUCCESS) though group cleanup was unconfirmed")
	}
	if !errors.Is(stopErr, ErrGroupCleanupUnconfirmed) {
		t.Fatalf("Stop returned %v, which does not match ErrGroupCleanupUnconfirmed", stopErr)
	}
	if status.ExitClass != ExitSignaled {
		t.Fatalf("unconfirmed cleanup: leader ExitClass = %q, want %q PRESERVED (the drain must NOT reclassify the leader's exit)", status.ExitClass, ExitSignaled)
	}
	if status.State != StateExited {
		t.Fatalf("unconfirmed cleanup: State = %q, want %q (the leader DID exit)", status.State, StateExited)
	}
}
