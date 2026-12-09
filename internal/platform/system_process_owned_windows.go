//go:build windows

package platform

import "fmt"

// OwnedSetsForSample answers the ownership of every root PID by querying the
// EXISTING Job Object of each control: per-job queries are cheap and perform
// no global process walk. A control that cannot answer (closed, assignment
// race before AfterStart) yields an error for that root only; the caller
// keeps the other sets and reports the failure as a bounded fact.
func OwnedSetsForSample(roots []int, controlFor func(int) ProcessControl) (map[int][]int, error) {
	out := make(map[int][]int, len(roots))
	for _, root := range roots {
		if root <= 0 {
			continue
		}
		control := controlFor(root)
		if control == nil {
			return nil, fmt.Errorf("owned sets: no control for root pid %d", root)
		}
		pids, err := control.OwnedProcessPIDs()
		if err != nil {
			return nil, err
		}
		out[root] = pids
	}
	return out, nil
}

// ProcessOwnershipSupported reports whether this build offers a confirmed
// process-ownership mechanism (the existing Job Object membership query).
func ProcessOwnershipSupported() bool { return true }

// OwnedAttributionRequiresRootIdentity reports whether the platform's
// ownership mechanism attributes by group identifier alone. The Windows job
// object answers from the instance's OWN existing job handle — a root that
// exited cannot lend an arbitrary group to a stale record — so the Linux
// root-identity gate does not apply here.
func OwnedAttributionRequiresRootIdentity() bool { return false }
