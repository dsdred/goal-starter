package process

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/platform"
)

// PROCESS-STOP-CANCEL-01 — the cancelled-stop contract.
//
// Manager.Stop hands the graceful signal to the platform control unconditionally
// and then waits for {process exit, the 5 s force-kill timer, ctx.Done()}.
// Before the fix the ctx.Done() branch returned WITHOUT sending the force-kill,
// so a caller that went away inside the grace period — an HTTP request context
// cancelled by a client timeout (handlers/instances.go StopInstance is
// synchronous on r.Context()) — left a stubborn process running past a grace
// period the code documented as hard, with the instance stuck in a non-terminal
// "stopping" state.
//
// Legs in this file:
//
//	P3 a context cancelled after the graceful signal and before the grace
//	   expires still ends the process, and the cancelled caller still receives
//	   ctx.Err();
//	P4 a natural process exit coinciding with the cancellation keeps every
//	   invariant in both interleavings (GUARD — it passes on the pre-fix bytes);
//	P5 a repeated Stop / Kill after the kill is idempotent and reports the
//	   already-gone fact instead of manufacturing a success;
//	P6 done closes once, the terminal record is written once, and concurrent
//	   readers around finalization are race-free (meaningful under -race);
//	P7 supervisor-level: the real process ends, the instance reaches a terminal
//	   state, and no indefinite "stopping" remains.
//
// Evidence discipline:
//   - READINESS is a state barrier, never a sleep. The `infinite` fixture prints
//     one line every 200 ms, so "the fixture is executing" is proven from the
//     manager's own log store, and delivery of the graceful signal is proven by
//     the ADR 021 stop gate (invoked after GracefulStop). Signalling a child that
//     is still inside the Windows loader was measured to abort its initialization
//     (wait error: exit status 0xc0000142, STATUS_DLL_INIT_FAILED), which is why
//     no leg stops before the readiness barrier.
//   - TERMINATION is proven twice, independently: the fixture's heartbeat stops
//     growing (a live process prints, a dead one cannot — handle-immune and
//     platform-independent), and the manager's single cmd.Wait() owner confirmed
//     the exit (done closed, terminal status, non-empty exit class).
//   - The platform prober is used for LIVENESS claims, where it is reliable. For
//     death it corroborates only: while this test process holds the child handle,
//     OpenProcess keeps succeeding on a terminated process object — measured as
//     "the manager reported exited while the prober reported alive for over 10 s".
//     A death assertion resting on the prober alone could pass or fail for the
//     wrong reason, so it never carries a leg by itself.
//   - Cleanup is identity-scoped to this test's own fixture. No image-name sweep,
//     no killall and no global pkill appears in this file.
const (
	// p01GoneBound bounds an observation that a fixture process is gone.
	p01GoneBound = 10 * time.Second
	// p01CallBound bounds one Stop / Kill call under test.
	p01CallBound = 20 * time.Second
	// p01StateBound bounds a wait for a published state transition.
	p01StateBound = 8 * time.Second
	// p01MarkerBound bounds a wait for a fixture marker file.
	p01MarkerBound = 15 * time.Second
	// p01HeartbeatPeriod is the fixture's print cadence (`infinite`: one line
	// every 200 ms). The quiet window is several periods, which also covers the
	// pipe drain after the kill.
	p01HeartbeatPeriod = 200 * time.Millisecond
	// p01QuietWindow bounds "the heartbeat stopped".
	p01QuietWindow = 7 * p01HeartbeatPeriod
	// p01AliveWindow is long enough to observe at least two heartbeats, so a
	// growing count cannot be an artifact.
	p01AliveWindow = 3 * p01HeartbeatPeriod
)

// p01StdoutCount counts the fixture's stdout heartbeat lines in the manager's log
// store.
func p01StdoutCount(mgr *Manager) int {
	n := 0
	for _, e := range mgr.GetLogStore().CollectAll() {
		if e.Stream == "stdout" {
			n++
		}
	}
	return n
}

