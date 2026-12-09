//go:build windows

package platform

import (
	"encoding/binary"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"unsafe"

	"golang.org/x/sys/windows"
)

// buildFakeRuntimeOnce compiles the maintained fake runtime into a temp dir
// and returns its path plus a COPY under a different file name: the R-3.1B
// identity contract forbids comparing a descendant's executable with the
// root's, so the tests need two distinct executable paths.
func buildFakeRuntimeOnce(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	root := filepath.Join(dir, "fake-runtime.exe")
	out, err := exec.Command("go", "build", "-o", root, "../../testdata/fake-runtime").CombinedOutput()
	if err != nil {
		t.Fatalf("build fake-runtime: %v\n%s", err, out)
	}
	other := filepath.Join(dir, "fake-runtime-other.exe")
	data, err := os.ReadFile(root)
	if err != nil {
		t.Fatalf("read fake-runtime: %v", err)
	}
	if err := os.WriteFile(other, data, 0o755); err != nil {
		t.Fatalf("write copy: %v", err)
	}
	return root, other
}

// TestOwnedProcessPIDsJobMembership proves the read-only Job Object
// membership answer: the root and a manually assigned member are listed, the
// control itself is not, and a bounded capacity smaller than the membership
// takes the ERROR_MORE_DATA retry path and still returns the complete list.
func TestOwnedProcessPIDsJobMembership(t *testing.T) {
	rootExe, otherExe := buildFakeRuntimeOnce(t)

	cmd := exec.Command(rootExe, "infinite")
	control, err := Prepare(cmd)
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	if err := control.AfterStart(cmd.Process.Pid); err != nil {
		t.Fatalf("after start: %v", err)
	}
	defer func() {
		_ = control.ForceKill()
		_ = control.Close()
	}()

	// A second process with a DIFFERENT executable path, assigned to the same
	// existing job: membership must include it without any PPID chain.
	child := exec.Command(otherExe, "infinite")
	if err := child.Start(); err != nil {
		t.Fatalf("start child: %v", err)
	}
	defer func() { _ = child.Process.Kill(); _, _ = child.Process.Wait() }()
	w := control.(*windowsControl)
	w.mu.Lock()
	job := w.job
	w.mu.Unlock()
	h, err := windows.OpenProcess(windows.PROCESS_ALL_ACCESS|windows.SYNCHRONIZE, false, uint32(child.Process.Pid))
	if err != nil {
		t.Fatalf("open child: %v", err)
	}
	if err := windows.AssignProcessToJobObject(job, h); err != nil {
		windows.CloseHandle(h)
		t.Fatalf("assign child: %v", err)
	}
	windows.CloseHandle(h)

	// Bounded capacity below the membership: one query must report
	// ERROR_MORE_DATA, and the bounded retry chain must still deliver the
	// complete list (never a truncated one as complete).
	truncated, errno, qerr := queryJobMemberPIDs(job, 1)
	if qerr == nil || errno != winErrMoreData {
		t.Fatalf("capacity=1 query = %v errno=%v, want ERROR_MORE_DATA", qerr, errno)
	}
	if len(truncated) != 0 {
		t.Fatalf("capacity=1 returned %v entries, want none", truncated)
	}

	pids, err := control.OwnedProcessPIDs()
	if err != nil {
		t.Fatalf("owned pids: %v", err)
	}
	seen := map[int]bool{}
	for _, p := range pids {
		seen[p] = true
	}
	if !seen[cmd.Process.Pid] {
		t.Fatalf("root pid %d missing from membership %v", cmd.Process.Pid, pids)
	}
	if !seen[child.Process.Pid] {
		t.Fatalf("child pid %d missing from membership %v", child.Process.Pid, pids)
	}
	if seen[os.Getpid()] {
		t.Fatalf("control process listed in its own job membership: %v", pids)
	}
}

