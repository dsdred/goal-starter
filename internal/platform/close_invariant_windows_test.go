//go:build windows

package platform

import (
	"testing"

	"golang.org/x/sys/windows"
)

// countingClose swaps the single close choke point for a counter and returns
// the original plus the number of times a Job handle was actually closed.
// This proves the MMRR-006 single-close invariant by OBSERVING close
// invocations, not by inferring it from a handle census (Owner constraint).
func countingClose(t *testing.T) func() int {
	t.Helper()
	original := closeJobHandleFn
	var n int
	closeJobHandleFn = func(h windows.Handle) error {
		n++
		return original(h)
	}
	t.Cleanup(func() { closeJobHandleFn = original })
	return func() int { return n }
}

func newJobControlForTest(t *testing.T) *windowsControl {
	t.Helper()
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		t.Fatalf("CreateJobObject: %v", err)
	}
	return &windowsControl{job: job}
}

// TestSingleClose_ForceKillThenCloseThenClose: the canonical double-close path
// (ForceKill closes the job, then wait() calls Close). Exactly ONE close must
// happen across the whole sequence.
func TestSingleClose_ForceKillThenCloseThenClose(t *testing.T) {
	count := countingClose(t)
	w := newJobControlForTest(t)

	_ = w.ForceKill()
	_ = w.Close()
	_ = w.Close()

	if got := count(); got != 1 {
		t.Fatalf("Job handle closed %d times across ForceKill->Close->Close; want exactly 1 (MMRR-006 double-close)", got)
	}
}

// TestSingleClose_CloseThenForceKill: the reverse ordering also closes once.
func TestSingleClose_CloseThenForceKill(t *testing.T) {
	count := countingClose(t)
	w := newJobControlForTest(t)

	_ = w.Close()
	_ = w.ForceKill()
	_ = w.ForceKill()

	if got := count(); got != 1 {
		t.Fatalf("Job handle closed %d times across Close->ForceKill->ForceKill; want exactly 1", got)
	}
}

// TestSingleClose_DrainGroupParticipates: DrainGroup uses the same choke point,
// so ForceKill->DrainGroup->Close and DrainGroup->Close each close exactly once.
func TestSingleClose_DrainGroupParticipates(t *testing.T) {
	for _, seq := range []struct {
		name string
		call func(w *windowsControl)
	}{
		{"ForceKill->DrainGroup->Close", func(w *windowsControl) {
			_ = w.ForceKill()
			_ = w.DrainGroup()
			_ = w.Close()
		}},
		{"DrainGroup->Close", func(w *windowsControl) {
			_ = w.DrainGroup()
			_ = w.Close()
		}},
		{"Close->DrainGroup->ForceKill", func(w *windowsControl) {
			_ = w.Close()
			_ = w.DrainGroup()
			_ = w.ForceKill()
		}},
	} {
		t.Run(seq.name, func(t *testing.T) {
			count := countingClose(t)
			w := newJobControlForTest(t)
			seq.call(w)
			if got := count(); got != 1 {
				t.Fatalf("Job handle closed %d times; want exactly 1", got)
			}
		})
	}
}

// TestSingleClose_RealJobHandleActuallyClosed: the consume-then-close ordering
// leaves w.job == 0, so a post-close QueryInformationJobObject on the stored
// handle is impossible by construction; this leg asserts the field is consumed.
func TestSingleClose_JobFieldConsumed(t *testing.T) {
	_ = countingClose(t)
	w := newJobControlForTest(t)
	if w.job == 0 {
		t.Fatal("test setup: job handle should be non-zero before close")
	}
	_ = w.ForceKill()
	w.mu.Lock()
	consumed := w.job == 0
	w.mu.Unlock()
	if !consumed {
		t.Fatal("w.job was not consumed to 0 after ForceKill; a later Close could double-close the recycled value")
	}
}
