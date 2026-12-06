package platform

import (
	"context"
	"errors"
	"testing"
	"time"
)

// assocFakeProber drives the recoveryIdentityVerifier's identity check
// deterministically (R-3.1): it returns a canned ProcessIdentity / error.
type assocFakeProber struct {
	id  ProcessIdentity
	err error
}

func (f assocFakeProber) IsProcessAlive(int) (bool, error) { return f.err == nil, f.err }
func (f assocFakeProber) GetProcessIdentity(int) (ProcessIdentity, error) {
	return f.id, f.err
}

func TestRecoveryIdentityVerifier(t *testing.T) {
	now := time.Unix(1_700_000_000, 0)
	tracked := TrackedProcess{
		InstanceID: "i1", PID: 123, Executable: "/bin/llama-server",
		StartedAt: now, HasStartedAt: true,
	}

	tests := []struct {
		name       string
		rec        TrackedProcess
		prober     assocFakeProber
		wantOK     bool
		wantReason string
	}{
		{"verified", tracked, assocFakeProber{id: ProcessIdentity{ExecutablePath: "/bin/llama-server", StartTime: now, HasStartTime: true}}, true, ""},
		{"start drift within window", tracked, assocFakeProber{id: ProcessIdentity{ExecutablePath: "/bin/llama-server", StartTime: now.Add(4 * time.Second), HasStartTime: true}}, true, ""},
		{"missing recorded executable", TrackedProcess{PID: 123, StartedAt: now, HasStartedAt: true}, assocFakeProber{id: ProcessIdentity{ExecutablePath: "/bin/x", StartTime: now, HasStartTime: true}}, false, ProcessMemReasonIdentityUnconfirmed},
		{"zero pid", TrackedProcess{InstanceID: "i1", Executable: "/bin/llama-server", StartedAt: now, HasStartedAt: true}, assocFakeProber{}, false, ProcessMemReasonIdentityUnconfirmed},
		{"process gone (prober error)", tracked, assocFakeProber{err: errors.New("no such process")}, false, ProcessMemReasonProcessExited},
		{"path mismatch (PID reuse)", tracked, assocFakeProber{id: ProcessIdentity{ExecutablePath: "/bin/other", StartTime: now, HasStartTime: true}}, false, ProcessMemReasonIdentityMismatch},
		{"start drift beyond window", tracked, assocFakeProber{id: ProcessIdentity{ExecutablePath: "/bin/llama-server", StartTime: now.Add(40 * time.Second), HasStartTime: true}}, false, ProcessMemReasonIdentityMismatch},
		{"observed start missing", tracked, assocFakeProber{id: ProcessIdentity{ExecutablePath: "/bin/llama-server", HasStartTime: false}}, false, ProcessMemReasonIdentityUnconfirmed},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			v := recoveryIdentityVerifier{prober: tc.prober}
			ok, reason := v.VerifyTracked(context.Background(), tc.rec)
			if ok != tc.wantOK || reason != tc.wantReason {
				t.Fatalf("VerifyTracked = (%v,%q), want (%v,%q)", ok, reason, tc.wantOK, tc.wantReason)
			}
		})
	}
}