// TestOwnedProcessPIDsSdkLayout pins the winnt.h JOBOBJECT_BASIC_PROCESS_ID_LIST
// layout against the live API: two DWORD counters at offsets 0/4 (assigned vs
// in-list) and the ULONG_PTR list INLINE at the FIXED offset 8. The truncated
// query (capacity one below the membership) is the assigned != returned
// scenario: ERROR_MORE_DATA with assigned = membership and in-list = capacity.
// The production parser must read the in-list counter at offset 4.
func TestOwnedProcessPIDsSdkLayout(t *testing.T) {
	rootExe, otherExe := buildFakeRuntimeOnce(t)

	cmd := exec.Command(rootExe, "infinite")
	control, err := Prepare(cmd)
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	if err := control.AfterStart(cmd.Process.Pid); err != nil {
		t.Fatalf("after start: %v", err)
	}
	defer func() {
		_ = control.ForceKill()
		_ = control.Close()
	}()

	child := exec.Command(otherExe, "infinite")
	if err := child.Start(); err != nil {
		t.Fatalf("start child: %v", err)
	}
	defer func() { _ = child.Process.Kill(); _, _ = child.Process.Wait() }()
	w := control.(*windowsControl)
	w.mu.Lock()
	job := w.job
	w.mu.Unlock()
	h, err := windows.OpenProcess(windows.PROCESS_ALL_ACCESS|windows.SYNCHRONIZE, false, uint32(child.Process.Pid))
	if err != nil {
		t.Fatalf("open child: %v", err)
	}
	if err := windows.AssignProcessToJobObject(job, h); err != nil {
		windows.CloseHandle(h)
		t.Fatalf("assign child: %v", err)
	}
	windows.CloseHandle(h)

	// Successful raw answer over a generous buffer.
	big := make([]byte, 8+16*8)
	var retLen uint32
	r, _, e := procQueryInformationJobObject.Call(
		uintptr(job), uintptr(jobObjectBasicProcessIdList),
		uintptr(unsafe.Pointer(&big[0])), uintptr(len(big)),
		uintptr(unsafe.Pointer(&retLen)))
	if r == 0 {
		t.Fatalf("full query failed: %v", e)
	}
	assigned, inList := binary.LittleEndian.Uint32(big[0:4]), binary.LittleEndian.Uint32(big[4:8])
	if assigned != inList || inList < 2 {
		t.Fatalf("success answer assigned=%d in-list=%d, want equal and >=2", assigned, inList)
	}
	if want := uint32(8 + int(inList)*8); retLen != want {
		t.Fatalf("retLen=%d, want 8+n*ptrSize=%d", retLen, want)
	}
	members := map[int]bool{}
	for i := 0; i < int(inList); i++ {
		off := 8 + i*8
		members[int(uint32(binary.LittleEndian.Uint64(big[off:off+8])))] = true
	}
	if !members[cmd.Process.Pid] || !members[child.Process.Pid] {
		t.Fatalf("root/child missing from membership %v", members)
	}
	if members[os.Getpid()] {
		t.Fatalf("test process listed in its own job membership %v", members)
	}

	// Truncated answer: capacity one below the membership.
	small := make([]byte, 8+(int(inList)-1)*8)
	retLen = 0
	r, _, e = procQueryInformationJobObject.Call(
		uintptr(job), uintptr(jobObjectBasicProcessIdList),
		uintptr(unsafe.Pointer(&small[0])), uintptr(len(small)),
		uintptr(unsafe.Pointer(&retLen)))
	if r != 0 {
		t.Fatalf("truncated query succeeded unexpectedly (errno=%v)", e)
	}
	errno, ok := e.(syscall.Errno)
	if !ok || errno != winErrMoreData {
		t.Fatalf("truncated query errno=%v, want ERROR_MORE_DATA", e)
	}
	if got := binary.LittleEndian.Uint32(small[0:4]); got != inList {
		t.Fatalf("truncated offset0 (assigned)=%d, want %d", got, inList)
	}
	if got := binary.LittleEndian.Uint32(small[4:8]); got != inList-1 {
		t.Fatalf("truncated offset4 (in-list)=%d, want %d (capacity bound)", got, inList-1)
	}
	if want := uint32(8 + int(inList)*8); retLen != want {
		t.Fatalf("truncated retLen=%d, want 8+assigned*ptrSize=%d", retLen, want)
	}
	first := int(uint32(binary.LittleEndian.Uint64(small[8:16])))
	if !members[first] {
		t.Fatalf("first entry %d is not a member %v", first, members)
	}

	// The production parser reads the in-list counter at offset 4 and the
	// entries at the fixed offset 8 with pointer width.
	pids, _, qerr := queryJobMemberPIDs(job, 16)
	if qerr != nil {
		t.Fatalf("queryJobMemberPIDs: %v", qerr)
	}
	if len(pids) != int(inList) {
		t.Fatalf("parser returned %d entries, want %d", len(pids), inList)
	}
	for _, p := range pids {
		if !members[int(p)] {
			t.Fatalf("parser returned non-member pid %d", p)
		}
	}
}

// TestOwnedProcessPIDsClosedJobIsAnError proves a closed job is never read
// as an empty membership: the error is the bounded fact.
func TestOwnedProcessPIDsClosedJobIsAnError(t *testing.T) {
	rootExe, _ := buildFakeRuntimeOnce(t)
	cmd := exec.Command(rootExe, "infinite")
	control, err := Prepare(cmd)
	if err != nil {
		t.Fatalf("prepare: %v", err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	if err := control.AfterStart(cmd.Process.Pid); err != nil {
		t.Fatalf("after start: %v", err)
	}
	if err := control.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	if _, err := control.OwnedProcessPIDs(); err == nil {
		t.Fatal("owned pids on a closed job must error, not return an empty list")
	}
	_ = control.ForceKill()
	_, _ = cmd.Process.Wait()
}
