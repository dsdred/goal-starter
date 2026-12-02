package application

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/process"
	"github.com/dsdred/goal/internal/storage"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
	fakeruntime "github.com/dsdred/goal/testdata/fake-runtime/testutil"
)

// newDispatchTestEnv wires a CommandService to a real repository, supervisor and the
// two existing lifecycle services (ADR 028 D-5/D-8) so Dispatch / ExecuteSavedCommand
// can be exercised DIRECTLY — without any HTTP transport (transport independence,
// ADR 028 C-7). A fake-runtime runtime and a model are created so the model/pipeline
// start delegations resolve against a real target.
func newDispatchTestEnv(t *testing.T) (storage.Repository, *CommandService, *process.Supervisor) {
	t.Helper()
	dir := t.TempDir()
	repo, err := storage.NewJSONRepository(filepath.Join(dir, "goal_repo.json"))
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	fakePath := fakeruntime.Path(t)
	if err := repo.CreateRuntime(&storage.RuntimeEntry{ID: "rt", Name: "rt", Executable: fakePath}); err != nil {
		t.Fatalf("CreateRuntime: %v", err)
	}
	if err := repo.CreateModel(&storage.ModelEntry{ID: "mD", Name: "D", RuntimeID: "rt"}); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}
	sup := process.NewSupervisor(repo)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		// TEST-FLAKE-DIAG-01/02: a nil return guarantees all asynchronous terminal
		// persistence has completed before the framework's TempDir RemoveAll runs;
		// a deadline or failure must be reported, never swallowed.
		if err := sup.ShutdownWithPersistence(ctx); err != nil {
			t.Errorf("shutdown with persistence: %v", err)
		}
	})
	insSvc := NewInstanceService(sup, repo)
	pipeSvc := NewPipelineService(sup, repo)
	svc := NewCommandService(repo, insSvc, pipeSvc)
	return repo, svc, sup
}

func dispatchAddPipeline(t *testing.T, repo storage.Repository, name, modelID string) string {
	t.Helper()
	p := &storage.PipelineEntry{Name: name, Models: []storage.PipelineModel{{ModelID: modelID}}}
	if err := repo.CreatePipeline(p); err != nil {
		t.Fatalf("CreatePipeline: %v", err)
	}
	return p.ID
}

// A. Shared dispatch: every saved command derives exactly one of the six closed
// tokens from its (target_type, action) and carries the stored target ID into the
// shared core (D-2/D-3/D-8). The target exists, so none of the six is a not_found
// outcome. Executed directly, with no HTTP transport, this is the transport-
// independence proof (C-7).
func TestDispatch_SixSavedCombos(t *testing.T) {
	repo, svc, _ := newDispatchTestEnv(t)
	ctx := context.Background()
	mID := "mD"
	pID := dispatchAddPipeline(t, repo, "P", mID)

	cases := []struct {
		targetType, action, targetID, token string
	}{
		{"model", "start", mID, "model.start"},
		{"model", "stop", mID, "model.stop"},
		{"model", "restart", mID, "model.restart"},
		{"pipeline", "start", pID, "pipeline.start"},
		{"pipeline", "stop", pID, "pipeline.stop"},
		{"pipeline", "restart", pID, "pipeline.restart"},
	}
	for _, tc := range cases {
		cmd := &storage.CommandEntry{Name: "c", TargetType: tc.targetType, Action: tc.action, TargetID: tc.targetID}
		if err := repo.CreateCommand(cmd); err != nil {
			t.Fatalf("CreateCommand: %v", err)
		}
		out, err := svc.ExecuteSavedCommand(ctx, cmd.ID)
		if err != nil {
			t.Fatalf("%s: ExecuteSavedCommand: %v", tc.token, err)
		}
		if out.Command != tc.token {
			t.Fatalf("%s: derived token = %q, want %q", tc.targetType, out.Command, tc.token)
		}
		if out.TargetID != tc.targetID {
			t.Fatalf("%s: target ID = %q, want %q", tc.token, out.TargetID, tc.targetID)
		}
		if out.APIErr != nil && out.APIErr.Code == apierrors.CodeNotFound {
			t.Fatalf("%s: target exists, must not be not_found: %+v", tc.token, out.APIErr)
		}
		_ = repo.DeleteCommand(cmd.ID)
	}
}

