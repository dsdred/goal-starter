package platform

import (
	"errors"
	"os/exec"
)

// ProcessControl manages platform-specific process lifecycle operations.
type ProcessControl interface {
	// AfterStart is called immediately after the process is started.
	// It receives the PID of the newly started process.
	AfterStart(pid int) error

	// GracefulStop requests the process to stop cleanly.
	// On Windows this may signal a console control event.
	// On Unix this sends SIGTERM to the process group.
	GracefulStop() error

	// ForceKill terminates the process and all its children.
	// On Windows this terminates the Job Object.
	// On Unix this sends SIGKILL to the process group.
	ForceKill() error

	// WasSignaled reports whether the process was terminated by a signal
	// (e.g., SIGKILL on Unix or Job Object kill-on-close on Windows).
	WasSignaled() bool

	// Close releases platform-specific resources
	// (e.g., Job Object handles, process group references).
	Close() error

	// DrainGroup completes the cleanup of the process group that belongs to
	// the managed command and confirms it (MMRR-004). It returns nil ONLY
	// when the group is confirmed empty:
	//   - Linux: a bounded scan/signal loop over the existing group (PGID ==
	//     root PID). Membership is identity-anchored on the session ID
	//     captured at spawn; a member whose session differs (a recycled group
	//     identifier) is NEVER signalled and the outcome is an error. The loop
	//     is bounded in time and iterations — never infinite.
	//   - Windows: DrainGroup closes the (single, consume-then-close) Job handle
	//     through the same choke point as Close; JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
	//     terminates the whole tree by THAT close — the confirmation rests on the
	//     kernel's kill-on-close guarantee, not on a handle closed earlier.
	//   - macOS: ErrOwnershipUnsupported — there is no confirmed ownership
	//     mechanism, so an empty group can never be CONFIRMED; an unconfirmed
	//     outcome is never presented as success.
	// DrainGroup never affects processes outside the managed group.
	DrainGroup() error

	// OwnedProcessPIDs returns the PIDs of the processes this control owns,
	// INCLUDING the root PID itself (R-3.1B, ADR 026 A-026-2). It is read-only:
	// it never controls, signals or observes lifecycle state.
	//
	// Windows answers from the EXISTING Job Object membership
	// (QueryInformationJobObject / JobObjectBasicProcessIdList): a flat,
	// depth-unbounded list of the whole tree. Linux answers from ONE bounded
	// /proc pass per call over the existing process group (PGID == root PID);
	// callers must not invoke it per instance within one sampling. macOS has
	// no confirmed attribution mechanism and returns ErrOwnershipUnsupported.
	//
	// A truncated list is never returned as complete: a bounded ERROR_MORE_DATA
	// retry chain applies, and an exhausted or failed query returns an error.
	OwnedProcessPIDs() ([]int, error)
}

// ErrOwnershipUnsupported reports that the platform offers no confirmed
// process-ownership mechanism (macOS). It is an availability fact, never a
// failure of an existing mechanism, and callers render it as unavailable.
var ErrOwnershipUnsupported = errors.New("platform process ownership unsupported")

// Prepare configures cmd's SysProcAttr and returns a ProcessControl instance.
// The cmd must not yet be started when Prepare is called.
func Prepare(cmd *exec.Cmd) (ProcessControl, error) {
	return prepare(cmd)
}
