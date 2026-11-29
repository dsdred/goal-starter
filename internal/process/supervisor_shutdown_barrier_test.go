package process

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/domain"
)

// === TEST-FLAKE-DIAG-02: ShutdownWithPersistence completion barrier ========
//
// Demonstrated defect (CI 46186200517 attempt 2, TestD3Cleanup_
// RepositoryFailureKeepsRecordAndController, Linux race): wait() publishes the
// terminal state in memory BEFORE its durable persist completes, so
// ShutdownWithPersistence can return success while the controller's
// asynchronous terminal persist is still in flight. The gate below holds the
// terminal persist at a controlled blocking point that takes no lock, so the
// synchronous shutdown persistence pass cannot serialize with or mask it.

// gatedTerminalStore implements InstanceStore. Its Update blocks on the FIRST
// terminal-state entry at a controlled point holding no lock (the store has
// no lock at all), until the test closes the release channel. Non-terminal
// entries and the post-release terminal entry pass through immediately.
type gatedTerminalStore struct {
	gateMu  sync.Mutex
	blocked bool
	gate    chan struct{} // closed when the first terminal Update starts blocking
	release chan struct{} // closed by the test to release the blocked persist
}

func newGatedTerminalStore() *gatedTerminalStore {
	return &gatedTerminalStore{gate: make(chan struct{}), release: make(chan struct{})}
}

func (s *gatedTerminalStore) Update(e *domain.LaunchInstanceEntry) error {
	s.gateMu.Lock()
	firstTerminal := gatedEntryIsTerminal(e.State) && !s.blocked
	if firstTerminal {
		s.blocked = true
	}
	s.gateMu.Unlock()
	if firstTerminal {
		close(s.gate)
		<-s.release // controlled blocking point: no lock held
	}
	return nil
}

// gatedEntryIsTerminal mirrors domain.LaunchInstance.IsTerminal (orphan is
// NOT terminal) for the persisted entry's string state.
func gatedEntryIsTerminal(state string) bool {
	switch domain.InstanceState(state) {
	case domain.InstanceStateExited, domain.InstanceStateFailed, domain.InstanceStateStale:
		return true
	default:
		return false
	}
}

func (s *gatedTerminalStore) Create(*domain.LaunchInstanceEntry) error { return nil }
func (s *gatedTerminalStore) Get(string) (*domain.LaunchInstanceEntry, error) {
	return nil, errors.New("gatedTerminalStore: not found")
}
func (s *gatedTerminalStore) Delete(string) error { return nil }
func (s *gatedTerminalStore) List() ([]*domain.LaunchInstanceEntry, error) {
	return nil, nil
}
func (s *gatedTerminalStore) ListByModelID(string) ([]*domain.LaunchInstanceEntry, error) {
	return nil, nil
}