// A. Shared dispatch: a command outside the closed vocabulary is a bounded 400
// unknown_command (ADR 024 D-6), not a 404 — mirroring the original targetExists
// default, now reachable only through a direct command naming an unknown token.
func TestDispatch_UnknownCommand(t *testing.T) {
	_, svc, _ := newDispatchTestEnv(t)
	out := svc.Dispatch(context.Background(), DispatchRequest{Command: "model.kill", TargetID: "x"})
	if out.APIErr == nil || out.APIErr.Code != apierrors.CodeUnknownCommand {
		t.Fatalf("want unknown_command 400, got %+v", out.APIErr)
	}
}

// A. Shared dispatch: an unresolvable target is a bounded 404 not_found carrying the
// target-kind message (the ADR 024 D-6 command-surface distinction over the
// per-object routes).
func TestDispatch_MissingTarget(t *testing.T) {
	_, svc, _ := newDispatchTestEnv(t)
	ctx := context.Background()

	if out := svc.Dispatch(ctx, DispatchRequest{Command: "model.start", TargetID: "nope"}); out.APIErr == nil || out.APIErr.Code != apierrors.CodeNotFound || out.APIErr.Message != "model not found" {
		t.Fatalf("model: got %+v", out.APIErr)
	}
	if out := svc.Dispatch(ctx, DispatchRequest{Command: "pipeline.stop", TargetID: "nope"}); out.APIErr == nil || out.APIErr.Code != apierrors.CodeNotFound || out.APIErr.Message != "pipeline not found" {
		t.Fatalf("pipeline: got %+v", out.APIErr)
	}
	if out := svc.Dispatch(ctx, DispatchRequest{Command: "instance.stop", TargetID: "ent_missing"}); out.APIErr == nil || out.APIErr.Code != apierrors.CodeNotFound || out.APIErr.Message != "instance not found" {
		t.Fatalf("instance: got %+v", out.APIErr)
	}
}

// C. Saved command execution: a non-existent command ID is the accepted not_found
// outcome (a bounded 404 error).
func TestExecuteSavedCommand_MissingCommand(t *testing.T) {
	_, svc, _ := newDispatchTestEnv(t)
	_, err := svc.ExecuteSavedCommand(context.Background(), "ent_missing")
	var apiErr *apierrors.APIError
	if !errors.As(err, &apiErr) || apiErr.Code != apierrors.CodeNotFound {
		t.Fatalf("want not_found error, got %v", err)
	}
}

// C. Saved command execution: a command whose target no longer resolves is the
// accepted not_found outcome (404), byte-identical to a direct command naming a
// non-existent target (D-7) — and there is no lifecycle side effect.
func TestExecuteSavedCommand_MissingTarget(t *testing.T) {
	repo, svc, _ := newDispatchTestEnv(t)
	ctx := context.Background()
	mID := "mD"
	cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "stop", TargetID: mID}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	if err := repo.DeleteModel(mID); err != nil {
		t.Fatalf("DeleteModel: %v", err)
	}
	out, err := svc.ExecuteSavedCommand(ctx, cmd.ID)
	if err != nil {
		t.Fatalf("ExecuteSavedCommand: %v", err)
	}
	if out.APIErr == nil || out.APIErr.Code != apierrors.CodeNotFound {
		t.Fatalf("want not_found outcome, got %+v", out.APIErr)
	}
}

