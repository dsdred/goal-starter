package instructions

import (
	"sort"
	"sync"
	"time"
)

// RunHistory is the bounded, in-memory execution history (ADR 029 D-5,
// ratified Q-2): completed runs only, newest first, capped at MaxRuns and
// TTL-bounded. ACTIVE runs are never stored here and never evicted — they
// live in the engine's admission map until they settle. There is no durable
// execution collection and no schema migration: the history is lost on
// restart by design.
//
// Every Add and every read deep-copies the result, so a caller can never
// alias or mutate engine-owned state (terminal results are immutable once
// archived).
type RunHistory struct {
	mu      sync.Mutex
	runs    []*ExecutionResult // sorted by FinishedAt descending
	maxRuns int
	ttl     time.Duration
	now     func() time.Time
}

// NewRunHistory builds a history. maxRuns <= 0 uses HistoryMaxRuns; ttl <= 0
// uses HistoryTTL; now nil uses time.Now (injectable for tests).
func NewRunHistory(maxRuns int, ttl time.Duration, now func() time.Time) *RunHistory {
	if maxRuns <= 0 {
		maxRuns = HistoryMaxRuns
	}
	if ttl <= 0 {
		ttl = HistoryTTL
	}
	if now == nil {
		now = time.Now
	}
	return &RunHistory{maxRuns: maxRuns, ttl: ttl, now: now}
}

// Add archives one settled run. The stored copy is independent of the
// caller's. Eviction: TTL-expired entries and entries beyond the cap
// (oldest FinishedAt first) are dropped. Runs with equal timestamps keep
// insertion order (stable by RunID tie-break for determinism).
func (h *RunHistory) Add(run *ExecutionResult) {
	if run == nil {
		return
	}
	cp := copyExecutionResult(run)
	h.mu.Lock()
	defer h.mu.Unlock()
	h.runs = append(h.runs, cp)
	h.evictLocked()
}

// List returns deep copies of all live entries, newest first.
func (h *RunHistory) List() []*ExecutionResult {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.evictLocked()
	out := make([]*ExecutionResult, 0, len(h.runs))
	for _, r := range h.runs {
		out = append(out, copyExecutionResult(r))
	}
	return out
}

// Get returns a deep copy of one archived run.
func (h *RunHistory) Get(runID string) (*ExecutionResult, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.evictLocked()
	for _, r := range h.runs {
		if r.RunID == runID {
			return copyExecutionResult(r), true
		}
	}
	return nil, false
}

// Len returns the number of live entries (after TTL eviction).
func (h *RunHistory) Len() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.evictLocked()
	return len(h.runs)
}

func (h *RunHistory) evictLocked() {
	cutoff := h.now().Add(-h.ttl)
	live := h.runs[:0]
	for _, r := range h.runs {
		if r.FinishedAt.Before(cutoff) {
			continue
		}
		live = append(live, r)
	}
	sort.SliceStable(live, func(i, j int) bool {
		if !live[i].FinishedAt.Equal(live[j].FinishedAt) {
			return live[i].FinishedAt.After(live[j].FinishedAt)
		}
		return live[i].RunID > live[j].RunID
	})
	if len(live) > h.maxRuns {
		live = live[:h.maxRuns]
	}
	h.runs = live
}

// copyExecutionResult deep-copies every mutable container of a result. Step
// outputs and inputs carry only JSON-decoded values (strings, numbers,
// booleans, maps, slices), so the copier walks those two shapes and treats
// everything else as an immutable scalar.
func copyExecutionResult(r *ExecutionResult) *ExecutionResult {
	if r == nil {
		return nil
	}
	cp := *r
	if r.Inputs != nil {
		cp.Inputs = copyAnyMap(r.Inputs)
	}
	if r.Steps != nil {
		cp.Steps = make([]StepResult, len(r.Steps))
		for i, s := range r.Steps {
			cp.Steps[i] = s
			if s.Output != nil {
				cp.Steps[i].Output = copyAnyMap(s.Output)
			}
		}
	}
	if r.Result != nil {
		cp.Result = copyAnyMap(r.Result)
	}
	return &cp
}

func copyAnyMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = copyAnyValue(v)
	}
	return out
}

func copyAnyValue(v any) any {
	switch t := v.(type) {
	case map[string]any:
		return copyAnyMap(t)
	case []any:
		out := make([]any, len(t))
		for i, item := range t {
			out[i] = copyAnyValue(item)
		}
		return out
	default:
		return v
	}
}
