//go:build !linux && !windows

package platform

// ownedGroupPIDs and OwnedSetsForSample have no confirmed attribution
// mechanism on this platform (macOS): process groups exist but no ownership
// contract was ratified, so the answer is unavailable, never a simulation.
func ownedGroupPIDs(pgid int) ([]int, error) {
	return nil, ErrOwnershipUnsupported
}

func processGroupMembersMap(pgids []int) (map[int][]int, error) {
	return nil, ErrOwnershipUnsupported
}

func OwnedSetsForSample(roots []int, controlFor func(int) ProcessControl) (map[int][]int, error) {
	return nil, ErrOwnershipUnsupported
}

// ProcessOwnershipSupported reports whether this build offers a confirmed
// process-ownership mechanism. On macOS there is none: the Resources UI
// renders the owned tree as unavailable, never as a simulation.
func ProcessOwnershipSupported() bool { return false }

// OwnedAttributionRequiresRootIdentity has no meaning without an ownership
// mechanism: the platform answers ErrOwnershipUnsupported before any
// attribution happens.
func OwnedAttributionRequiresRootIdentity() bool { return false }
