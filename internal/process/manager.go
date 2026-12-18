package process

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/dsdred/goal/internal/platform"
)

// ErrGroupCleanupUnconfirmed reports that the managed leader process exited but
// the process-group cleanup could NOT be confirmed (MMRR-004 / Cycle C Q1).
// Manager.Stop returns it (wrapped) instead of a false success when the leader
// is gone but the group drain did not confirm the group empty. It is an
// observability signal, NEVER a reclassification of the leader's exit: the
// leader's actual ExitClass is preserved, and an unconfirmed cleanup must not
// be reported as a confirmed one. Callers match it with errors.Is.
var ErrGroupCleanupUnconfirmed = errors.New("process group cleanup unconfirmed")

// State represents the lifecycle state of a managed process.
type State string

const (
	StateStopped  State = "stopped"
	StateStarting State = "starting"
	StateRunning  State = "running"
	StateStopping State = "stopping"
	StateExited   State = "exited"
	StateFailed   State = "failed"
)

// ExitClass describes why the process ended.
type ExitClass string

const (
	ExitNormal   ExitClass = "normal"   // clean exit (exit code 0)
	ExitFailure  ExitClass = "failure"  // non-zero exit code
	ExitKilled   ExitClass = "killed"   // force-killed by manager or OS
	ExitTimeout  ExitClass = "timeout"  // did not stop within timeout
	ExitContext  ExitClass = "context"  // parent context cancelled
	ExitError    ExitClass = "error"    // exec or OS error during start/wait
	ExitSignaled ExitClass = "signaled" // terminated by signal
)

// CommandSpec defines how to launch a managed process.
// Platform-specific setup (SysProcAttr, Job Objects, process groups) is done
// via platform.Prepare(cmd) — callers do not need to set SysProcAttr here.
type CommandSpec struct {
	Executable       string
	Args             []string
	WorkingDirectory string
	Environment      []string
}

// Status holds the current status of the managed process.
type Status struct {
	State     State     `json:"state"`
	PID       int       `json:"pid,omitempty"`
	StartedAt time.Time `json:"startedAt,omitempty"`
	ExitCode  *int      `json:"exitCode,omitempty"`
	ExitClass ExitClass `json:"exitClass,omitempty"`
	LastError string    `json:"lastError,omitempty"`
}

// LogEvent carries a line from a process stream.
type LogEvent struct {
	Sequence uint64    `json:"sequence,omitempty"`
	Time     time.Time `json:"time"`
	Stream   string    `json:"stream"`
	Message  string    `json:"message"`
}

// Manager owns the lifecycle of exactly one managed process.
type Manager struct {
	mu       sync.RWMutex
	status   Status
	cmd      *exec.Cmd
	control  platform.ProcessControl
	done     chan struct{}
	logSubs  map[chan LogEvent]struct{}
	logStore *LogStore
	stopReq  atomic.Bool
	// killOverride replaces the force-kill operation (test seam, ADR 016).
	killOverride func() error
	// startOverride, if set, is invoked in place of the real process spawn.
	// A nil return lets the real spawn proceed (used to count attempts); a
	// non-nil return fails Start without spawning (test seam, RB-015b).
	// It is nil in production.
	startOverride func(spec CommandSpec) error
	// stopGate, if set, is invoked by Stop after the graceful signal has been
	// handed to the platform control and before Stop waits for the process to
	// exit (test seam, ADR 021 §Test-only stop gate). It exists so a test can
	// hold a stop inside the window where the state is "stopping" and the
	// managed process is still alive. It is nil in production: the nil path
	// performs no read beyond the existing locked region, no wait, and no
	// allocation. It is package-private and has no exported installer, so no
	// caller outside internal/process and no configuration can widen the window.
	stopGate func()
	// prepareOverride, if set, is used in place of platform.Prepare and supplies
	// the ProcessControl for the managed command (test seam, MMRR-007). It lets a
	// test inject a control whose Close it can count, to assert the failed-Start
	// path releases the resource deterministically — independent of GC and of any
	// handle census. It is nil in production: the nil path calls platform.Prepare
	// exactly as before. Package-private with no exported installer, so no caller
	// outside internal/process can widen it.
	prepareOverride func(cmd *exec.Cmd) (platform.ProcessControl, error)
	// drainErr holds the result of the process-group drain that ran in wait()
	// (MMRR-004 / Cycle C Q1). wait() — the single cmd.Wait() owner — writes it
	// BEFORE close(m.done), so Stop reads it after <-done with a happens-before
	// edge and no lock (no wait/Stop race). A non-nil drainErr means the leader
	// exited but the group cleanup was NOT confirmed; Stop then returns
	// ErrGroupCleanupUnconfirmed instead of a false success. The leader's actual
	// ExitClass in m.status is never altered by the drain outcome.
	drainErr error
}

