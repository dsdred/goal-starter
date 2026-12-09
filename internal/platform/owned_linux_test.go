//go:build linux

package platform

import (
	"fmt"
	"os"
	"os/exec"
	"syscall"
	"testing"
)

// TestProcStatOwnedRecordParse pins the /proc stat reads — field 5 (pgrp),
// field 6 (session) and field 22 (starttime) — against synthetic bytes,
// including a comm that contains spaces and parentheses (the last ')' is the
// only safe split point). SYNTHETIC fixture: it pins the parse contract, it
// is not physical Linux acceptance.
func TestProcStatOwnedRecordParse(t *testing.T) {
	// After the comm: state(0) ppid(1) pgrp(2) session(3) ... starttime(19).
	// Token idx = field - 3, so starttime (field 22) sits at idx 19 with
	// EXACTLY 15 padding zeros (idx 4..18); one zero too many shifts the value
	// to field 23 and reds this assertion (CI run 48317211387, attempt 1).
	raw := []byte("1234 (my comm with ) parens) S 1234 5678 9012 0 0 0 0 0 0 0 0 0 0 0 0 0 0 0 424242 999")
	rec, err := procStatOwnedRecord(raw)
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if rec.pgrp != 5678 {
		t.Fatalf("pgrp = %d, want 5678 (field 5 after the last ')')", rec.pgrp)
	}
	if rec.sid != 9012 {
		t.Fatalf("sid = %d, want 9012 (field 6)", rec.sid)
	}
	if rec.start != 424242 {
		t.Fatalf("start = %d, want 424242 (field 22)", rec.start)
	}
	if _, err := procStatOwnedRecord([]byte("no parens here")); err == nil {
		t.Fatal("stat without a comm terminator must error")
	}
	if _, err := procStatOwnedRecord([]byte("1234 (comm) S 1234 5678")); err == nil {
		t.Fatal("stat with a short field list must error")
	}
}

// TestOwnedGroupSetsPureMatcher pins the group-attribution matcher on a
// synthetic pass projection: a group is attributed only when the root is
// observed and leads it; members must match BOTH the group identifier and
// the root's own session. SYNTHETIC fixture: it pins the contract, it is not
// physical Linux acceptance.
func TestOwnedGroupSetsPureMatcher(t *testing.T) {
	records := map[int]ownedProcRecord{
		100: {pgrp: 100, sid: 500}, // root: observed group leader
		101: {pgrp: 100, sid: 500}, // descendant in group+session
		102: {pgrp: 100, sid: 500}, // descendant in group+session
		103: {pgrp: 100, sid: 501}, // same group id, DIFFERENT session: excluded
		104: {pgrp: 104, sid: 501}, // left via setsid: own group+session
		200: {pgrp: 300, sid: 600}, // pid observed but leads another group
		300: {pgrp: 300, sid: 600},
	}
	sets := ownedGroupSets(records, []int{100, 200, 404, -1})

	if got := fmt.Sprint(sets[100]); got != "[100 101 102]" {
		t.Fatalf("root 100 members = %s, want [100 101 102] (session-mismatch and setsid members excluded)", got)
	}
	// The root leads no group of its own (pid observed, pgrp elsewhere):
	// the group identifier is unconfirmed and nothing is attributed.
	if got, ok := sets[200]; ok {
		t.Fatalf("root 200 attributed %v, want no attribution", got)
	}
	// The root is not observed in the pass (exited): no arbitrary group may
	// be attributed to the stale record.
	if got, ok := sets[404]; ok {
		t.Fatalf("vanished root 404 attributed %v, want no attribution", got)
	}
	// Determinism: two evaluations of the same projection are identical —
	// compare the member slice itself (composition and order), never the whole
	// map's string form.
	if got := fmt.Sprint(ownedGroupSets(records, []int{100})[100]); got != "[100 101 102]" {
		t.Fatalf("determinism re-evaluation = %s", got)
	}
	if got := ownedGroupSets(records, nil); len(got) != 0 {
		t.Fatalf("empty roots = %v, want empty", got)
	}
}

// TestOwnedGroupPIDsRealGroup spawns a real process group (Setpgid) whose
// leader runs the maintained fake runtime in child mode, so the group holds
// a leader plus one descendant, and proves the bounded single-pass answer
// includes both and nothing else.
func TestOwnedGroupPIDsRealGroup(t *testing.T) {
	dir := t.TempDir()
	rootExe := dir + "/fake-runtime"
	if out, err := exec.Command("go", "build", "-o", rootExe, "../../testdata/fake-runtime").CombinedOutput(); err != nil {
		t.Fatalf("build fake-runtime: %v\n%s", err, out)
	}
	otherExe := dir + "/fake-runtime-other"
	data, err := os.ReadFile(rootExe)
	if err != nil {
		t.Fatalf("read: %v", err)
	}
	if err := os.WriteFile(otherExe, data, 0o755); err != nil {
		t.Fatalf("copy: %v", err)
	}

	cmd := exec.Command(rootExe, "child", otherExe, "infinite")
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	if err := cmd.Start(); err != nil {
		t.Fatalf("start: %v", err)
	}
	defer func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_, _ = cmd.Process.Wait()
	}()

	// The descendant is spawned by the leader in the same group; a bounded
	// poll covers the race between the group leader's start and its child.
	var pids []int
	for i := 0; i < 50; i++ {
		pids, err = ownedGroupPIDs(cmd.Process.Pid)
		if err != nil {
			t.Fatalf("owned group pids: %v", err)
		}
		if len(pids) >= 2 {
			break
		}
	}
	if len(pids) != 2 {
		t.Fatalf("group membership = %v, want leader + one descendant", pids)
	}
	seen := map[int]bool{}
	for _, p := range pids {
		seen[p] = true
	}
	if !seen[cmd.Process.Pid] {
		t.Fatalf("group leader missing: %v", pids)
	}
}

// TestOwnedSetsForSampleSinglePass answers two roots from one pass.
func TestOwnedSetsForSampleSinglePass(t *testing.T) {
	dir := t.TempDir()
	rootExe := dir + "/fake-runtime"
	if out, err := exec.Command("go", "build", "-o", rootExe, "../../testdata/fake-runtime").CombinedOutput(); err != nil {
		t.Fatalf("build fake-runtime: %v\n%s", err, out)
	}
	spawn := func() *exec.Cmd {
		cmd := exec.Command(rootExe, "infinite")
		cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
		if err := cmd.Start(); err != nil {
			t.Fatalf("start: %v", err)
		}
		t.Cleanup(func() {
			_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
			_, _ = cmd.Process.Wait()
		})
		return cmd
	}
	cmd := spawn()
	cmd2 := spawn()

	sets, err := OwnedSetsForSample([]int{cmd.Process.Pid, cmd2.Process.Pid}, nil)
	if err != nil {
		t.Fatalf("owned sets: %v", err)
	}
	if len(sets[cmd.Process.Pid]) != 1 || sets[cmd.Process.Pid][0] != cmd.Process.Pid {
		t.Fatalf("first set = %v", sets[cmd.Process.Pid])
	}
	if len(sets[cmd2.Process.Pid]) != 1 || sets[cmd2.Process.Pid][0] != cmd2.Process.Pid {
		t.Fatalf("second set = %v", sets[cmd2.Process.Pid])
	}
}
