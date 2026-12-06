package platform

import (
	"context"
)

// Process identity verification for GPU association (R-3.1, ADR 025 D-9).
//
// A compute-apps row carries only a PID; a bare PID is never sufficient to map
// a GPU to a GoAl instance (PID reuse, restart and exit all invalidate it).
// The association is verified with the SAME kill-tier composition the recovery
// and per-process RSS paths use (ADR 008 D-1 / A-026-1 A-3): the live process
// at the PID must present an executable path equal to the tracked launch record
// AND a start time within the bounded ±5 s window, both anchors present. An
// unverifiable PID is simply not associated — never attributed on PID or
// executable-name alone.

// IdentityVerifier verifies that the live process at a tracked instance's PID
// still matches that instance's launch identity. It is read-only: it never
// controls a process.
type IdentityVerifier interface {
	// VerifyTracked reports whether the live process at t.PID still matches the
	// launch identity (t.Executable + t.StartedAt). The second result is a
	// bounded reason when not verified ("" when verified).
	VerifyTracked(ctx context.Context, t TrackedProcess) (verified bool, reason string)
}

// recoveryIdentityVerifier adapts the existing RecoveryProber (the identity
// boundary the recovery layer uses) to the association verifier seam.
type recoveryIdentityVerifier struct {
	prober RecoveryProber
}

// NewRecoveryIdentityVerifier returns the production association verifier over
// the platform recovery prober.
func NewRecoveryIdentityVerifier() IdentityVerifier {
	return recoveryIdentityVerifier{prober: NewRecoveryProber()}
}

// VerifyTracked applies the kill-tier composition to the live process identity.
// Either missing anchor (no executable recorded, no start time obtainable)
// refuses verification — an impossible check is an unconfirmed identity, not a
// match (A-3).
func (v recoveryIdentityVerifier) VerifyTracked(_ context.Context, t TrackedProcess) (bool, string) {
	if t.PID <= 0 || t.Executable == "" || !t.HasStartedAt {
		return false, ProcessMemReasonIdentityUnconfirmed
	}
	id, err := v.prober.GetProcessIdentity(t.PID)
	if err != nil {
		// The prober surfaces a missing/unopenable process as a generic error;
		// a process that cannot be opened is not verified (process_exited is the
		// closest bounded fact; identity_unconfirmed is equally conservative).
		return false, ProcessMemReasonProcessExited
	}
	if reason := identityMismatchReason(t, id.ExecutablePath, id.StartTime, id.HasStartTime); reason != "" {
		return false, reason
	}
	return true, ""
}