// NewManager creates a Manager already in the stopped state.
func NewManager() *Manager {
	return &Manager{
		status:   Status{State: StateStopped},
		logSubs:  make(map[chan LogEvent]struct{}),
		logStore: NewLogStore(10000),
	}
}

// NewManagerWithLogStore creates a Manager with a custom LogStore.
func NewManagerWithLogStore(logStore *LogStore) *Manager {
	return &Manager{
		status:   Status{State: StateStopped},
		logSubs:  make(map[chan LogEvent]struct{}),
		logStore: logStore,
	}
}

// Start launches the process described by spec.
// It merges spec.Environment with the parent process environment so that
// user-provided variables never silently overwrite system variables.
func (m *Manager) Start(ctx context.Context, spec CommandSpec) error {
	m.mu.Lock()
	defer m.mu.Unlock()

	if m.cmd != nil {
		return errors.New("a process is already running")
	}
	if spec.Executable == "" {
		return errors.New("executable is required")
	}

	if m.startOverride != nil {
		if err := m.startOverride(spec); err != nil {
			return err
		}
	}

	// Validate executable exists.
	exePath := spec.Executable
	if !filepath.IsAbs(exePath) && spec.WorkingDirectory != "" {
		exePath = filepath.Join(spec.WorkingDirectory, exePath)
	}
	if _, err := os.Stat(exePath); err != nil {
		return fmt.Errorf("executable does not exist: %s: %w", exePath, err)
	}

	// Validate working directory.
	if spec.WorkingDirectory != "" {
		if info, err := os.Stat(spec.WorkingDirectory); err != nil || !info.IsDir() {
			return fmt.Errorf("working directory does not exist: %s: %w", spec.WorkingDirectory, err)
		}
	}

	// Merge environment: parent env first, then user vars (user vars override).
	env := mergeEnvironment(spec.Environment)

	// Use exec.Command (not CommandContext) — the manager owns process lifecycle
	// via platform.ProcessControl (Job Objects on Windows, process groups on Linux).
	// Parent context is used only for Start() operation timeout.
	cmd := exec.Command(spec.Executable, spec.Args...)
	cmd.Dir = spec.WorkingDirectory
	cmd.Env = env

	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return err
	}
	stderr, err := cmd.StderrPipe()
	if err != nil {
		return err
	}

	// platform.Prepare sets platform-specific attributes (Job Object on Windows,
	// process group on Linux) and returns a ProcessControl handle. prepareOverride
	// is a test seam (MMRR-007): when set it supplies the control so a test can
	// count the failed-Start release; it is nil in production.
	prepare := platform.Prepare
	if m.prepareOverride != nil {
		prepare = m.prepareOverride
	}
	control, err := prepare(cmd)
	if err != nil {
		return err
	}

	m.status = Status{State: StateStarting}

	if err := cmd.Start(); err != nil {
		// MMRR-007: Prepare already acquired the platform resource (Windows
		// Job Object handle). Release it on the failed-Start path — the only
		// other Close calls live in the AfterStart failure path and wait(),
		// neither of which is reached here. The handle is otherwise reclaimed
		// only by the GC finalizer (a handle census therefore cannot observe
		// the leak); explicit release makes it deterministic. Close is
		// once-idempotent.
		_ = control.Close()
		m.status = Status{
			State:     StateFailed,
			ExitClass: ExitError,
			LastError: err.Error(),
		}
		return err
	}

	if err := control.AfterStart(cmd.Process.Pid); err != nil {
		// Kill the process and wait to ensure resources are released.
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		_ = control.Close()
		m.status = Status{
			State:     StateFailed,
			ExitClass: ExitError,
			LastError: err.Error(),
		}
		return err
	}

	m.cmd = cmd
	m.control = control
	m.done = make(chan struct{})
	m.stopReq.Store(false)
	m.status = Status{
		State:     StateRunning,
		PID:       cmd.Process.Pid,
		StartedAt: time.Now(),
	}

	go m.readPipe("stdout", stdout)
	go m.readPipe("stderr", stderr)
	go m.wait(cmd, control)
	return nil
}

