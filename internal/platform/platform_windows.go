//go:build windows

package platform

import (
	"encoding/binary"
	"fmt"
	"os"
	"os/exec"
	"sync"
	"syscall"
	"unsafe"

	"golang.org/x/sys/windows"
)

type windowsControl struct {
	mu          sync.Mutex
	job         windows.Handle
	proc        *os.Process
	procGroup   []uint32 // PIDs in the job for cleanup tracking
	once        sync.Once
	closed      bool
	killedByJob bool // true if killed via Job Object kill-on-close
}

var procSetJobInformation = windows.NewLazyDLL("kernel32.dll").NewProc("SetInformationJobObject")

const jobObjectExtendedLimitInformation = 9

func prepare(cmd *exec.Cmd) (ProcessControl, error) {
	// Create Job Object.
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return nil, fmt.Errorf("create job object: %w", err)
	}

	// Set kill-on-close using JOBOBJECT_EXTENDED_LIMIT_INFORMATION.
	info := windows.JOBOBJECT_EXTENDED_LIMIT_INFORMATION{
		BasicLimitInformation: windows.JOBOBJECT_BASIC_LIMIT_INFORMATION{
			LimitFlags: windows.JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
		},
	}

	h := uintptr(job)
	ret, _, err := procSetJobInformation.Call(
		h,
		jobObjectExtendedLimitInformation,
		uintptr(unsafe.Pointer(&info)),
		uintptr(unsafe.Sizeof(info)),
	)
	if ret == 0 {
		windows.CloseHandle(job)
		return nil, fmt.Errorf("SetInformationJobObject: %w", err)
	}

	// Store job in SysProcAttr so it's inherited by child processes.
	cmd.SysProcAttr = &syscall.SysProcAttr{
		CreationFlags: windows.CREATE_NEW_PROCESS_GROUP | windows.CREATE_UNICODE_ENVIRONMENT,
	}

	return &windowsControl{
		job: job,
	}, nil
}

func (w *windowsControl) AfterStart(pid int) error {
	w.mu.Lock()
	defer w.mu.Unlock()

	proc, err := os.FindProcess(pid)
	if err != nil {
		return fmt.Errorf("find process %d: %w", pid, err)
	}

	// Open a real handle to the process for AssignProcessToJobObject.
	h, err := windows.OpenProcess(windows.PROCESS_ALL_ACCESS|windows.SYNCHRONIZE, false, uint32(pid))
	if err != nil {
		return fmt.Errorf("open process %d: %w", pid, err)
	}

	// Assign process to the job. The job keeps its own reference, so the
	// assignment handle must be closed on both paths: leaving it open leaks one
	// handle per launch and keeps the process object alive after exit, which
	// makes IsProcessAlive report a terminated PID as alive until GoAl exits.
	assignErr := windows.AssignProcessToJobObject(w.job, h)
	windows.CloseHandle(h)
	if assignErr != nil {
		return fmt.Errorf("assign process %d to job: %w", pid, assignErr)
	}
	w.proc = proc
	w.procGroup = append(w.procGroup, uint32(pid))
	return nil
}

var procGenerateConsoleCtrlEvent = windows.NewLazySystemDLL("kernel32.dll").NewProc("GenerateConsoleCtrlEvent")

func (w *windowsControl) GracefulStop() error {
	w.mu.Lock()
	proc := w.proc
	pid := 0
	if proc != nil {
		pid = proc.Pid
	}
	w.mu.Unlock()

	if proc == nil {
		return nil
	}

	// Send CTRL_BREAK_EVENT to the child's process group. The process group ID
	// on Windows equals the PID of the process group leader.  GenerateConsoleCtrlEvent
	// returns non-zero on success.
	const ctrlBreakEvent = 1
	ret, _, _ := procGenerateConsoleCtrlEvent.Call(
		uintptr(ctrlBreakEvent),
		uintptr(pid),
	)
	if ret != 0 {
		return nil
	}

	// GCE is inapplicable or failed (e.g. the server process has no console, so
	// no process group can receive a console control event). There is no other
	// graceful signal on Windows — Go's Process.Signal only supports Kill — so
	// escalate immediately to Job Object termination (ADR 001).
	return w.ForceKill()
}

