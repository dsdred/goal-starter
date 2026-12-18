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

// unixGroupSessionID has no confirmed mechanism on this platform (macOS): the
// group-cleanup drain can never confirm the group identity, so DrainGroup
// answers ErrOwnershipUnsupported and never signals.
func unixGroupSessionID(pid int) int { return 0 }

// drainGroupSessionScan is unreachable on this platform: DrainGroup returns
// ErrOwnershipUnsupported (sid <= 0) before any scan. The stub keeps the
// non-Linux Unix build compiling without simulating an answer.
func drainGroupSessionScan(pgid int) (map[int]int, error) {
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