// forceKillConfirmTimeout bounds the exit confirmation AFTER a force-kill was
// sent because the caller's context was done. It is deliberately independent of
// that context (the caller is the one that went away) and bounded (Stop runs
// under the instance's lifecycleMu and inside a shutdown budget). It is a
// confirmation bound, not a grace period: the kill has already been sent, and if
// the bound elapses without an exit confirmation Stop still returns the
// caller's error — the exit is then confirmed asynchronously by wait(), the
// single owner of cmd.Wait().
const forceKillConfirmTimeout = 5 * time.Second

// Stop requests a graceful shutdown and waits until the process exits or the
// grace period expires (then force-kills). A done caller context does not
// abandon the process: the same force-kill is sent, the exit is confirmed under
// a bound independent of that context, and the caller still receives
// ctx.Err(). A successfully sent signal is never treated as an exit
// confirmation.
func (m *Manager) Stop(ctx context.Context) error {
	m.mu.Lock()
	if m.cmd == nil {
		m.mu.Unlock()
		return nil
	}
	done := m.done
	control := m.control
	gate := m.stopGate
	m.status.State = StateStopping
	m.stopReq.Store(true)
	m.mu.Unlock()

	// Send SIGTERM to process group / job.
	gracefulErr := control.GracefulStop()
	if gracefulErr != nil {
		m.publish(LogEvent{
			Time:    time.Now(),
			Stream:  "system",
			Message: fmt.Sprintf("graceful stop signal failed: %v", gracefulErr),
		})
	}

	// Test seam (ADR 021): the gate runs inside the stopping window, after the
	// graceful signal and before any wait for the exit, so a test can read the
	// transitional state while the process is still alive. It is nil in
	// production, and it never holds m.mu — the readers under test must not be
	// blocked by the stop.
	if gate != nil {
		gate()
	}

	// Wait for process to exit or force-kill after timeout.
	var forceErr error
	select {
	case <-done:
		// Process exited gracefully. If the group cleanup could NOT be confirmed
		// (MMRR-004 / Cycle C Q1), return ErrGroupCleanupUnconfirmed instead of a
		// false success — the leader's exit class is untouched (wait() already set
		// it from the leader's own exit). Otherwise return the graceful error
		// (usually nil). m.drainErr is written by wait() before close(done), so
		// this post-<-done read is race-free via the channel happens-before edge.
		if m.drainErr != nil {
			return fmt.Errorf("%w: %v", ErrGroupCleanupUnconfirmed, m.drainErr)
		}
		return gracefulErr
	case <-time.After(5 * time.Second):
		// Grace period elapsed: force-kill. The ctx.Done() branch below sends the
		// same kill, so neither branch depends on the caller staying connected.
		forceErr = control.ForceKill()
		if forceErr != nil && forceErr != syscall.ESRCH {
			m.publish(LogEvent{
				Time:    time.Now(),
				Stream:  "system",
				Message: fmt.Sprintf("force kill failed: %v", forceErr),
			})
		}

		// Wait for process to fully terminate after force kill.
		select {
		case <-done:
			// An unconfirmed group cleanup (MMRR-004 / Cycle C Q1) takes priority
			// over the force-kill result so Stop never returns a false success;
			// the leader's exit class is untouched. Otherwise return the more
			// informative error (existing behaviour preserved).
			if m.drainErr != nil {
				return fmt.Errorf("%w: %v", ErrGroupCleanupUnconfirmed, m.drainErr)
			}
			if gracefulErr != nil {
				return gracefulErr
			}
			return forceErr
		case <-ctx.Done():
			// Cancellation context preserved: the leader's exit/cleanup state is
			// not confirmed on this branch, so the caller receives ctx.Err()
			// (existing contract). A cleanup outcome, if any, is surfaced via the
			// wait() system event and the instance LastError warning — never as a
			// fabricated success.
			return ctx.Err()
		}
	case <-ctx.Done():
		// The caller went away before the grace period confirmed an exit. That
		// must not leave the process running: send the same force-kill the timer
		// branch sends, then confirm the exit through done under a bound that does
		// not depend on the cancelled context. Sending the kill is not an exit
		// confirmation, and the caller still receives the cancellation it is
		// entitled to — never a fabricated success.
		forceErr = control.ForceKill()
		if forceErr != nil && forceErr != syscall.ESRCH {
			m.publish(LogEvent{
				Time:    time.Now(),
				Stream:  "system",
				Message: fmt.Sprintf("force kill failed: %v", forceErr),
			})
		}
		select {
		case <-done:
		case <-time.After(forceKillConfirmTimeout):
		}
		return ctx.Err()
	}
}