// TestShutdownWithPersistenceWaitsForInFlightTerminalPersist drives a real
// controller lifecycle to terminal state with its asynchronous terminal
// persist held at the controlled blocking point, then requires
// ShutdownWithPersistence to wait for that persist instead of returning
// success prematurely.
func TestShutdownWithPersistenceWaitsForInFlightTerminalPersist(t *testing.T) {
	store := newGatedTerminalStore()
	sup := NewSupervisorWithConfig(store, SupervisorConfig{MaxConcurrent: 2, LogBufferSize: 64})
	t.Cleanup(func() {
		// Never leak the blocked persist goroutine into other tests.
		select {
		case <-store.release:
		default:
			close(store.release)
		}
	})

	model := &domain.Model{ID: "m1", Name: "m1", RuntimeID: "rt", Args: []string{"exit-code", "0"}}
	rt := &domain.Runtime{ID: "rt", Name: "rt", Executable: buildFakeRuntimeForTest(t)}

	inst, err := sup.start(context.Background(), model, rt, nil, nil)
	if err != nil {
		t.Fatalf("start: %v", err)
	}

	// The child exits by itself; wait the published view until the terminal
	// state is visible. The gated store guarantees the terminal persist has
	// NOT completed: wait() sits between the in-memory terminal publication
	// and run completion.
	if err := waitForViewTerminal(t, sup, inst.ID, 15*time.Second); err != nil {
		t.Fatalf("wait terminal view: %v", err)
	}

	select {
	case <-store.gate:
	case <-time.After(10 * time.Second):
		t.Fatal("the asynchronous terminal persist never reached the controlled blocking point")
	}

	sup.mu.RLock()
	ctrl := sup.instances[inst.ID]
	sup.mu.RUnlock()
	if ctrl == nil {
		t.Fatal("the controller disappeared before shutdown")
	}
	if ctrl.IsRunning() {
		t.Fatal("IsRunning() = true, want false after terminal publication (the defect window)")
	}
	if done := ctrl.GetControllerDone(); done == nil {
		t.Fatal("no published run for the terminal controller")
	} else {
		select {
		case <-done:
			t.Fatal("the run completed before the persist was released")
		default:
		}
	}

	// Shutdown must NOT report success while the persist is still in flight.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	errCh := make(chan error, 1)
	go func() { errCh <- sup.ShutdownWithPersistence(ctx) }()

	select {
	case err := <-errCh:
		t.Fatalf("ShutdownWithPersistence returned while the terminal persist was still in flight: err=%v (want it to wait for the in-flight persist)", err)
	case <-time.After(500 * time.Millisecond):
		// Still blocked: the shutdown is waiting for the in-flight persist.
	}

	close(store.release)
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("ShutdownWithPersistence after release: %v", err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("ShutdownWithPersistence did not return after the persist was released")
	}
	select {
	case <-ctrl.GetControllerDone():
	case <-time.After(time.Second):
		t.Fatal("the run did not complete after shutdown returned")
	}
}

// TestShutdownWithPersistenceDeadlineWhilePersistInFlight: a cancelled or
// expired context while the barrier waits must be reported as an error, never
// as a successful quiescent return.
func TestShutdownWithPersistenceDeadlineWhilePersistInFlight(t *testing.T) {
	store := newGatedTerminalStore()
	sup := NewSupervisorWithConfig(store, SupervisorConfig{MaxConcurrent: 2, LogBufferSize: 64})
	t.Cleanup(func() {
		select {
		case <-store.release:
		default:
			close(store.release)
		}
	})

	model := &domain.Model{ID: "m1", Name: "m1", RuntimeID: "rt", Args: []string{"exit-code", "0"}}
	rt := &domain.Runtime{ID: "rt", Name: "rt", Executable: buildFakeRuntimeForTest(t)}

	inst, err := sup.start(context.Background(), model, rt, nil, nil)
	if err != nil {
		t.Fatalf("start: %v", err)
	}
	if err := waitForViewTerminal(t, sup, inst.ID, 15*time.Second); err != nil {
		t.Fatalf("wait terminal view: %v", err)
	}
	select {
	case <-store.gate:
	case <-time.After(10 * time.Second):
		t.Fatal("the asynchronous terminal persist never reached the controlled blocking point")
	}

	// Short deadline: the barrier must observe it and report an error.
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if err := sup.ShutdownWithPersistence(ctx); err == nil {
		t.Fatal("ShutdownWithPersistence returned success on deadline, want an error (a deadline return must not be described as successful quiescence)")
	}

	// The persist itself is unaffected by the shutdown deadline: releasing it
	// finalizes the run without interference.
	close(store.release)
	sup.mu.RLock()
	ctrl := sup.instances[inst.ID]
	sup.mu.RUnlock()
	if ctrl != nil {
		select {
		case <-ctrl.GetControllerDone():
		case <-time.After(10 * time.Second):
			t.Fatal("the run did not complete after the persist was released")
		}
	}
}

// waitForViewTerminal polls the published view until the instance is terminal.
func waitForViewTerminal(t *testing.T, sup *Supervisor, id domain.InstanceID, timeout time.Duration) error {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		snap, err := sup.Status(id)
		if err != nil {
			return err
		}
		if snap.IsTerminal() {
			return nil
		}
		if time.Now().After(deadline) {
			return errors.New("timed out waiting for the terminal view")
		}
		time.Sleep(25 * time.Millisecond)
	}
}