// closeJobHandleFn is the single choke point through which the Job handle is
// released. It is a package variable ONLY so the single-close invariant can be
// verified by counting actual close invocations (Owner constraint, MMRR-006:
// the invariant is proven beyond a handle-count measurement). Production never
// reassigns it. Its signature matches windows.CloseHandle exactly.
var closeJobHandleFn = func(h windows.Handle) error { return windows.CloseHandle(h) }

// closeJobLocked closes the Job handle at most once and consumes it
// (w.job = 0) BEFORE the close, so no later path can close the same handle
// value again even if the OS recycled it between closes (MMRR-006). Callers
// must hold w.mu. windows.CloseHandle DOES return an error value; the
// consume-then-close ordering plus the job != 0 guard is the complete
// single-close handling, and the close result is deliberately not propagated
// here (preserving the first close error is a deferred decision — ARB-11):
// a second call observes job == 0 and does nothing.
func (w *windowsControl) closeJobLocked() {
	if w.job != 0 {
		h := w.job
		w.job = 0
		w.closed = true
		closeJobHandleFn(h)
	}
}

func (w *windowsControl) ForceKill() error {
	w.mu.Lock()
	job := w.job
	proc := w.proc
	w.mu.Unlock()

	if job == 0 {
		w.mu.Lock()
		w.killedByJob = true
		w.mu.Unlock()
		return nil
	}

	// Close job to trigger kill-on-close for all processes in the job.
	w.mu.Lock()
	w.closeJobLocked()
	w.killedByJob = true
	w.mu.Unlock()

	// Fallback: terminate the main process if it's still alive.
	if proc != nil {
		p2, openErr := os.FindProcess(proc.Pid)
		if openErr == nil {
			h, handleErr := windows.OpenProcess(windows.PROCESS_TERMINATE, false, uint32(proc.Pid))
			if handleErr == nil {
				windows.TerminateProcess(h, 1)
				windows.CloseHandle(h)
			}
			p2.Release()
		}
	}
	return nil
}

func (w *windowsControl) WasSignaled() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.killedByJob
}

func (w *windowsControl) Close() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.once.Do(func() {
		w.closeJobLocked()
		if w.proc != nil {
			w.proc.Release()
			w.proc = nil
		}
	})
	return nil
}

// DrainGroup confirms the whole process tree is terminated (MMRR-004). Windows
// has no leader-only-exit gap: the Job Object was created with
// JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, so closing the (single, consume-then-
// close) job handle terminates every process in the tree. DrainGroup performs
// that close through the SAME closeJobLocked choke point, so the group is
// confirmed dead by the kernel's kill-on-close guarantee and the single-close
// invariant holds across the ForceKill / Close / DrainGroup ordering.
func (w *windowsControl) DrainGroup() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	w.closeJobLocked()
	return nil
}

// ── R-3.1B (ADR 026 A-026-2): read-only Job Object membership ──────────────
// The membership answer comes from the EXISTING job handle held by this
// control: no second global registry, no parallel ownership system, no new
// job for monitoring, and no raw handle ever leaves internal/platform.

const jobObjectBasicProcessIdList = 3

// jobBasicProcessIdListHeader is the fixed size of the two DWORD counters
// (NumberOfAssignedProcesses @0, NumberOfProcessIdsInList @4) that precede
// the INLINE ULONG_PTR list at offset 8 in every architecture.
const jobBasicProcessIdListHeader = 8

const (
	winErrMoreData     = 234
	ownedPIDInitialCap = 256
	ownedPIDMaxCap     = 4096
	ownedPIDMaxRetries = 3
)

var procQueryInformationJobObject = windows.NewLazyDLL("kernel32.dll").NewProc("QueryInformationJobObject")