// C. Saved command execution: a missing target is NEVER re-bound by name (D-6/D-7).
// Two models share a display name; the command references one by ID. Deleting that
// target leaves the other (same name) in place, but the command must still be
// not_found — the ID is authoritative, the name is not a fallback.
func TestExecuteSavedCommand_NoNameRebinding(t *testing.T) {
	repo, svc, _ := newDispatchTestEnv(t)
	ctx := context.Background()
	if err := repo.CreateModel(&storage.ModelEntry{ID: "mA", Name: "Same", RuntimeID: "rt"}); err != nil {
		t.Fatalf("CreateModel mA: %v", err)
	}
	if err := repo.CreateModel(&storage.ModelEntry{ID: "mB", Name: "Same", RuntimeID: "rt"}); err != nil {
		t.Fatalf("CreateModel mB: %v", err)
	}
	cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "stop", TargetID: "mB"}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	// Delete the referenced target (mB); a same-named target (mA) remains.
	if err := repo.DeleteModel("mB"); err != nil {
		t.Fatalf("DeleteModel mB: %v", err)
	}
	out, err := svc.ExecuteSavedCommand(ctx, cmd.ID)
	if err != nil {
		t.Fatalf("ExecuteSavedCommand: %v", err)
	}
	if out.APIErr == nil || out.APIErr.Code != apierrors.CodeNotFound {
		t.Fatalf("must not rebind by name; want not_found, got %+v", out.APIErr)
	}
}

// C. Saved command execution: a command whose stored (target_type, action) falls
// outside the closed set is a bounded 400 unknown_command, never executed (D-2). A
// valid saved command can only be created with one of the six combos (D-6), so this
// defends against a malformed definition written directly to the repository.
func TestExecuteSavedCommand_UnknownToken(t *testing.T) {
	repo, svc, _ := newDispatchTestEnv(t)
	mID := "mD"
	cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "kill", TargetID: mID}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand (direct): %v", err)
	}
	out, err := svc.ExecuteSavedCommand(context.Background(), cmd.ID)
	if err != nil {
		t.Fatalf("ExecuteSavedCommand: %v", err)
	}
	if out.APIErr == nil || out.APIErr.Code != apierrors.CodeUnknownCommand {
		t.Fatalf("want unknown_command, got %+v", out.APIErr)
	}
}

// D. Snapshot: GetCommand returns a DETACHED value copy — mutating the returned
// pointer never touches the stored definition (D-8c: the execution snapshot is
// decoupled from the persisted record).
func TestDispatch_DetachedSnapshot(t *testing.T) {
	repo, _, _ := newDispatchTestEnv(t)
	cmd := &storage.CommandEntry{Name: "original", TargetType: "model", Action: "start", TargetID: "mD"}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	cp, err := repo.GetCommand(cmd.ID)
	if err != nil {
		t.Fatalf("GetCommand: %v", err)
	}
	cp.Name = "mutated"
	cp.TargetID = "elsewhere"
	stored, err := repo.GetCommand(cmd.ID)
	if err != nil {
		t.Fatalf("GetCommand (re-read): %v", err)
	}
	if stored.Name != "original" || stored.TargetID != "mD" {
		t.Fatalf("stored command was mutated through the detached copy: %+v", stored)
	}
}