// p01AwaitHeartbeat blocks until the fixture produced at least min stdout lines:
// proof that it finished initializing and is executing. This is the readiness
// barrier every stop leg waits for.
func p01AwaitHeartbeat(t *testing.T, mgr *Manager, min int, bound time.Duration, why string) {
	t.Helper()
	deadline := time.Now().Add(bound)
	for {
		if p01StdoutCount(mgr) >= min {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: the fixture produced %d stdout line(s) within %s, want >= %d — it never "+
				"became ready, so a stop would race its initialization", why, p01StdoutCount(mgr), bound, min)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// p01HeartbeatGrowing reports whether the fixture is still printing, i.e. still
// executing. It is the handle-immune liveness/termination probe.
func p01HeartbeatGrowing(t *testing.T, mgr *Manager, window time.Duration) bool {
	t.Helper()
	before := p01StdoutCount(mgr)
	time.Sleep(window)
	return p01StdoutCount(mgr) > before
}

// p01AssertHeartbeatStops proves the fixture stopped EXECUTING: its stdout
// heartbeat must not grow across the quiet window.
func p01AssertHeartbeatStops(t *testing.T, mgr *Manager, why string) {
	t.Helper()
	if p01HeartbeatGrowing(t, mgr, p01QuietWindow) {
		t.Fatalf("%s: the fixture is STILL EXECUTING — its stdout heartbeat kept growing across %s, "+
			"so the stop did not terminate the process it asked to stop", why, p01QuietWindow)
	}
}

// p01AwaitReaped proves the manager's single cmd.Wait() owner confirmed the exit:
// done closed and a terminal status carrying an exit class.
func p01AwaitReaped(t *testing.T, mgr *Manager, why string) Status {
	t.Helper()
	if done := mgr.GetDoneChannel(); done != nil {
		select {
		case <-done:
		case <-time.After(p01GoneBound):
			t.Fatalf("%s: the manager done channel did not close — the exit was never confirmed", why)
		}
	}
	st := p01AwaitTerminalState(t, mgr, p01StateBound, why)
	if st.ExitClass == "" {
		t.Errorf("%s: the terminal record carries no exit class: %+v", why, st)
	}
	return st
}

// p01FixtureAlive reports whether the process at pid is the fixture started by
// this test, verified by executable path and start time so a recycled PID cannot
// satisfy a liveness claim. Used for LIVENESS assertions only — see the
// termination note in the file header.
func p01FixtureAlive(t *testing.T, pid int, exe string, startedAt time.Time) bool {
	t.Helper()
	if pid <= 0 {
		return false
	}
	prober := platform.NewRecoveryProber()
	alive, err := prober.IsProcessAlive(pid)
	if err != nil {
		t.Fatalf("IsProcessAlive(%d): %v", pid, err)
	}
	if !alive {
		return false
	}
	id, err := prober.GetProcessIdentity(pid)
	if err != nil {
		// Alive but unidentifiable: fail safe towards "ours", so a broken probe can
		// never turn into a false liveness claim.
		return true
	}
	if !pathsEqual(exe, id.ExecutablePath) {
		return false
	}
	if id.HasStartTime && !startedAt.IsZero() && !timesApproximatelyEqual(startedAt, id.StartTime) {
		return false
	}
	return true
}

// p01AwaitProcessGone polls the platform prober until the fixture PID is gone.
func p01AwaitProcessGone(t *testing.T, pid int, exe string, startedAt time.Time, bound time.Duration, why string) {
	t.Helper()
	deadline := time.Now().Add(bound)
	for {
		if !p01FixtureAlive(t, pid, exe, startedAt) {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: the platform prober still reports pid %d alive after %s (exe %s)", why, pid, bound, exe)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// p01AwaitManagerState polls until the manager publishes want, bounded. The
// failure carries the observed state timeline and the manager's own log tail, so
// a failure is self-describing.
func p01AwaitManagerState(t *testing.T, mgr *Manager, want State, bound time.Duration, why string) {
	t.Helper()
	start := time.Now()
	deadline := time.Now().Add(bound)
	timeline := []string{}
	last := State("")
	for {
		st := mgr.Status()
		if st.State != last {
			timeline = append(timeline, fmt.Sprintf("%s@%dms", st.State, time.Since(start).Milliseconds()))
			last = st.State
		}
		if st.State == want {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: manager state = %q after %s, want %q; observed timeline: %v; manager log: %v",
				why, st.State, bound, want, timeline, p01LogTail(mgr))
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// p01AwaitTerminalState polls until the manager reaches ANY terminal state.
func p01AwaitTerminalState(t *testing.T, mgr *Manager, bound time.Duration, why string) Status {
	t.Helper()
	deadline := time.Now().Add(bound)
	for {
		st := mgr.Status()
		if st.State == StateExited || st.State == StateFailed {
			return st
		}
		if time.Now().After(deadline) {
			t.Fatalf("%s: manager state = %q after %s, want a terminal state (exited/failed)", why, st.State, bound)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// p01LogTail returns the manager's published log events as a compact tail, so a
// failure carries the manager's own account (including a wait error).
func p01LogTail(mgr *Manager) []string {
	entries := mgr.GetLogStore().CollectAll()
	const max = 8
	if len(entries) > max {
		entries = entries[len(entries)-max:]
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		msg := e.Message
		if len(msg) > 120 {
			msg = msg[:120]
		}
		out = append(out, e.Stream+": "+msg)
	}
	return out
}

// p01StartStubborn starts the `infinite` fixture, which ignores BOTH SIGTERM and
// SIGINT and prints one line every 200 ms, so the only path that can end it is a
// force-kill. It returns only after the readiness barrier: the fixture is
// provably executing.
func p01StartStubborn(t *testing.T, mgr *Manager, exe string) Status {
	t.Helper()
	if err := mgr.Start(context.Background(), CommandSpec{
		Executable:       exe,
		Args:             []string{"infinite"},
		WorkingDirectory: filepath.Dir(exe),
	}); err != nil {
		t.Fatalf("Start: %v", err)
	}
	st := mgr.Status()
	if st.State != StateRunning || st.PID == 0 {
		t.Fatalf("expected running with a pid, got %+v", st)
	}
	p01AwaitHeartbeat(t, mgr, 2, p01GoneBound, "the fixture never became ready after Start")
	if !p01FixtureAlive(t, st.PID, exe, st.StartedAt) {
		t.Fatalf("the fixture at pid %d is not alive by identity after becoming ready", st.PID)
	}
	return st
}

// p01InstallStopGate arms the ADR 021 test seam so a leg can prove the graceful
// signal was handed to the platform control before it cancels. The seam is
// package-private and nil in production.
func p01InstallStopGate(mgr *Manager) chan struct{} {
	sent := make(chan struct{}, 8)
	mgr.setStopGate(func() { sent <- struct{}{} })
	return sent
}

// p01Cleanup terminates THIS test's own fixture and verifies it stopped. The
// trigger is the manager's state OR a still-growing heartbeat; the escalation path
// is a live-context Stop (the production grace path) then an identity-scoped Kill.
// It never sweeps by image name and never touches another process.
func p01Cleanup(t *testing.T, mgr *Manager, exe string, pid int, startedAt time.Time) {
	t.Helper()
	t.Cleanup(func() {
		st := mgr.Status()
		live := st.State != StateExited && st.State != StateFailed
		printing := p01HeartbeatGrowing(t, mgr, p01AliveWindow)
		if !live && !printing {
			return
		}
		t.Logf("cleanup: the fixture (pid %d, state %q, printing=%v) is still running, ending it",
			pid, st.State, printing)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := mgr.Stop(ctx); err != nil {
			t.Logf("cleanup Stop returned: %v", err)
		}
		if st := mgr.Status(); st.State != StateExited && st.State != StateFailed {
			t.Logf("cleanup: the grace path did not end the fixture, escalating to Kill()")
			_ = mgr.Kill()
		}
		p01AssertHeartbeatStops(t, mgr, "cleanup")
		if p01FixtureAlive(t, pid, exe, startedAt) {
			t.Logf("cleanup note: the platform prober still reports pid %d alive (corroborating "+
				"only — the heartbeat and the reaped exit are the authoritative evidence)", pid)
		}
	})
}

// p01CleanupManagerStatus is the marker-fixture cleanup for the P4 legs.
func p01CleanupManagerStatus(t *testing.T, mgr *Manager) {
	t.Helper()
	t.Cleanup(func() {
		st := mgr.Status()
		if st.State == StateExited || st.State == StateFailed {
			return
		}
		t.Logf("cleanup: the manager is still %q, ending its process", st.State)
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		if err := mgr.Stop(ctx); err != nil {
			t.Logf("cleanup Stop returned: %v", err)
		}
		if st := mgr.Status(); st.State != StateExited && st.State != StateFailed {
			_ = mgr.Kill()
		}
		p01AwaitTerminalState(t, mgr, p01GoneBound, "cleanup")
	})
}

// TestStopCancelledContextEndsTheProcess is P3, the defect leg: the graceful
// signal was delivered, the fixture ignored it, and the caller's context is
// cancelled inside the grace period. Pre-fix the fixture keeps executing and the
// manager never confirms an exit.
func TestStopCancelledContextEndsTheProcess(t *testing.T) {
	exe := buildFakeRuntimeForTest(t)
	mgr := NewManager()
	st := p01StartStubborn(t, mgr, exe)
	p01Cleanup(t, mgr, exe, st.PID, st.StartedAt)

	sent := p01InstallStopGate(mgr)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- mgr.Stop(ctx) }()

	// Barrier 1: the graceful signal was handed to the platform control.
	select {
	case <-sent:
	case <-time.After(p01StateBound):
		t.Fatal("Stop never reached the point after GracefulStop")
	}
	// Barrier 2: the fixture is STILL executing despite the signal — the exact
	// precondition of the defect, proven rather than assumed.
	if !p01HeartbeatGrowing(t, mgr, p01AliveWindow) {
		t.Fatalf("the fixture stopped on its own after the graceful signal, so the stubborn-process "+
			"precondition is not met; manager log: %v", p01LogTail(mgr))
	}

	// The cancellation lands inside the grace period.
	cancel()

	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Stop error = %v, want context.Canceled: the cancelled caller keeps its semantics", err)
		}
	case <-time.After(p01CallBound):
		t.Fatalf("Stop did not return within %s after the cancellation", p01CallBound)
	}

	p01AssertHeartbeatStops(t, mgr, "P3 cancelled ctx mid-grace")
	final := p01AwaitReaped(t, mgr, "P3 after the cancelled stop")
	if final.PID != st.PID {
		t.Errorf("terminal record pid = %d, want the original %d", final.PID, st.PID)
	}
	if p01FixtureAlive(t, st.PID, exe, st.StartedAt) {
		t.Logf("P3 note: the platform prober still reports pid %d alive; the heartbeat and the reaped "+
			"exit both confirm termination (Windows process-object limitation)", st.PID)
	}
}

// TestStopNaturalExitRacingCancellation is P4, the race guard: a natural exit that
// coincides with the cancellation must keep every invariant in BOTH interleavings.
// It is a GUARD, not a defect leg — the fixture leaves on its own clock, so it
// passes on the pre-fix bytes as well.
func TestStopNaturalExitRacingCancellation(t *testing.T) {
	exe := buildFakeRuntimeForTest(t)

	t.Run("cancel-first", func(t *testing.T) {
		dir := t.TempDir()
		mgr := NewManager()
		if err := mgr.Start(context.Background(), CommandSpec{
			Executable:       exe,
			Args:             []string{"signal-delay", dir, "8000"},
			WorkingDirectory: filepath.Dir(exe),
		}); err != nil {
			t.Fatalf("Start: %v", err)
		}
		live := mgr.Status()
		// Readiness barrier: the fixture installed its signal handlers.
		ready := waitForDwellMarker(t, filepath.Join(dir, "ready.json"), p01MarkerBound)
		if ready.Event != "ready" || ready.PID != live.PID || !pathsEqual(exe, ready.Executable) {
			t.Fatalf("ready marker = %+v, want event=ready pid=%d exe=%s", ready, live.PID, exe)
		}
		p01CleanupManagerStatus(t, mgr)

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := make(chan error, 1)
		go func() { done <- mgr.Stop(ctx) }()

		// Barrier: the fixture ACKNOWLEDGED the real OS signal.
		sig := waitForDwellMarker(t, filepath.Join(dir, "signal.json"), p01MarkerBound)
		if sig.Event != "signal" || sig.PID != live.PID {
			t.Fatalf("signal marker = %+v, want event=signal pid=%d", sig, live.PID)
		}

		cancel() // inside the grace period; the natural exit is still ahead

		select {
		case err := <-done:
			if !errors.Is(err, context.Canceled) {
				t.Fatalf("Stop error = %v, want context.Canceled", err)
			}
		case <-time.After(p01CallBound):
			t.Fatalf("Stop did not return within %s after the cancellation", p01CallBound)
		}

		// The fixture must not outlive the bounded window: after the fix it is
		// killed, before the fix its own clock ends it. Either way the exit is
		// confirmed and the prober sees it gone.
		p01AwaitReaped(t, mgr, "P4 cancel-first")
		p01AwaitProcessGone(t, live.PID, exe, live.StartedAt, 15*time.Second, "P4 cancel-first")
	})

	t.Run("exit-first", func(t *testing.T) {
		dir := t.TempDir()
		mgr := NewManager()
		if err := mgr.Start(context.Background(), CommandSpec{
			Executable:       exe,
			Args:             []string{"signal-delay", dir, "600"},
			WorkingDirectory: filepath.Dir(exe),
		}); err != nil {
			t.Fatalf("Start: %v", err)
		}
		live := mgr.Status()
		waitForDwellMarker(t, filepath.Join(dir, "ready.json"), p01MarkerBound)
		p01CleanupManagerStatus(t, mgr)

		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		done := make(chan error, 1)
		go func() { done <- mgr.Stop(ctx) }()

		// The fixture exits on its own clock well inside the grace period, so the
		// exit branch wins: Stop must report success, never a cancellation.
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("Stop error = %v, want nil: the process exited by itself first", err)
			}
		case <-time.After(p01CallBound):
			t.Fatalf("Stop did not return within %s", p01CallBound)
		}

		// Only now is the caller's context cancelled, after the stop completed.
		cancel()

		p01AwaitReaped(t, mgr, "P4 exit-first")
		p01AwaitProcessGone(t, live.PID, exe, live.StartedAt, p01GoneBound, "P4 exit-first")

		// A stop requested after the process is gone must not hang, panic, or
		// invent a second owner of cmd.Wait().
		second := make(chan error, 1)
		go func() { second <- mgr.Stop(ctx) }()
		select {
		case err := <-second:
			if err != nil {
				t.Errorf("Stop after exit = %v, want nil (no process left to stop)", err)
			}
		case <-time.After(p01CallBound):
			t.Errorf("Stop after exit did not return within %s", p01CallBound)
		}
	})
}

// TestStopRepeatedStopAndKillAfterCancelledStop is P5: after the cancelled stop
// ended the process, further Stop / Kill calls are idempotent and truthful.
func TestStopRepeatedStopAndKillAfterCancelledStop(t *testing.T) {
	exe := buildFakeRuntimeForTest(t)
	mgr := NewManager()
	st := p01StartStubborn(t, mgr, exe)
	p01Cleanup(t, mgr, exe, st.PID, st.StartedAt)

	sent := p01InstallStopGate(mgr)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- mgr.Stop(ctx) }()
	select {
	case <-sent:
	case <-time.After(p01StateBound):
		t.Fatal("Stop never reached the point after GracefulStop")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Stop error = %v, want context.Canceled", err)
		}
	case <-time.After(p01CallBound):
		t.Fatalf("Stop did not return within %s", p01CallBound)
	}
	p01AssertHeartbeatStops(t, mgr, "P5 after the cancelled stop")
	p01AwaitReaped(t, mgr, "P5 after the cancelled stop")

	// (a) a second Stop with a LIVE context: the process is gone, so it returns
	// nil promptly instead of signalling a dead process or hanging.
	liveCtx, liveCancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer liveCancel()
	second := make(chan error, 1)
	go func() { second <- mgr.Stop(liveCtx) }()
	select {
	case err := <-second:
		if err != nil {
			t.Errorf("second Stop = %v, want nil", err)
		}
	case <-time.After(p01CallBound):
		t.Errorf("second Stop did not return within %s", p01CallBound)
	}

	// (b) Kill reports the already-gone fact (ADR 016 §2.1) instead of
	// manufacturing a success or a bogus OS refusal.
	if err := mgr.Kill(); !errors.Is(err, platform.ErrKillAlreadyGone) {
		t.Errorf("Kill after the process is gone = %v, want %v", err, platform.ErrKillAlreadyGone)
	}

	// (c) the terminal record is neither overwritten nor loses its identity.
	after := mgr.Status()
	if after.State != StateExited && after.State != StateFailed {
		t.Errorf("state after the repeated calls = %q, want a terminal state", after.State)
	}
	if after.PID != st.PID {
		t.Errorf("record pid = %d, want the original %d", after.PID, st.PID)
	}
}

// TestStopCancelledContextFinalizesOnce is P6: done closes once, the terminal
// record is written once, and concurrent readers around finalization are
// race-free. A second owner of cmd.Wait() would panic and take the test binary
// down, which is how this leg detects it.
func TestStopCancelledContextFinalizesOnce(t *testing.T) {
	exe := buildFakeRuntimeForTest(t)
	mgr := NewManager()
	st := p01StartStubborn(t, mgr, exe)
	p01Cleanup(t, mgr, exe, st.PID, st.StartedAt)

	doneCh := mgr.GetDoneChannel()
	if doneCh == nil {
		t.Fatal("GetDoneChannel returned nil for a running process")
	}

	sent := p01InstallStopGate(mgr)
	ctx, cancel := context.WithCancel(context.Background())
	stopDone := make(chan error, 1)
	go func() { stopDone <- mgr.Stop(ctx) }()
	select {
	case <-sent:
	case <-time.After(p01StateBound):
		t.Fatal("Stop never reached the point after GracefulStop")
	}

	// Concurrent readers during the finalization window.
	readers := make(chan struct{})
	go func() {
		defer close(readers)
		var wg sync.WaitGroup
		for i := 0; i < 4; i++ {
			wg.Add(1)
			go func() { defer wg.Done(); _ = mgr.Status() }()
		}
		wg.Add(1)
		go func() { defer wg.Done(); _ = mgr.GetDoneChannel() }()
		wg.Wait()
	}()

	cancel()
	select {
	case err := <-stopDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Stop error = %v, want context.Canceled", err)
		}
	case <-time.After(p01CallBound):
		t.Fatalf("Stop did not return within %s", p01CallBound)
	}
	select {
	case <-readers:
	case <-time.After(p01CallBound):
		t.Fatal("concurrent Status/GetDoneChannel readers did not settle")
	}

	p01AssertHeartbeatStops(t, mgr, "P6")
	p01AwaitReaped(t, mgr, "P6")

	// The terminal record is stable across repeated reads: finalization happened
	// exactly once and nothing rewrote it.
	first := mgr.Status()
	for i := 0; i < 3; i++ {
		time.Sleep(100 * time.Millisecond)
		again := mgr.Status()
		if again.State != first.State || again.ExitClass != first.ExitClass ||
			(again.ExitCode == nil) != (first.ExitCode == nil) ||
			(again.ExitCode != nil && first.ExitCode != nil && *again.ExitCode != *first.ExitCode) {
			t.Fatalf("the terminal record changed after finalization: %+v then %+v", first, again)
		}
	}

	// After finalization a concurrent burst of writers/readers on the retired
	// process must stay benign: no panic, no hang, no record change.
	burst := make(chan struct{})
	go func() {
		defer close(burst)
		var wg sync.WaitGroup
		for i := 0; i < 3; i++ {
			wg.Add(1)
			go func() { defer wg.Done(); _ = mgr.Stop(context.Background()) }()
		}
		wg.Add(1)
		go func() { defer wg.Done(); _ = mgr.Kill() }()
		wg.Add(1)
		go func() { defer wg.Done(); _ = mgr.Status() }()
		wg.Wait()
	}()
	select {
	case <-burst:
	case <-time.After(p01CallBound):
		t.Fatal("the post-finalization Stop/Kill/Status burst did not settle")
	}
	if last := mgr.Status(); last.State != first.State {
		t.Errorf("the record changed after the burst: %q then %q", first.State, last.State)
	}
}

// TestSupervisorCancelledStopTerminatesInstance is P7, the supervisor-level leg:
// the real process ends, the instance reaches a terminal state, and no indefinite
// "stopping" remains. Pre-fix the instance stays "stopping" with a live,
// identity-confirmed process.
func TestSupervisorCancelledStopTerminatesInstance(t *testing.T) {
	exe := buildFakeRuntimeForTest(t)
	store := newRecordingStore()
	sup := newTestSupervisor(t, store, SupervisorConfig{MaxConcurrent: 2, LogBufferSize: 64})

	model := &domain.Model{ID: "m-p01-cancel", Name: "p01-cancel-model", RuntimeID: "rt-p01"}
	rt := &domain.Runtime{ID: "rt-p01", Name: "p01-cancel-rt", Executable: exe}

	inst, err := sup.AdmitAndStart(context.Background(), model, rt, domain.ManualOwner,
		[]string{"infinite"}, nil)
	if err != nil {
		t.Fatalf("AdmitAndStart: %v", err)
	}
	ctrl, err := sup.controllerFor(inst.ID)
	if err != nil {
		t.Fatalf("controllerFor(%s): %v", inst.ID, err)
	}
	live := ctrl.Snapshot()
	if live.State != domain.InstanceStateRunning {
		t.Fatalf("launched instance state = %q, want %q", live.State, domain.InstanceStateRunning)
	}
	// The process is alive by identity BEFORE the stop, using the same anchor the
	// recovery path uses, so every later assertion is about THIS one.
	assertLiveManagedProcess(t, &live)
	p01AwaitHeartbeat(t, ctrl.manager, 2, p01GoneBound, "the supervisor fixture never became ready")
	p01CleanupSupervisor(t, sup, exe, live.PID, live.StartedAt)

	sent := p01InstallStopGate(ctrl.manager)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	stopDone := make(chan error, 1)
	go func() { stopDone <- ctrl.Stop(ctx) }()

	// Barrier 1: the graceful signal was handed to the platform control.
	select {
	case <-sent:
	case <-time.After(p01StateBound):
		t.Fatal("Stop never reached the point after GracefulStop")
	}
	// Barrier 2: the instance published "stopping" and the fixture is still
	// executing — the defect precondition, proven.
	p01AwaitInstanceState(t, ctrl, domain.InstanceStateStopping, p01StateBound)
	if !p01HeartbeatGrowing(t, ctrl.manager, p01AliveWindow) {
		t.Fatal("the fixture stopped on its own after the graceful signal, so the stubborn-process " +
			"precondition is not met")
	}

	cancel() // inside the grace period

	select {
	case err := <-stopDone:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("Stop error = %v, want context.Canceled", err)
		}
	case <-time.After(p01CallBound):
		t.Fatalf("instance Stop did not return within %s after the cancellation", p01CallBound)
	}

	// (i) the real process stopped executing and the prober corroborates it.
	p01AssertHeartbeatStops(t, ctrl.manager, "P7 supervisor cancelled stop")
	p01AwaitProcessGone(t, live.PID, exe, live.StartedAt, p01GoneBound, "P7 supervisor cancelled stop")

	// (ii)+(iii) the instance converges to a terminal state, never a stuck
	// "stopping".
	final := p01AwaitInstanceState(t, ctrl, "", p01StateBound)
	if final.State != domain.InstanceStateExited && final.State != domain.InstanceStateFailed {
		t.Fatalf("P7: the instance is stuck in %q while the process is gone — an indefinite stopping",
			final.State)
	}
	if final.ExitClass == "" {
		t.Errorf("the terminal record carries no exit class: %+v", final)
	}
	if final.PID != live.PID {
		t.Errorf("terminal record pid = %d, want the original %d", final.PID, live.PID)
	}
}

// p01AwaitInstanceState polls the published instance view until it reports want,
// or — when want is empty — any terminal state.
func p01AwaitInstanceState(t *testing.T, ctrl *InstanceController, want domain.InstanceState, bound time.Duration) domain.LaunchInstance {
	t.Helper()
	deadline := time.Now().Add(bound)
	for {
		snap := ctrl.Snapshot()
		if want != "" {
			if snap.State == want {
				return snap
			}
		} else if snap.State == domain.InstanceStateExited || snap.State == domain.InstanceStateFailed {
			return snap
		}
		if time.Now().After(deadline) {
			t.Fatalf("the instance never reached %q within %s (last %q)", want, bound, snap.State)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// p01CleanupSupervisor is the identity-scoped supervisor-level guarantee: it ends
// this test's own fixture, requires the instance to reach a terminal state, and
// notes the prober's verdict without letting it carry the assertion. It never
// sweeps by image name and never touches another stand's process.
func p01CleanupSupervisor(t *testing.T, sup *Supervisor, exe string, pid int, startedAt time.Time) {
	t.Helper()
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		for _, ctrl := range supervisorControllers(sup) {
			s := ctrl.Snapshot()
			if s.PID != pid || s.State == domain.InstanceStateExited || s.State == domain.InstanceStateFailed {
				continue
			}
			t.Logf("cleanup: the supervisor fixture (pid %d) is still %q, ending it", pid, s.State)
			_ = ctrl.Stop(ctx)
			if s := ctrl.Snapshot(); s.State != domain.InstanceStateExited &&
				s.State != domain.InstanceStateFailed {
				_ = ctrl.manager.Kill()
			}
		}
		deadline := time.Now().Add(p01GoneBound)
		for {
			snap := ctrlSnapshotFor(sup, pid)
			if snap == nil || snap.State == domain.InstanceStateExited || snap.State == domain.InstanceStateFailed {
				break
			}
			if time.Now().After(deadline) {
				t.Errorf("cleanup: the supervisor fixture (pid %d) is still %q", pid, snap.State)
				break
			}
			time.Sleep(100 * time.Millisecond)
		}
		if p01FixtureAlive(t, pid, exe, startedAt) {
			t.Logf("cleanup note: the platform prober still reports pid %d alive (corroborating only)", pid)
		}
	})
}

// ctrlSnapshotFor returns the published view of the controller owning pid.
func ctrlSnapshotFor(sup *Supervisor, pid int) *domain.LaunchInstance {
	for _, ctrl := range supervisorControllers(sup) {
		if snap := ctrl.Snapshot(); snap.PID == pid {
			return &snap
		}
	}
	return nil
}

// supervisorControllers snapshots the registry under the supervisor lock.
func supervisorControllers(sup *Supervisor) []*InstanceController {
	sup.mu.RLock()
	defer sup.mu.RUnlock()
	out := make([]*InstanceController, 0, len(sup.instances))
	for _, ctrl := range sup.instances {
		out = append(out, ctrl)
	}
	return out
}
