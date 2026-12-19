//go:build !windows

package platform

import (
	"fmt"
	"os/exec"
	"sync"
	"syscall"
	"time"
)

type unixControl struct {
	mu          sync.Mutex
	pid         int
	sid         int // leader's session ID, captured at spawn (group-identity anchor)
	once        sync.Once
	closed      bool
	killedBySig bool // true if killed via SIGKILL

	// Test seams (nil in production): drainGroupScan answers the live members
	// of the group with each member's session ID; drainGroupKill signals the
	// group. Unit tests swap these to prove the bounded loop and the
	// foreign-process guard without real processes.
	drainGroupScan func(pgid int) (map[int]int, error)
	drainGroupKill func(pgid int) error
}

func prepare(cmd *exec.Cmd) (ProcessControl, error) {
	// Run in a separate process group so we can signal the entire group.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	return &unixControl{}, nil
}

func (u *unixControl) AfterStart(pid int) error {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.pid = pid
	// Capture the group identity anchor at spawn, while the leader is alive:
	// its session ID lets DrainGroup later prove a surviving group still
	// belongs to this instance and never to a recycled process group.
	u.sid = unixGroupSessionID(pid)
	return nil
}

func (u *unixControl) GracefulStop() error {
	u.mu.Lock()
	pid := u.pid
	u.mu.Unlock()

	if pid <= 0 {
		return fmt.Errorf("no process started")
	}

	// Send SIGTERM to the process group (negative PID = process group).
	if err := syscall.Kill(-pid, syscall.SIGTERM); err != nil {
		if err == syscall.ESRCH {
			// Process group already gone.
			return nil
		}
		return fmt.Errorf("SIGTERM to process group %d: %w", pid, err)
	}
	return nil
}

func (u *unixControl) ForceKill() error {
	u.mu.Lock()
	pid := u.pid
	u.mu.Unlock()

	if pid <= 0 {
		return nil
	}

	// Send SIGKILL to the process group.
	if err := syscall.Kill(-pid, syscall.SIGKILL); err != nil {
		if err == syscall.ESRCH {
			// Already gone.
			return nil
		}
		return fmt.Errorf("SIGKILL to process group %d: %w", pid, err)
	}
	u.mu.Lock()
	u.killedBySig = true
	u.mu.Unlock()
	return nil
}

func (u *unixControl) WasSignaled() bool {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.killedBySig
}

func (u *unixControl) Close() error {
	u.mu.Lock()
	defer u.mu.Unlock()
	u.once.Do(func() {
		u.closed = true
	})
	return nil
}

// groupDrainDeadline bounds the total time DrainGroup may spend; groupDrainMax
// bounds the scan/signal iterations. Both are finite — the drain is never an
// infinite loop (Owner constraint, MMRR-004).
const (
	groupDrainDeadline = 3 * time.Second
	groupDrainMax      = 20
	groupDrainPoll     = 50 * time.Millisecond
)

// DrainGroup completes the cleanup of this instance's process group and
// confirms it empty (MMRR-004). On Linux it scans the existing group (PGID ==
// the leader PID set by prepare's Setpgid) in a bounded loop: every live
// member must carry the session ID captured at spawn, which proves the group
// still belongs to this instance — a group whose session differs (a recycled
// PGID) is NEVER signalled and the outcome is an error. SIGKILL is sent to the
// group and the scan repeated until the group is confirmed empty or a bound is
// reached. On macOS there is no confirmed ownership mechanism, so the group
// can never be CONFIRMED empty: DrainGroup returns ErrOwnershipUnsupported and
// an unconfirmed outcome is never presented as success.
func (u *unixControl) DrainGroup() error {
	u.mu.Lock()
	pid, sid := u.pid, u.sid
	scan, kill := u.drainGroupScan, u.drainGroupKill
	u.mu.Unlock()

	if pid <= 0 {
		return nil // nothing was ever started; the group cannot exist
	}
	if scan == nil {
		scan = drainGroupSessionScan
	}
	if kill == nil {
		kill = func(pgid int) error {
			if err := syscall.Kill(-pgid, syscall.SIGKILL); err != nil && err != syscall.ESRCH {
				return err
			}
			return nil
		}
	}
	if sid <= 0 {
		// The group identity anchor was never captured (the platform has no
		// confirmed mechanism, or the leader died before AfterStart). Membership
		// can never be confirmed, so the group is never signalled.
		return ErrOwnershipUnsupported
	}

	deadline := time.Now().Add(groupDrainDeadline)
	for iter := 0; iter < groupDrainMax; iter++ {
		sessions, err := scan(pid)
		if err != nil {
			return fmt.Errorf("drain group %d scan: %w", pid, err)
		}
		if len(sessions) == 0 {
			return nil // confirmed empty
		}
		for member, msid := range sessions {
			if msid != sid {
				// A member whose session differs from the recorded leader
				// session: the group identifier was recycled by an unrelated
				// process group. Never signal a foreign process.
				return fmt.Errorf("drain group %d: member %d session %d != owned session %d (recycled group, not signalled)", pid, member, msid, sid)
			}
		}
		if err := kill(pid); err != nil {
			return fmt.Errorf("drain group %d kill: %w", pid, err)
		}
		for time.Now().Before(deadline) {
			time.Sleep(groupDrainPoll)
			again, err := scan(pid)
			if err != nil {
				return fmt.Errorf("drain group %d rescan: %w", pid, err)
			}
			if len(again) == 0 {
				return nil
			}
			if time.Now().After(deadline) {
				break
			}
		}
	}
	sessions, err := scan(pid)
	if err != nil {
		// ARB-10 / MMRR-004-Q1: the final scan's error is never discarded —
		// an unreadable group is UNCONFIRMED, never "confirmed empty".
		return fmt.Errorf("drain group %d final scan: %w", pid, err)
	}
	if len(sessions) == 0 {
		return nil
	}
	return fmt.Errorf("drain group %d: %d members survived within the bound", pid, len(sessions))
}

// OwnedProcessPIDs answers from the existing process group (PGID == root PID,
// set by prepare's Setpgid): ONE bounded /proc pass for this single group.
// Sampling code that owns several instances must use OwnedSetsForSample
// instead, which performs one /proc pass for the whole sample. macOS has no
// confirmed mechanism and answers ErrOwnershipUnsupported.
func (u *unixControl) OwnedProcessPIDs() ([]int, error) {
	u.mu.Lock()
	pid := u.pid
	u.mu.Unlock()
	if pid <= 0 {
		return nil, fmt.Errorf("owned process pids: process group not established")
	}
	return ownedGroupPIDs(pid)
}