// D. Snapshot + concurrency: a concurrent DELETE after the snapshot does not cancel
// or corrupt the resolved attempt — the in-flight execution ran on the detached
// (token, targetID) snapshot and still resolves (here to the missing-target
// not_found, because the target was removed), and a SUBSEQUENT execution sees the
// command as not_found. No new execution lock is introduced (D-8d).
func TestDispatch_ConcurrentDeleteDoesNotCancel(t *testing.T) {
	repo, svc, _ := newDispatchTestEnv(t)
	ctx := context.Background()
	mID := "mD"
	cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "stop", TargetID: mID}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	// Make the target missing so the delegation is fast (no real launch) and the
	// resolved snapshot yields a clean not_found outcome.
	if err := repo.DeleteModel(mID); err != nil {
		t.Fatalf("DeleteModel: %v", err)
	}

	var wg sync.WaitGroup
	wg.Add(2)
	outCh := make(chan DispatchOutcome, 1)
	errCh := make(chan error, 1)
	go func() {
		defer wg.Done()
		out, err := svc.ExecuteSavedCommand(ctx, cmd.ID)
		if err != nil {
			errCh <- err
			return
		}
		outCh <- out
	}()
	go func() {
		defer wg.Done()
		_ = repo.DeleteCommand(cmd.ID)
	}()
	wg.Wait()

	select {
	case err := <-errCh:
		// If the delete won the race, executing the now-absent command is a
		// bounded not_found error — still clean, never a panic or corruption.
		var apiErr *apierrors.APIError
		if !errors.As(err, &apiErr) || apiErr.Code != apierrors.CodeNotFound {
			t.Fatalf("concurrent path returned an unexpected error: %v", err)
		}
		return
	case out := <-outCh:
		// The snapshot was taken before the delete: the resolved attempt returned
		// the missing-target not_found outcome, unaffected by the concurrent delete.
		if out.APIErr == nil || out.APIErr.Code != apierrors.CodeNotFound {
			t.Fatalf("in-flight execution was corrupted by the concurrent delete: %+v", out.APIErr)
		}
	}

	// A subsequent execution sees the command as not_found.
	if _, err := svc.ExecuteSavedCommand(ctx, cmd.ID); err == nil {
		t.Fatalf("subsequent execution must be not_found after the delete")
	}
}

// F. Audit: saved-command execution emits NO command.* event — in particular no
// command.execute (D-11). The transport-independent core performs no execution
// audit; the request-bound lifecycle audit lives in the HTTP adapter and is
// preserved there (pinned by the existing ADR 024 handler tests).
func TestExecuteSavedCommand_NoExecuteAudit(t *testing.T) {
	// The transport-independent core carries no execution audit (D-11): ExecuteSaved
	// Command never emits a command.* event. A missing-target delegation is enough to
	// prove the path (it reaches the core's dispatch and returns 404 without any
	// lifecycle service call, so the CRUD-only form is sufficient).
	repo, _, _ := newDispatchTestEnv(t)
	a := &captureAudit{}
	svc := NewCommandService(repo, nil, nil).WithAudit(a)
	cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "stop", TargetID: "ent_gone"}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}
	if _, err := svc.ExecuteSavedCommand(context.Background(), cmd.ID); err != nil {
		t.Fatalf("ExecuteSavedCommand: %v", err)
	}
	if a.hasName("command.execute") {
		t.Fatalf("command.execute must never be emitted")
	}
	if a.hasName("command.create") || a.hasName("command.update") || a.hasName("command.delete") {
		t.Fatalf("execution must not emit definition CRUD audit")
	}
}