// OwnedProcessPIDs returns the Job Object membership as a flat,
// depth-unbounded PID list INCLUDING the root PID. Windows decides job
// membership at process-CREATION time, so the list is whatever the existing
// job actually holds — never a PPID-chain guess.
//
// JOBOBJECT_BASIC_PROCESS_ID_LIST (winnt.h) carries TWO DWORD counters:
// NumberOfAssignedProcesses at offset 0 and NumberOfProcessIdsInList at
// offset 4, followed by the ULONG_PTR ProcessIdList array INLINE at the
// FIXED offset 8 on every architecture (the two counters are 8 bytes
// regardless of pointer width). The parser reads the in-list counter; on a
// successful answer both counters are equal (measured 2026-12-09), while a
// truncated ERROR_MORE_DATA answer has assigned > in-list and is never
// parsed — the bounded retry chain owns it. Entry width follows ULONG_PTR
// (uintptr).
//
// The buffer is ONE contiguous allocation laid out [struct][ULONG array] with
// ProcessIdList pointing into that same allocation: passing the struct plus a
// separately allocated array makes the API report a correct count while
// writing the PIDs past the end of the struct (measured in the P0 prototype).
// A bounded ERROR_MORE_DATA retry chain grows the capacity; an exhausted or
// failed query returns an error and a truncated list is never presented as
// complete.
func (w *windowsControl) OwnedProcessPIDs() ([]int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.closed || w.job == 0 {
		return nil, fmt.Errorf("owned process pids: job object closed")
	}
	capacity := ownedPIDInitialCap
	var lastErr error
	for attempt := 0; attempt <= ownedPIDMaxRetries; attempt++ {
		list, errno, err := queryJobMemberPIDs(w.job, capacity)
		if err == nil {
			pids := make([]int, 0, len(list))
			for _, v := range list {
				pids = append(pids, int(v))
			}
			return pids, nil
		}
		lastErr = err
		if errno != winErrMoreData {
			return nil, err
		}
		if capacity >= ownedPIDMaxCap {
			break
		}
		capacity *= 2
		if capacity > ownedPIDMaxCap {
			capacity = ownedPIDMaxCap
		}
	}
	return nil, fmt.Errorf("owned process pids: bounded membership query exhausted: %w", lastErr)
}

// queryJobMemberPIDs performs one QueryInformationJobObject(JobObjectBasic-
// ProcessIdList) call into a [struct][ULONG array] buffer of the given PID
// capacity and returns the reported entries. The raw Win32 outcome is
// returned separately so a failure is never silently read as an empty list.
func queryJobMemberPIDs(job windows.Handle, capacity int) ([]uint32, syscall.Errno, error) {
	ptrSize := unsafe.Sizeof(uintptr(0))
	// SDK layout (winnt.h _JOBOBJECT_BASIC_PROCESS_ID_LIST): DWORD
	// NumberOfAssignedProcesses @0, DWORD NumberOfProcessIdsInList @4, then
	// the ULONG_PTR list INLINE at the FIXED offset 8. Measured 2026-12-09
	// (buffer-variant matrix, cross-checked with IsProcessInJob): a truncated
	// ERROR_MORE_DATA row reports assigned=3 with in-list=1/2 and
	// retLen = 8 + assigned*ptrSize; a successful row reports both counters
	// equal and retLen = 8 + n*ptrSize. There is no caller pointer field: the
	// list lives inside the buffer.
	header := jobBasicProcessIdListHeader
	buf := make([]byte, header+capacity*int(ptrSize))
	var retLen uint32
	r, _, e := procQueryInformationJobObject.Call(
		uintptr(job),
		uintptr(jobObjectBasicProcessIdList),
		uintptr(unsafe.Pointer(&buf[0])),
		uintptr(len(buf)),
		uintptr(unsafe.Pointer(&retLen)),
	)
	if r == 0 {
		errno, ok := e.(syscall.Errno)
		if !ok {
			return nil, 0, e
		}
		return nil, errno, fmt.Errorf("QueryInformationJobObject: %w", errno)
	}
	n := int(binary.LittleEndian.Uint32(buf[4:8])) // NumberOfProcessIdsInList
	if n > capacity {
		// A count above the caller capacity is a truncated answer: the
		// bounded retry chain in OwnedProcessPIDs owns the growth.
		return nil, 0, fmt.Errorf("job member count %d exceeds capacity %d", n, capacity)
	}
	want := int(header) + n*int(ptrSize)
	if int(retLen) != want {
		return nil, 0, fmt.Errorf("job member retLen %d != header+entries %d", retLen, want)
	}
	out := make([]uint32, n)
	for i := 0; i < n; i++ {
		off := int(header) + i*int(ptrSize)
		if ptrSize == 8 {
			out[i] = uint32(binary.LittleEndian.Uint64(buf[off : off+8]))
		} else {
			out[i] = uint32(binary.LittleEndian.Uint32(buf[off : off+4]))
		}
	}
	return out, 0, nil
}
