package process

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/dsdred/goal/internal/platform"
)

// countingControl is a minimal ProcessControl fake that counts Close invocations.
// It lets the MMRR-007 regression test assert the failed-Start release DIRECTLY
// (an explicit call count through the injected control), which is independent of
// Go's GC finalizer (a leaked real Job handle is silently reclaimed, so a handle
// census cannot discriminate the fix) and independent of any handle counting.
type countingControl struct {
	closes int
}

func (c *countingControl) AfterStart(pid int) error         { return nil }
func (c *countingControl) GracefulStop() error              { return nil }
func (c *countingControl) ForceKill() error                 { return nil }
func (c *countingControl) WasSignaled() bool                { return false }
func (c *countingControl) Close() error                     { c.closes++; return nil }
func (c *countingControl) DrainGroup() error                { return nil }
func (c *countingControl) OwnedProcessPIDs() ([]int, error) { return nil, nil }

// TestStart_FailedReleasesControl_MMRR007 asserts that when cmd.Start() fails,
// Manager.Start releases the platform control exactly once — the MMRR-007 F-C1
// fix (`_ = control.Close()` on the failed-Start path). The release is observed
// as an explicit Close call count on an injected control, so the assertion is
// deterministic: RED without the fix (closes == 0), GREEN with it (closes == 1),
// on IDENTICAL test bytes.
func TestStart_FailedReleasesControl_MMRR007(t *testing.T) {
	// An existing file that cannot be launched: os.Stat passes (it exists) but
	// cmd.Start() fails. Cross-platform: mode 0644 carries no execute bit on
	// Linux (execve -> EACCES); a non-PE file fails CreateProcess on Windows.
	dir := t.TempDir()
	exe := filepath.Join(dir, "not-an-executable.bin")
	if err := os.WriteFile(exe, []byte("this is not a launchable executable\n"), 0o644); err != nil {
		t.Fatalf("write fixture: %v", err)
	}

	ctrl := &countingControl{}
	mgr := NewManager()
	mgr.prepareOverride = func(cmd *exec.Cmd) (platform.ProcessControl, error) {
		return ctrl, nil
	}

	err := mgr.Start(context.Background(), CommandSpec{Executable: exe})
	if err == nil {
		t.Fatal("expected Start to fail for a non-launchable executable, got nil")
	}
	if ctrl.closes != 1 {
		t.Fatalf("MMRR-007 defect: control.Close called %d times on the failed-Start path; want exactly 1 (the acquired platform resource was not released)", ctrl.closes)
	}
	if st := mgr.Status(); st.State != StateFailed {
		t.Fatalf("expected StateFailed after a failed Start, got %q", st.State)
	}
}