// E. Lifecycle: the dispatch core delegates to the EXISTING services and returns the
// delegated outcome verbatim — "accepted" (an admitted start) is reported as-is, with
// no completion check, health poll, or added state (D-10). A start against an already
// in-flight model is the existing 409 launch_in_flight (admission preserved, no
// duplicate execution).
func TestDispatch_AcceptedIsNotCompleted(t *testing.T) {
	repo, svc, _ := newDispatchTestEnv(t)
	ctx := context.Background()
	// TEST-FLAKE-DIAG-01 signature (9): a dedicated durable-in-flight model. The
	// shared mD fixture launches a no-args fake-runtime that exits (code 1) in
	// ~20ms, so its in-flight window was not held when the second start was
	// dispatched — the flake. "infinite" keeps the launched process alive, so the
	// IsInFlight precondition the second admission check reads is deterministic.
	// The shared mD fixture is intentionally left unchanged.
	mID := "mLive"
	if err := repo.CreateModel(&storage.ModelEntry{ID: mID, Name: mID, RuntimeID: "rt",
		Args: []string{"infinite"}}); err != nil {
		t.Fatalf("CreateModel mLive: %v", err)
	}
	inst, err := svc.instanceSvc.StartModel(ctx, mID)
	if err != nil {
		t.Fatalf("seed StartModel: %v", err)
	}
	t.Cleanup(func() {
		sctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		// Stop the dedicated instance before the environment's ShutdownWithPersistence
		// backstop; a running infinite process must be stopped and fully reaped, so a
		// non-nil stop is reported, never swallowed (graceful-stop escalation is bounded
		// by the manager's force-kill, within this context).
		if err := svc.instanceSvc.StopInstance(sctx, inst.ID); err != nil {
			t.Errorf("stop the dedicated in-flight instance: %v", err)
		}
	})
	// Establish and verify the required in-flight precondition before the second
	// start: the launched instance has reached a live (running) state, so the second
	// admission check reads a deterministic in-flight instance rather than racing the
	// first launch's exit.
	if err := awaitInstanceState(t, svc.instanceSvc, mID, domain.InstanceStateRunning, 20*time.Second); err != nil {
		t.Fatalf("wait for in-flight: %v", err)
	}

	out := svc.Dispatch(ctx, DispatchRequest{Command: "model.start", TargetID: mID})
	if out.APIErr == nil || out.APIErr.Code != apierrors.CodeConflict || out.APIErr.Message != "launch_in_flight" {
		t.Fatalf("want the existing 409 launch_in_flight, got %+v", out.APIErr)
	}
	// The refused duplicate start must not have created a second instance of the model.
	instances, err := svc.instanceSvc.ListInstances(ctx)
	if err != nil {
		t.Fatalf("ListInstances after the refused start: %v", err)
	}
	var mLiveCount int
	for _, i := range instances {
		if i.ModelID == mID {
			mLiveCount++
		}
	}
	if mLiveCount != 1 {
		t.Fatalf("the refused duplicate start left %d instances of %s, want exactly 1", mLiveCount, mID)
	}
}

// C. Saved-command vocabulary (ADR 028 D-2/D-6): ExecuteSavedCommand may only
// execute the six closed model/pipeline tokens. A malformed persisted definition
// that names target_type "instance" is rejected as a bounded 400 unknown_command
// and is NEVER dispatched to the per-component instance.* path — even though the
// shared direct dispatcher (Dispatch) legitimately serves instance.* for direct
// commands. This guards against a definition written to the repository out of band.
func TestExecuteSavedCommand_InstanceOfPersistedDefinitionRejected(t *testing.T) {
	repo, svc, _ := newDispatchTestEnv(t)
	// Write a malformed saved command directly to the repository (bypassing the
	// D-6 service validation that would reject target_type "instance").
	cmd := &storage.CommandEntry{Name: "c", TargetType: "instance", Action: "stop", TargetID: "mD"}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand (direct): %v", err)
	}
	out, err := svc.ExecuteSavedCommand(context.Background(), cmd.ID)
	if err != nil {
		t.Fatalf("ExecuteSavedCommand: %v", err)
	}
	if out.APIErr == nil || out.APIErr.Code != apierrors.CodeUnknownCommand {
		t.Fatalf("an instance-typed saved command must be rejected unknown_command, got %+v", out.APIErr)
	}
	if out.Instance != nil || out.Status != "" || out.LifecycleErr != nil {
		t.Fatalf("the instance path must not have been executed: %+v", out)
	}
}