// Kill force-terminates the managed process (SIGKILL to the process group /
// Job Object TerminateProcess, ADR 016 §4 rollback step 1).
//
// It returns nil when the OS accepted the kill. A nil result is NOT an exit
// confirmation: the process exit is confirmed only when the Manager's
// done channel closes (the single cmd.Wait() owner). It returns
// platform.ErrKillAlreadyGone when the process no longer existed (reclassify
// as confirmed dead per ADR 016 §2.1), or a genuine OS refusal error
// (Outcome D) otherwise.
func (m *Manager) Kill() error {
	m.mu.Lock()
	kill := m.killOverride
	control := m.control
	m.mu.Unlock()
	if kill != nil {
		return kill()
	}
	if control == nil {
		return platform.ErrKillAlreadyGone
	}
	return control.ForceKill()
}

// SetKillOverride replaces the force-kill operation (test seam, ADR 016).
func (m *Manager) SetKillOverride(fn func() error) {
	m.mu.Lock()
	m.killOverride = fn
	m.mu.Unlock()
}

// SetStartOverride installs the spawn override (test seam, RB-015b).
func (m *Manager) SetStartOverride(fn func(spec CommandSpec) error) {
	m.mu.Lock()
	m.startOverride = fn
	m.mu.Unlock()
}

// setStopGate installs the stop gate (test seam, ADR 021 §Test-only stop gate).
// It is deliberately package-private: the seam must not become an API, a
// configuration switch, or anything a production caller can reach. Pass nil to
// restore the default path.
func (m *Manager) setStopGate(fn func()) {
	m.mu.Lock()
	m.stopGate = fn
	m.mu.Unlock()
}

// Status returns a snapshot of the current managed process status.
func (m *Manager) Status() Status {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.status
}

// Subscribe creates a channel for live log events.
// The caller MUST close the returned cleanup function.
func (m *Manager) Subscribe() (<-chan LogEvent, func()) {
	ch := make(chan LogEvent, 64)
	m.mu.Lock()
	m.logSubs[ch] = struct{}{}
	m.mu.Unlock()
	return ch, func() {
		m.mu.Lock()
		delete(m.logSubs, ch)
		close(ch)
		m.mu.Unlock()
	}
}

// GetDoneChannel returns the manager's done channel for monitoring.
func (m *Manager) GetDoneChannel() <-chan struct{} {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.done
}

// Control returns the platform.ProcessControl for this manager.
// Returns nil if manager is not started.
func (m *Manager) Control() platform.ProcessControl {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.control
}

// wait is the SINGLE owner of cmd.Wait(). It runs in its own goroutine.
func (m *Manager) wait(cmd *exec.Cmd, control platform.ProcessControl) {
	err := cmd.Wait()

	// Read exit code BEFORE closing platform resources (Job Object on Windows,
	// process group on Linux). On Windows, closing the Job Object can invalidate
	// ProcessState._ExitCode, causing GetExitCodeProcess() to return stale/garbage values.
	var exitCodePtr *int
	if cmd.ProcessState != nil {
		exitCodePtr = exitCodeFromProcessState(cmd.ProcessState)
	}

	// MMRR-004: complete and CONFIRM the process-group cleanup before the
	// platform resources are released and before done closes, so a successful
	// Stop means the whole group is dead, not only the leader. This runs in the
	// single cmd.Wait() owner goroutine (the single-Wait-owner invariant is
	// preserved). An unconfirmed outcome is never silent: it is published as a
	// system event and is never reported as a confirmed cleanup. Exit-class
	// semantics below are untouched — the drain confirms group death, it does
	// not reclassify the leader's exit.
	drainErr := control.DrainGroup()
	if drainErr != nil {
		m.publish(LogEvent{
			Time:    time.Now(),
			Stream:  "system",
			Message: fmt.Sprintf("process group cleanup unconfirmed: %v", drainErr),
		})
	}

	// Close platform resources (job object, process group).
	_ = control.Close()

	exitClass := ExitNormal

	if err != nil {
		if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
			exitClass = ExitContext
		} else if err.Error() == "signal: killed" || err == exec.ErrNotFound {
			exitClass = ExitKilled
		} else {
			exitClass = ExitError
		}
		m.publish(LogEvent{
			Time:    time.Now(),
			Stream:  "system",
			Message: fmt.Sprintf("wait error: %v", err),
		})
	}

	// Intentional stop takes highest priority: if Stop() was requested, the
	// process was terminated by GoAl regardless of the OS exit code.
	// On Windows, CTRL_BREAK_EVENT produces 0xC000013A (STATUS_CONTROL_C_EXIT);
	// on Linux, SIGTERM may produce 143. These are all intentional stops.
	if m.stopReq.Load() {
		exitClass = ExitSignaled
	} else if control.WasSignaled() {
		exitClass = ExitSignaled
	} else if exitCodePtr != nil && *exitCodePtr == 0 {
		exitClass = ExitNormal
	} else if exitCodePtr != nil && *exitCodePtr != 0 {
		exitClass = ExitFailure
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	// Only update status if we're still the active process.
	if m.cmd == cmd {
		m.status.State = StateExited
		m.status.ExitCode = exitCodePtr
		m.status.ExitClass = exitClass
		if err != nil && m.status.LastError == "" {
			m.status.LastError = err.Error()
		}
		m.cmd = nil
		m.control = nil
	}

	// MMRR-004 / Cycle C Q1: expose the drain result to Stop. The write happens
	// under m.mu BEFORE close(m.done), so Stop reads it after <-done with a
	// happens-before edge — no lock needed on the read side and no wait/Stop race.
	// This never touches the leader's exit class (m.status.ExitClass above): the
	// drain confirms group death, it does not reclassify the leader's exit.
	m.drainErr = drainErr

	close(m.done)
}

