package application

import (
	"sync"
	"testing"

	"github.com/dsdred/goal/internal/domain"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
)

// The tests below are the bounded I-1 review (2026-12-06) A/B regression
// fixtures: the service mutex serializes every mutation path, so concurrent
// Creates cannot both pass the name check and concurrent Updates cannot lose
// a revision increment or clobber a layout write. They are determinism
// fixtures (start barrier + WaitGroup), not load tests.

// A. Concurrent same-name Creates: exactly one succeeds, every other caller
// gets the bounded 409, and the repository holds exactly one entry.
func TestInstructionService_ConcurrentCreateUniqueness(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	svc := NewInstructionService(repo)

	const n = 16
	var wg sync.WaitGroup
	start := make(chan struct{})
	errs := make([]error, n)
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			<-start
			errs[i] = svc.CreateInstruction(cmdCtx, newInstructionFixture("race_name"))
		}(i)
	}
	close(start)
	wg.Wait()

	ok, conflict := 0, 0
	for i, err := range errs {
		switch {
		case err == nil:
			ok++
		default:
			apiErr, isAPI := err.(*apierrors.APIError)
			if !isAPI || apiErr.Code != apierrors.CodeConflict {
				t.Fatalf("caller %d: err = %v, want bounded 409", i, err)
			}
			conflict++
		}
	}
	if ok != 1 {
		t.Fatalf("successful creates = %d, want exactly 1", ok)
	}
	if conflict != n-1 {
		t.Fatalf("conflict responses = %d, want %d", conflict, n-1)
	}
	list, err := svc.ListInstructions(cmdCtx)
	if err != nil || len(list) != 1 {
		t.Fatalf("repository holds %d instructions (%v), want 1", len(list), err)
	}
}

// B. Concurrent semantic update + layout update on one instruction: neither
// change is lost (the layout survives the semantic write and vice versa),
// and the revision reflects exactly the one committed semantic change.
func TestInstructionService_ConcurrentSemanticAndLayoutUpdate(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	svc := NewInstructionService(repo)

	e := newInstructionFixture("upd_race")
	if err := svc.CreateInstruction(cmdCtx, e); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	id := e.ID

	var wg sync.WaitGroup
	start := make(chan struct{})
	errCh := make(chan error, 2)

	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		got, err := svc.GetInstruction(cmdCtx, id)
		if err != nil {
			errCh <- err
			return
		}
		got.Title = "semantic winner"
		errCh <- svc.UpdateInstruction(cmdCtx, got)
	}()
	go func() {
		defer wg.Done()
		<-start
		l := &domain.InstructionLayout{
			Blocks:   map[string]domain.InstructionBlockLayout{"in1": {X: 7, Y: 9}},
			Viewport: domain.InstructionViewport{Zoom: 1},
		}
		errCh <- svc.UpdateInstructionLayout(cmdCtx, id, l)
	}()
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		if err != nil {
			t.Fatalf("concurrent update: %v", err)
		}
	}

	got, err := svc.GetInstruction(cmdCtx, id)
	if err != nil {
		t.Fatalf("GetInstruction: %v", err)
	}
	if got.Title != "semantic winner" {
		t.Fatalf("semantic change lost: title = %q", got.Title)
	}
	if got.Layout == nil || got.Layout.Blocks["in1"].X != 7 || got.Layout.Viewport.Zoom != 1 {
		t.Fatalf("layout change lost: %+v", got.Layout)
	}
	if got.Revision != 2 {
		t.Fatalf("revision = %d, want 2 (create + one semantic change)", got.Revision)
	}
}

// B2. Concurrent distinct-name updates to the same instruction: every
// semantic change increments the stored revision (no lost increments), and
// the final state is one whole-entry commit (last writer's field set), the
// bounded read-modify-write outcome the service documents.
func TestInstructionService_ConcurrentDistinctUpdates(t *testing.T) {
	repo, _ := newInstructionServiceRepo(t)
	svc := NewInstructionService(repo)

	e := newInstructionFixture("base")
	if err := svc.CreateInstruction(cmdCtx, e); err != nil {
		t.Fatalf("CreateInstruction: %v", err)
	}
	id := e.ID

	var wg sync.WaitGroup
	start := make(chan struct{})
	errCh := make(chan error, 2)

	wg.Add(2)
	go func() {
		defer wg.Done()
		<-start
		got, err := svc.GetInstruction(cmdCtx, id)
		if err != nil {
			errCh <- err
			return
		}
		got.Title = "title-writer"
		errCh <- svc.UpdateInstruction(cmdCtx, got)
	}()
	go func() {
		defer wg.Done()
		<-start
		got, err := svc.GetInstruction(cmdCtx, id)
		if err != nil {
			errCh <- err
			return
		}
		got.Description = "desc-writer"
		errCh <- svc.UpdateInstruction(cmdCtx, got)
	}()
	close(start)
	wg.Wait()
	close(errCh)
	for err := range errCh {
		if err != nil {
			t.Fatalf("concurrent update: %v", err)
		}
	}

	got, err := svc.GetInstruction(cmdCtx, id)
	if err != nil {
		t.Fatalf("GetInstruction: %v", err)
	}
	// Two committed semantic changes from revision 1: no increment is lost.
	if got.Revision != 3 {
		t.Fatalf("revision = %d, want 3 (1 + two semantic changes)", got.Revision)
	}
	// The last committer's change is always present (whole-entry commit);
	// which writer lands last is interleaving-dependent and not asserted.
	if got.Title != "title-writer" && got.Description != "desc-writer" {
		t.Fatalf("final state carries neither writer's change: title=%q desc=%q", got.Title, got.Description)
	}
}