// A. Concurrent edit (ADR 028 D-8c): editing a saved command AFTER execution has
// resolved its detached snapshot does not alter the already-resolved execution,
// while a subsequent execution observes the updated definition. GetCommand returns
// a value copy, so the resolved snapshot is decoupled from the persisted record;
// this is deterministic (no goroutine, no sleep) — the copy semantics are the
// mechanism ExecuteSavedCommand relies on.
func TestExecuteSavedCommand_SnapshotDetachedFromEdit(t *testing.T) {
	repo, _, _ := newDispatchTestEnv(t)
	// A second model so a repoint to it is a valid definition.
	if err := repo.CreateModel(&storage.ModelEntry{ID: "mE", Name: "E", RuntimeID: "rt"}); err != nil {
		t.Fatalf("CreateModel mE: %v", err)
	}
	cmd := &storage.CommandEntry{Name: "orig", TargetType: "model", Action: "stop", TargetID: "mD"}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}

	// The execution has resolved its snapshot (the detached value copy GetCommand
	// returns — the same read ExecuteSavedCommand takes before dispatching).
	snap, err := repo.GetCommand(cmd.ID)
	if err != nil {
		t.Fatalf("GetCommand (snapshot): %v", err)
	}
	if snap.TargetID != "mD" || snap.Name != "orig" {
		t.Fatalf("snapshot = %+v, want target mD / name orig", snap)
	}

	// A concurrent edit re-points the definition to another target AFTER the
	// snapshot was resolved.
	if err := repo.UpdateCommand(&storage.CommandEntry{
		ID: cmd.ID, Name: "orig", TargetType: "model", Action: "stop", TargetID: "mE",
	}); err != nil {
		t.Fatalf("UpdateCommand: %v", err)
	}

	// The already-resolved execution ran on the detached snapshot: it is UNAFFECTED
	// by the edit (still mD, still "orig") — no rebinding, no late re-read.
	if snap.TargetID != "mD" || snap.Name != "orig" {
		t.Fatalf("resolved snapshot was mutated by the edit: %+v", snap)
	}

	// A SUBSEQUENT execution observes the UPDATED definition (mE).
	after, err := repo.GetCommand(cmd.ID)
	if err != nil {
		t.Fatalf("GetCommand (re-read): %v", err)
	}
	if after.TargetID != "mE" {
		t.Fatalf("subsequent read target = %q, want the updated mE", after.TargetID)
	}
}