// exitCodeFromProcessState extracts the exit code from *os.ProcessState
// and returns a pointer to it, allocated on the heap.
//
// Heap allocation is required because the returned pointer is stored in
// m.status.ExitCode and outlives the wait() goroutine's stack frame.
func exitCodeFromProcessState(state *os.ProcessState) *int {
	if state == nil {
		return nil
	}
	code := state.ExitCode()
	p := new(int)
	*p = code
	return p
}

// mergeEnvironment merges user-provided environment variables with the
// parent process environment. User variables take precedence (overwrite).
func mergeEnvironment(userEnv []string) []string {
	// Start with parent environment.
	parentEnv := os.Environ()

	if len(userEnv) == 0 {
		return parentEnv
	}

	// Build a map of user-provided variables.
	overrides := make(map[string]string)
	for _, ev := range userEnv {
		idx := -1
		for i, c := range ev {
			if c == '=' {
				idx = i
				break
			}
			if c == ';' || c == ' ' {
				break
			}
		}
		if idx > 0 {
			key := ev[:idx]
			val := ev[idx+1:]
			overrides[key] = val
		}
	}

	// Merge: parent env first, then user overrides.
	result := make([]string, 0, len(parentEnv)+len(overrides))
	parentKeys := make(map[string]bool)

	for _, ev := range parentEnv {
		idx := -1
		for i, c := range ev {
			if c == '=' {
				idx = i
				break
			}
		}
		if idx > 0 {
			key := ev[:idx]
			if override, ok := overrides[key]; ok {
				result = append(result, key+"="+override)
				parentKeys[key] = true
			} else {
				result = append(result, ev)
			}
		} else {
			result = append(result, ev)
		}
	}

	// Add user-only variables (not in parent env).
	for key, val := range overrides {
		if !parentKeys[key] {
			result = append(result, key+"="+val)
		}
	}

	return result
}

// publish sends a log event to all subscribers and stores it in the log store.
// It tracks dropped events and publishes a gap event when messages are lost.
func (m *Manager) publish(ev LogEvent) {
	// Store in log store if available.
	if m.logStore != nil {
		m.logStore.Add(ev)
	}

	m.mu.RLock()
	defer m.mu.RUnlock()

	dropped := 0
	for ch := range m.logSubs {
		select {
		case ch <- ev:
		default:
			dropped++
		}
	}

	// Publish gap event if any messages were dropped.
	if dropped > 0 {
		gap := LogEvent{
			Time:    time.Now(),
			Stream:  "system",
			Message: fmt.Sprintf("log gap: %d events dropped", dropped),
		}
		if m.logStore != nil {
			m.logStore.Add(gap)
		}
		// Publish gap event to subscribers (non-blocking).
		for ch := range m.logSubs {
			select {
			case ch <- gap:
			default:
			}
		}
	}
}

// GetLogStore returns the log store for querying historical logs.
func (m *Manager) GetLogStore() *LogStore {
	return m.logStore
}

// readPipe reads lines from a process pipe and publishes them as log events.
func (m *Manager) readPipe(stream string, r io.Reader) {
	s := bufio.NewScanner(r)
	buf := make([]byte, 0, 64*1024)
	s.Buffer(buf, 1024*1024)
	for s.Scan() {
		m.publish(LogEvent{
			Time:    time.Now(),
			Stream:  stream,
			Message: s.Text(),
		})
	}
	if err := s.Err(); err != nil {
		m.publish(LogEvent{
			Time:    time.Now(),
			Stream:  "system",
			Message: fmt.Sprintf("%s scanner error: %v", stream, err),
		})
	}
}