// B. Lock ownership (ADR 028 D-8c / C-6): the repository lock is released BEFORE
// the dispatcher and its lifecycle services run, so a concurrent repository
// mutation completes WITHOUT waiting for the in-flight execution. A signal-hold
// fixture makes the model.stop delegation hold deterministically: once the process
// has received the real stop signal (signal.json) it stays alive until release.json
// is written, so during that window the ExecuteSavedCommand delegation is provably
// in flight. A repository update that completes in that window — before release.json
// is written — could only have proceeded if no repository lock was held across the
// dispatch. The barrier (marker files) is the only synchronization; there is no
// arbitrary sleep substituted for the live window.
func TestDispatch_LockReleasedBeforeDelegation(t *testing.T) {
	dir := t.TempDir()
	repo, err := storage.NewJSONRepository(filepath.Join(dir, "goal_repo.json"))
	if err != nil {
		t.Fatalf("NewJSONRepository: %v", err)
	}
	fakePath := fakeruntime.Path(t)
	markerDir := t.TempDir()
	if err := repo.CreateRuntime(&storage.RuntimeEntry{ID: "rt", Name: "rt", Executable: fakePath}); err != nil {
		t.Fatalf("CreateRuntime: %v", err)
	}
	if err := repo.CreateModel(&storage.ModelEntry{ID: "mSH", Name: "SH", RuntimeID: "rt",
		Args: []string{"signal-hold", markerDir, "120000"}}); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}
	sup := process.NewSupervisor(repo)
	// Always release the hold so a held process cannot outlive the test or wedge the
	// supervisor shutdown.
	t.Cleanup(func() {
		_ = os.WriteFile(filepath.Join(markerDir, "release.json"), []byte("{}"), 0o644)
		ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
		defer cancel()
		// TEST-FLAKE-DIAG-01/02: the held process is released above before shutdown;
		// a nil return guarantees the terminal persist has finished before the
		// framework's TempDir RemoveAll runs. A deadline/failure must be reported.
		if err := sup.ShutdownWithPersistence(ctx); err != nil {
			t.Errorf("shutdown with persistence: %v", err)
		}
	})
	insSvc := NewInstanceService(sup, repo)
	pipeSvc := NewPipelineService(sup, repo)
	svc := NewCommandService(repo, insSvc, pipeSvc)
	ctx := context.Background()

	if _, err := insSvc.StartModel(ctx, "mSH"); err != nil {
		t.Fatalf("seed StartModel: %v", err)
	}
	if err := awaitInstanceState(t, insSvc, "mSH", domain.InstanceStateRunning, 20*time.Second); err != nil {
		t.Fatalf("wait for running: %v", err)
	}
	if err := awaitFile(t, filepath.Join(markerDir, "ready.json"), 20*time.Second); err != nil {
		t.Fatalf("ready marker: %v", err)
	}

	cmd := &storage.CommandEntry{Name: "c", TargetType: "model", Action: "stop", TargetID: "mSH"}
	if err := repo.CreateCommand(cmd); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}

	outCh := make(chan DispatchOutcome, 1)
	go func() {
		out, err := svc.ExecuteSavedCommand(ctx, cmd.ID)
		if err != nil {
			t.Errorf("ExecuteSavedCommand: %v", err)
			return
		}
		outCh <- out
	}()

	// Barrier: the process has received the real stop signal and is now held (it will
	// not exit until release.json), so the ExecuteSavedCommand delegation
	// (StopInstance) is provably in flight.
	if err := awaitFile(t, filepath.Join(markerDir, "signal.json"), 30*time.Second); err != nil {
		t.Fatalf("stop signal not received (delegation not in flight): %v", err)
	}

	// Perform a repository mutation WITHOUT releasing the hold first. It must complete
	// while the execution is still in flight — i.e. it did not wait for the execution
	// to finish (no repository lock is held across the dispatch). The 30s bound is far
	// below the fixture's 120s hold safety bound: if the dispatch held the repository
	// lock, this update would block until the hold was released and the bound would
	// fire.
	start := time.Now()
	if err := repo.UpdateCommand(&storage.CommandEntry{
		ID: cmd.ID, Name: "edited-in-flight", TargetType: "model", Action: "stop", TargetID: "mSH",
	}); err != nil {
		t.Fatalf("concurrent UpdateCommand: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 30*time.Second {
		t.Fatalf("the repository mutation took %s: it waited for the in-flight execution, so a lock was held across the dispatch", elapsed)
	}
	// The mutation landed while the execution was still in flight (release.json is not
	// yet written).
	if got, err := repo.GetCommand(cmd.ID); err != nil || got.Name != "edited-in-flight" {
		t.Fatalf("concurrent edit did not persist while in flight: got %+v, err %v", got, err)
	}

	// Release the hold so the in-flight execution can finish.
	if err := os.WriteFile(filepath.Join(markerDir, "release.json"), []byte("{}"), 0o644); err != nil {
		t.Fatalf("write release marker: %v", err)
	}
	var out DispatchOutcome
	select {
	case out = <-outCh:
	case <-time.After(60 * time.Second):
		t.Fatalf("the in-flight execution did not return after the hold was released")
	}
	if out.APIErr != nil || out.Raw500 != nil || out.LifecycleErr != nil {
		t.Fatalf("in-flight execution was corrupted by the concurrent edit: %+v", out)
	}
	if out.Status != "stopped" {
		t.Fatalf("resolved snapshot outcome = %q, want stopped", out.Status)
	}
}

// awaitInstanceState polls ListInstances until the first instance of modelID reaches
// the target state (or the deadline).
func awaitInstanceState(t *testing.T, insSvc *InstanceService, modelID string, target domain.InstanceState, timeout time.Duration) error {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		instances, err := insSvc.ListInstances(context.Background())
		if err == nil {
			for _, inst := range instances {
				if inst.ModelID == modelID && inst.State == target {
					return nil
				}
			}
		}
		time.Sleep(10 * time.Millisecond)
	}
	return fmt.Errorf("instance for model %s never reached %s within %s", modelID, target, timeout)
}

// awaitFile polls until path exists (a deterministically written marker file), or
// the deadline elapses.
func awaitFile(t *testing.T, path string, timeout time.Duration) error {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return nil
		}
		time.Sleep(5 * time.Millisecond)
	}
	return fmt.Errorf("%s not present within %s", path, timeout)
}
