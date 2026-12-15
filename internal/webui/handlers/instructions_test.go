package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/application"
	"github.com/dsdred/goal/internal/config"
	"github.com/dsdred/goal/internal/domain"
	"github.com/dsdred/goal/internal/instructions"
	"github.com/dsdred/goal/internal/platform"
	"github.com/dsdred/goal/internal/process"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
	"github.com/dsdred/goal/internal/webui/security"
	"io/fs"
	"testing/fstest"
)

// instructions_test.go: the I-3 REST surface tests — the I-0 end-to-end
// vertical slices (owner task §10) through the REAL HTTP handler stack plus
// the API contract coverage (CRUD/layout, Block Registry, discovery,
// auth/CSRF, bounded errors, runs lifecycle/audit). Real user models are
// never launched: every lifecycle side effect goes through the fake runtime
// (seedGracefulModel) or the gated test delegate (scenario D).

const i3Addr = "10.9.8.7:4444"

// newInstructionEnv mirrors newAuditEnv with extra RouteRegistryOptions (the
// provider fakes and the WithInstructionCommands test seam).
func newInstructionEnv(t *testing.T, extra ...RouteRegistryOption) *auditEnv {
	t.Helper()
	dataDir := t.TempDir()
	logger := audit.New(filepath.Join(dataDir, audit.FileName))
	t.Cleanup(func() { _ = logger.Close() })

	repo, err := storage.NewJSONRepository(filepath.Join(dataDir, "repo.json"))
	if err != nil {
		t.Fatalf("create repository: %v", err)
	}
	sup := process.NewSupervisor(repo)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = sup.ShutdownWithPersistence(ctx)
	})

	passStore := security.NewPasswordStore()
	if err := passStore.SetHash("admin", auditTestOldPasswordHash); err != nil {
		t.Fatalf("set password hash: %v", err)
	}

	cfgPath := filepath.Join(dataDir, "goal.json")
	cfg := config.Default()
	cfg.DataDir = dataDir
	cfg.AuthEnabled = true
	cfg.AdminUser = "admin"
	cfg.AdminPasswordHash = auditTestOldPasswordHash
	if err := config.Save(cfgPath, cfg); err != nil {
		t.Fatalf("save config: %v", err)
	}

	assets := fstest.MapFS{
		"templates/index.html": &fstest.MapFile{Data: []byte("<!doctype html><title>GoAl</title>")},
		"static/app.js":        &fstest.MapFile{Data: []byte("'use strict';")},
	}
	opts := []RouteRegistryOption{
		WithAuthEnabled(true),
		WithWebAssets(fs.FS(assets), fs.FS(assets)),
		WithConfigPath(cfgPath),
		WithAuditLogger(logger),
	}
	opts = append(opts, extra...)
	reg := NewRouteRegistry(
		application.NewInstanceService(sup, repo),
		application.NewRuntimeService(repo),
		application.NewModelService(repo),
		application.NewPipelineService(sup, repo),
		sup,
		repo,
		security.NewCSRF(),
		security.NewSessionStore(),
		passStore,
		opts...,
	)
	return &auditEnv{
		router:    reg.Build(),
		logger:    logger,
		auditPath: filepath.Join(dataDir, audit.FileName),
		cfgPath:   cfgPath,
		dataDir:   dataDir,
		repo:      repo,
		sup:       sup,
	}
}

func mustJSON(v any) string {
	data, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return string(data)
}

func i3DecodeBody(t *testing.T, raw string, dst any) {
	t.Helper()
	if err := json.Unmarshal([]byte(raw), dst); err != nil {
		t.Fatalf("decode body: %v; raw=%s", err, raw)
	}
}

// waitForRunState polls GET /api/v1/runs/{id} until the run reaches a
// terminal state (or wantTerminal is empty ⇒ the run is still expected
// active). The deadline is generous: every test fixture here is hermetic
// except the fake-runtime start in scenarios A/C.
func waitForRunState(t *testing.T, e *auditEnv, sess, csrf, runID string, wantTerminal string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(15 * time.Second)
	for {
		rec := e.do(t, http.MethodGet, "/api/v1/runs/"+runID, i3Addr, sess, csrf, "")
		if rec.Code != http.StatusOK {
			t.Fatalf("GET run %s status = %d; body=%s", runID, rec.Code, rec.Body.String())
		}
		var run map[string]any
		i3DecodeBody(t, rec.Body.String(), &run)
		state, _ := run["state"].(string)
		if wantTerminal == "" {
			if state != instructions.RunStateRunning {
				t.Fatalf("run %s state = %q, want running", runID, state)
			}
			return run
		}
		switch state {
		case instructions.RunStateSucceeded, instructions.RunStateFailed,
			instructions.RunStateCancelled, instructions.RunStateTimeout:
			if state != wantTerminal {
				t.Fatalf("run %s state = %q, want %q; record=%s", runID, state, wantTerminal, rec.Body.String())
			}
			return run
		case instructions.RunStateRunning:
			// keep polling
		default:
			t.Fatalf("run %s state = %q, not in the contract vocabulary", runID, state)
		}
		if time.Now().After(deadline) {
			t.Fatalf("run %s did not reach %q within the deadline", runID, wantTerminal)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

// stepsByBlock indexes a run record's steps by block id.
func stepsByBlock(run map[string]any) map[string]map[string]any {
	out := map[string]map[string]any{}
	rows, _ := run["steps"].([]any)
	for _, r := range rows {
		m, _ := r.(map[string]any)
		if m == nil {
			continue
		}
		id, _ := m["block_id"].(string)
		out[id] = m
	}
	return out
}

// pollAttempts waits until the gated delegate recorded exactly want calls.
func pollAttempts(t *testing.T, g *gatedDelegate, want int32) {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for g.attemptsNow() < want {
		if time.Now().After(deadline) {
			t.Fatalf("gated delegate attempts = %d, want %d", g.attemptsNow(), want)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// gatedDelegate is a test-only CommandDelegate that records the attempt
// BEFORE it blocks on the gate: a run holding the gate is observably
// mid-delegation, and cancellation cannot un-record the attempt. It is the
// handlers-level counterpart of the instructions-package holdAfterCancel
// fixture (unrecallable delegate, ratified clarification C).
type gatedDelegate struct {
	attempts int32
	gate     chan struct{}
	once     sync.Once
}

func newGatedDelegate() *gatedDelegate {
	return &gatedDelegate{gate: make(chan struct{})}
}

func (g *gatedDelegate) attemptsNow() int32 { return atomic.LoadInt32(&g.attempts) }

func (g *gatedDelegate) closeGate() { g.once.Do(func() { close(g.gate) }) }

func (g *gatedDelegate) hold() {
	select {
	case <-g.gate:
	case <-time.After(20 * time.Second):
	}
}

func (g *gatedDelegate) ExecuteSavedCommand(_ context.Context, commandID string) (instructions.CommandDispatchOutcome, error) {
	atomic.AddInt32(&g.attempts, 1)
	g.hold()
	return instructions.CommandDispatchOutcome{
		Command: commandID, TargetID: "m-gated", Accepted: true, Status: "accepted",
	}, nil
}

func (g *gatedDelegate) Dispatch(_ context.Context, req instructions.CommandDispatchRequest) (instructions.CommandDispatchOutcome, error) {
	atomic.AddInt32(&g.attempts, 1)
	g.hold()
	return instructions.CommandDispatchOutcome{
		Command: req.Token, TargetID: req.TargetID, Accepted: true, Status: "accepted",
	}, nil
}

// i3GPUUnavailable / i3GPUOK are the hermetic GPU provider fixtures.
func i3GPUUnavailable() platform.GpuReport {
	return platform.GpuReport{State: platform.GpuStateUnavailable, GPUs: []platform.GpuDevice{}, Error: "nvidia_smi_not_found"}
}

func i3GPUOK() platform.GpuReport {
	return platform.GpuReport{
		State: platform.GpuStateOK,
		GPUs: []platform.GpuDevice{
			{UUID: "GPU-x", Index: 0, Name: "NVIDIA Test", Driver: "555.99", TotalBytes: 100, UsedBytes: 40, FreeBytes: 60},
		},
		SampledAt: "2026-12-06T00:00:00Z",
	}
}

// i3CreateSavedCommand creates one saved command through the REAL commands
// surface and returns its id.
func i3CreateSavedCommand(t *testing.T, e *auditEnv, sess, csrf, name, modelID string) string {
	t.Helper()
	body := mustJSON(map[string]string{
		"name": name, "target_type": "model", "action": "start", "target_id": modelID,
	})
	rec := e.do(t, http.MethodPost, "/api/v1/commands", i3Addr, sess, csrf, body)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create command %s status = %d; body=%s", name, rec.Code, rec.Body.String())
	}
	var out struct {
		ID string `json:"id"`
	}
	i3DecodeBody(t, rec.Body.String(), &out)
	if out.ID == "" {
		t.Fatalf("create command returned no id; body=%s", rec.Body.String())
	}
	return out.ID
}

// i3CreateInstruction creates one Definition through the REST surface and
// returns its id.
func i3CreateInstruction(t *testing.T, e *auditEnv, sess, csrf string, def map[string]any) string {
	t.Helper()
	rec := e.do(t, http.MethodPost, "/api/v1/instructions", i3Addr, sess, csrf, mustJSON(def))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create instruction status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var out struct {
		ID string `json:"id"`
	}
	i3DecodeBody(t, rec.Body.String(), &out)
	if out.ID == "" {
		t.Fatalf("create instruction returned no id; body=%s", rec.Body.String())
	}
	return out.ID
}

// i3StartRun starts a run and returns the admission receipt's run id.
func i3StartRun(t *testing.T, e *auditEnv, sess, csrf, instructionID, body string) string {
	t.Helper()
	rec := e.do(t, http.MethodPost, "/api/v1/instructions/"+instructionID+"/runs", i3Addr, sess, csrf, body)
	if rec.Code != http.StatusOK {
		t.Fatalf("start run status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var out struct {
		RunID         string `json:"run_id"`
		InstructionID string `json:"instruction_id"`
		State         string `json:"state"`
	}
	i3DecodeBody(t, rec.Body.String(), &out)
	if out.RunID == "" || out.State != instructions.RunStateRunning {
		t.Fatalf("admission receipt malformed: %+v; body=%s", out, rec.Body.String())
	}
	return out.RunID
}

// i3ModelInstances counts the instances of one model through the REAL
// instances list surface.
func i3ModelInstances(t *testing.T, e *auditEnv, sess, modelID string) []map[string]any {
	t.Helper()
	rec := e.do(t, http.MethodGet, "/api/v1/instances", i3Addr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("list instances status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var list []map[string]any
	i3DecodeBody(t, rec.Body.String(), &list)
	var out []map[string]any
	for _, inst := range list {
		if inst["model_id"] == modelID {
			out = append(out, inst)
		}
	}
	return out
}

// ── Scenario A: create → saved Command → start → real delegation → run id →
// terminal result → structured output → audit → Definition survives repo
// reopen (owner task §10A). ────────────────────────────────────────────────

func TestInstructionsScenarioAVerticalSlice(t *testing.T) {
	e := newInstructionEnv(t)
	sess, csrf := e.loggedIn(t, i3Addr)
	e.seedGracefulModel(t, "mI3A")
	cmdID := i3CreateSavedCommand(t, e, sess, csrf, "cmd-i3a", "mI3A")

	instrID := i3CreateInstruction(t, e, sess, csrf, map[string]any{
		"name":  "i3a-slice",
		"title": "I-3 scenario A secret-title-marker",
		"output": []map[string]any{
			{"name": "target", "type": "string"},
			{"name": "status", "type": "string"},
		},
		"blocks": []map[string]any{
			{"id": "cmd1", "type": domain.BlockTypeCommandRunSaved, "config": map[string]any{"command_id": cmdID}},
			{"id": "out1", "type": domain.BlockTypeOutput, "config": map[string]any{
				"fields": []map[string]any{
					{"name": "target", "source": "{{blocks.cmd1.output.target_id}}"},
					{"name": "status", "source": "{{blocks.cmd1.output.status}}"},
				},
			}},
		},
		"edges":         []map[string]any{{"from": "cmd1", "to": "out1"}},
		"agent_visible": true,
	})

	runID := i3StartRun(t, e, sess, csrf, instrID, "")
	run := waitForRunState(t, e, sess, csrf, runID, instructions.RunStateSucceeded)

	result, _ := run["result"].(map[string]any)
	if result == nil {
		t.Fatalf("run has no structured result: %v", run)
	}
	if result["target"] != "mI3A" {
		t.Fatalf("result.target = %v, want mI3A", result["target"])
	}
	if result["status"] != "accepted" {
		t.Fatalf("result.status = %v, want accepted (accepted ≠ completed)", result["status"])
	}

	// Audit: instruction.run is identifier-only and actor/IP-carrying.
	runs := e.query(t, 100, 0, audit.EventInstructionRun)
	if len(runs) != 1 {
		t.Fatalf("instruction.run events = %d, want 1", len(runs))
	}
	ev := runs[0]
	if ev.User != "admin" || ev.SourceIP != "10.9.8.7" {
		t.Fatalf("audit actor/IP = %q/%q, want admin/10.9.8.7", ev.User, ev.SourceIP)
	}
	if len(ev.Detail) != 3 || ev.Detail["run_id"] != runID ||
		ev.Detail["instruction_id"] != instrID || ev.Detail["revision"] != "1" {
		t.Fatalf("instruction.run detail = %v, want exactly {run_id,instruction_id,revision}", ev.Detail)
	}
	creates := e.query(t, 100, 0, audit.EventInstructionCreate)
	if len(creates) != 1 || creates[0].Detail["id"] != instrID || creates[0].Detail["name"] != "i3a-slice" {
		t.Fatalf("instruction.create audit malformed: %+v", creates)
	}
	// Identifier-only audit: the title never reaches the audit file.
	if strings.Contains(e.auditRaw(t), "secret-title-marker") {
		t.Fatal("audit file carries the instruction title")
	}

	// The Definition survives a repository reopen (fresh reader over the
	// persisted store — schema v10 "instructions" collection).
	reopened, err := storage.NewJSONRepository(filepath.Join(e.dataDir, "repo.json"))
	if err != nil {
		t.Fatalf("reopen repository: %v", err)
	}
	stored, err := reopened.GetInstruction(instrID)
	if err != nil {
		t.Fatalf("GetInstruction after reopen: %v", err)
	}
	if stored.Name != "i3a-slice" || stored.Revision != 1 || len(stored.Blocks) != 2 {
		t.Fatalf("stored definition after reopen = name %q rev %d blocks %d", stored.Name, stored.Revision, len(stored.Blocks))
	}

	// Cleanup: stop the instance the saved command really started.
	instances := i3ModelInstances(t, e, sess, "mI3A")
	if len(instances) != 1 {
		t.Fatalf("mI3A instances = %d, want 1 (one real delegation)", len(instances))
	}
	id, _ := instances[0]["id"].(string)
	e.stopInstance(t, i3Addr, sess, csrf, id)
}

// ── Scenario B: query.resources measured / estimated / unavailable, and
// unavailable ≠ 0 (owner task §10B). ───────────────────────────────────────

func TestInstructionsScenarioBResourceQuery(t *testing.T) {
	sysReport := okSystemReport()
	sysReport.CPUUtil = platform.SystemMetric{
		Available: false, OK: false, Source: "fake util", Reason: "fake_unavailable",
	}
	e := newInstructionEnv(t,
		WithSystemProvider(&fakeSystemProvider{report: sysReport}),
		WithGpuProvider(&fakeGpuProvider{report: i3GPUOK()}),
	)
	sess, csrf := e.loggedIn(t, i3Addr)

	instrID := i3CreateInstruction(t, e, sess, csrf, map[string]any{
		"name":  "i3b-resources",
		"title": "I-3 scenario B",
		"output": []map[string]any{
			{"name": "state", "type": "string"},
			{"name": "summary", "type": "json"},
		},
		"blocks": []map[string]any{
			{"id": "q1", "type": domain.BlockTypeQueryResources},
			{"id": "out1", "type": domain.BlockTypeOutput, "config": map[string]any{
				"fields": []map[string]any{
					{"name": "state", "source": "{{blocks.q1.output.state}}"},
					{"name": "summary", "source": "{{blocks.q1.output.summary}}"},
				},
			}},
		},
		"edges": []map[string]any{{"from": "q1", "to": "out1"}},
	})

	runID := i3StartRun(t, e, sess, csrf, instrID, "")
	run := waitForRunState(t, e, sess, csrf, runID, instructions.RunStateSucceeded)
	result, _ := run["result"].(map[string]any)
	if result == nil {
		t.Fatalf("run has no result: %v", run)
	}
	if result["state"] != "ok" {
		t.Fatalf("result.state = %v, want ok (both providers healthy)", result["state"])
	}
	summary, _ := result["summary"].(map[string]any)
	if summary == nil {
		t.Fatalf("summary missing: %v", result)
	}
	sys, _ := summary["system"].(map[string]any)
	ram, _ := sys["ram"].(map[string]any)
	total, _ := ram["total"].(map[string]any)
	if v, ok := total["value"].(float64); !ok || v <= 0 {
		t.Fatalf("ram total value = %v, want a positive measured number", total["value"])
	}
	if total["provenance"] != "measured" {
		t.Fatalf("ram total provenance = %v, want measured", total["provenance"])
	}
	cpu, _ := sys["cpu"].(map[string]any)
	util, _ := cpu["utilization"].(map[string]any)
	if util["value"] != nil {
		t.Fatalf("unavailable metric carries value %v — unavailable must stay unavailable, never 0", util["value"])
	}
	if util["provenance"] != "unavailable" {
		t.Fatalf("cpu utilization provenance = %v, want unavailable", util["provenance"])
	}
	devices, _ := summary["devices"].([]any)
	if len(devices) != 1 {
		t.Fatalf("devices = %d, want 1", len(devices))
	}
	dev, _ := devices[0].(map[string]any)
	devRes, _ := dev["resources"].(map[string]any)
	vram, _ := devRes["vram_total"].(map[string]any)
	if v, ok := vram["value"].(float64); !ok || v != 100 {
		t.Fatalf("vram_total value = %v, want 100", vram["value"])
	}
	if vram["provenance"] != "measured" {
		t.Fatalf("vram_total provenance = %v, want measured", vram["provenance"])
	}
}

// ── Scenario C: input/query/condition → both branches → no repeated side
// effect → result + skipped blocks (owner task §10C). ──────────────────────

func TestInstructionsScenarioCConditionalBranch(t *testing.T) {
	e := newInstructionEnv(t,
		WithSystemProvider(&fakeSystemProvider{report: okSystemReport()}),
		WithGpuProvider(&fakeGpuProvider{report: i3GPUUnavailable()}),
	)
	sess, csrf := e.loggedIn(t, i3Addr)
	e.seedGracefulModel(t, "mI3C")
	cmdID := i3CreateSavedCommand(t, e, sess, csrf, "cmd-i3c", "mI3C")

	instrID := i3CreateInstruction(t, e, sess, csrf, map[string]any{
		"name":  "i3c-branch",
		"title": "I-3 scenario C",
		"inputs": []map[string]any{
			{"name": "threshold", "type": "number", "required": true},
		},
		"output": []map[string]any{
			{"name": "value", "type": "boolean"},
		},
		"blocks": []map[string]any{
			{"id": "in1", "type": domain.BlockTypeInput},
			{"id": "cond", "type": domain.BlockTypeLogicCondition, "config": map[string]any{
				"op": "ge", "left": "{{inputs.threshold}}", "right": 10,
			}},
			{"id": "setv", "type": domain.BlockTypeLogicSetVar, "config": map[string]any{
				"name": "flag", "value": "{{inputs.threshold}}",
			}},
			{"id": "cmd1", "type": domain.BlockTypeCommandRunSaved, "config": map[string]any{"command_id": cmdID}},
			{"id": "res1", "type": domain.BlockTypeQueryResources},
			{"id": "out1", "type": domain.BlockTypeOutput, "config": map[string]any{
				"fields": []map[string]any{
					{"name": "value", "source": "{{blocks.cond.output.value}}"},
				},
			}},
		},
		"edges": []map[string]any{
			{"from": "in1", "to": "cond"},
			{"from": "cond", "from_port": "true", "to": "setv"},
			{"from": "cond", "from_port": "true", "to": "cmd1"},
			{"from": "cond", "from_port": "true", "to": "res1"},
			{"from": "setv", "to": "out1"},
			{"from": "cmd1", "to": "out1"},
			{"from": "res1", "to": "out1"},
			// The output block also takes the FALSE port: on the false
			// branch it must still run (a declared output contract is never
			// masked), while the side-effecting successors stay skipped.
			{"from": "cond", "from_port": "false", "to": "out1"},
		},
	})

	// True branch: threshold 25 ≥ 10 — every successor executes, the real
	// delegation starts exactly one instance.
	run1 := i3StartRun(t, e, sess, csrf, instrID, `{"args":{"threshold":25}}`)
	rec1 := waitForRunState(t, e, sess, csrf, run1, instructions.RunStateSucceeded)
	if result, _ := rec1["result"].(map[string]any); result["value"] != true {
		t.Fatalf("true-branch result.value = %v, want true", result["value"])
	}
	steps1 := stepsByBlock(rec1)
	for _, id := range []string{"in1", "cond", "setv", "cmd1", "res1", "out1"} {
		if steps1[id]["state"] != instructions.StepStateSucceeded {
			t.Fatalf("true-branch step %s = %v, want succeeded", id, steps1[id]["state"])
		}
	}
	if insts := i3ModelInstances(t, e, sess, "mI3C"); len(insts) != 1 {
		t.Fatalf("true-branch mI3C instances = %d, want 1", len(insts))
	}

	// False branch: threshold 1 < 10 — the successors are skipped records
	// (never fictitious results) and the side effect does NOT repeat.
	run2 := i3StartRun(t, e, sess, csrf, instrID, `{"args":{"threshold":1}}`)
	rec2 := waitForRunState(t, e, sess, csrf, run2, instructions.RunStateSucceeded)
	if result, _ := rec2["result"].(map[string]any); result["value"] != false {
		t.Fatalf("false-branch result.value = %v, want false", result["value"])
	}
	steps2 := stepsByBlock(rec2)
	for _, id := range []string{"setv", "cmd1", "res1"} {
		if steps2[id]["state"] != instructions.StepStateSkipped {
			t.Fatalf("false-branch step %s = %v, want skipped", id, steps2[id]["state"])
		}
	}
	for _, id := range []string{"in1", "cond", "out1"} {
		if steps2[id]["state"] != instructions.StepStateSucceeded {
			t.Fatalf("false-branch step %s = %v, want succeeded", id, steps2[id]["state"])
		}
	}
	if insts := i3ModelInstances(t, e, sess, "mI3C"); len(insts) != 1 {
		t.Fatalf("false-branch mI3C instances = %d, want 1 (no repeated side effect)", len(insts))
	}

	for _, inst := range i3ModelInstances(t, e, sess, "mI3C") {
		id, _ := inst["id"].(string)
		e.stopInstance(t, i3Addr, sess, csrf, id)
	}
}

// ── Scenario D: gated handler → running → cancel via REST → terminal state →
// admission slot lifecycle → no subsequent blocks (owner task §10D). ───────

func TestInstructionsScenarioDCancelAndSlotLifecycle(t *testing.T) {
	g := newGatedDelegate()
	t.Cleanup(g.closeGate)
	e := newInstructionEnv(t, WithInstructionCommands(g))
	sess, csrf := e.loggedIn(t, i3Addr)

	instrID := i3CreateInstruction(t, e, sess, csrf, map[string]any{
		"name":  "i3d-gated",
		"title": "I-3 scenario D",
		"blocks": []map[string]any{
			{"id": "cmd1", "type": domain.BlockTypeCommandRunSaved, "config": map[string]any{"command_id": "cmd-gated"}},
			{"id": "cmd2", "type": domain.BlockTypeCommandRunSaved, "config": map[string]any{"command_id": "cmd-gated"}},
		},
		"edges": []map[string]any{{"from": "cmd1", "to": "cmd2"}},
	})

	run1 := i3StartRun(t, e, sess, csrf, instrID, "")
	pollAttempts(t, g, 1) // barrier: cmd1 is observably mid-delegation

	live := waitForRunState(t, e, sess, csrf, run1, "")
	if live["state"] != instructions.RunStateRunning {
		t.Fatalf("live state = %v, want running", live["state"])
	}

	// A second start while the first holds the per-instruction slot ⇒ 409.
	rec := e.do(t, http.MethodPost, "/api/v1/instructions/"+instrID+"/runs", i3Addr, sess, csrf, "")
	if rec.Code != http.StatusConflict {
		t.Fatalf("second start status = %d, want 409; body=%s", rec.Code, rec.Body.String())
	}
	var conflict map[string]any
	i3DecodeBody(t, rec.Body.String(), &conflict)
	if !strings.Contains(fmt.Sprint(conflict["error"]), "run_in_flight") {
		t.Fatalf("conflict body = %v, want run_in_flight", conflict)
	}

	// Cancel via REST: the terminal state is immediate and idempotent; the
	// gated delegate is NOT recalled (clarification C).
	cancelRec := e.do(t, http.MethodPost, "/api/v1/runs/"+run1+"/cancel", i3Addr, sess, csrf, "")
	if cancelRec.Code != http.StatusOK {
		t.Fatalf("cancel status = %d; body=%s", cancelRec.Code, cancelRec.Body.String())
	}
	var cancelOut map[string]any
	i3DecodeBody(t, cancelRec.Body.String(), &cancelOut)
	if cancelOut["state"] != instructions.RunStateCancelled {
		t.Fatalf("cancel response state = %v, want cancelled", cancelOut["state"])
	}
	if g.attemptsNow() != 1 {
		t.Fatalf("attempts = %d after cancel, want 1 (cmd2 must never be attempted)", g.attemptsNow())
	}

	// Releasing the gate lets the draining run settle; the slot is released
	// only then, so a fresh start is admitted (200, not 409).
	g.closeGate()
	deadline := time.Now().Add(10 * time.Second)
	for {
		rec := e.do(t, http.MethodGet, "/api/v1/runs", i3Addr, sess, "", "")
		if rec.Code != http.StatusOK {
			t.Fatalf("list active runs status = %d; body=%s", rec.Code, rec.Body.String())
		}
		var active []any
		i3DecodeBody(t, rec.Body.String(), &active)
		if len(active) == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("active runs did not drain within the deadline")
		}
		time.Sleep(20 * time.Millisecond)
	}
	archived := waitForRunState(t, e, sess, csrf, run1, instructions.RunStateCancelled)
	if archived["error"] != "run_cancelled" {
		t.Fatalf("archived error = %v, want run_cancelled", archived["error"])
	}
	stepsArch := stepsByBlock(archived)
	if _, ok := stepsArch["cmd2"]; ok {
		t.Fatal("cancelled run attempted cmd2 — no subsequent blocks after cancellation")
	}

	run2 := i3StartRun(t, e, sess, csrf, instrID, "")
	waitForRunState(t, e, sess, csrf, run2, instructions.RunStateSucceeded)
	if got := g.attemptsNow(); got != 3 {
		t.Fatalf("total attempts = %d, want 3 (run1 cmd1 + run2 cmd1 + run2 cmd2)", got)
	}

	if len(e.query(t, 100, 0, audit.EventInstructionRun)) != 2 {
		t.Fatal("want 2 instruction.run audit events")
	}
	cancels := e.query(t, 100, 0, audit.EventInstructionRunCancel)
	if len(cancels) != 1 {
		t.Fatalf("instruction.run.cancel events = %d, want 1", len(cancels))
	}
	if len(cancels[0].Detail) != 2 || cancels[0].Detail["run_id"] != run1 {
		t.Fatalf("run.cancel detail = %v, want exactly {run_id,instruction_id}", cancels[0].Detail)
	}
}

// ── Definition CRUD + layout (REST contract, ADR 029 D-3/D-4). ────────────

func TestInstructionsCRUDAndLayout(t *testing.T) {
	e := newInstructionEnv(t)
	sess, csrf := e.loggedIn(t, i3Addr)

	base := map[string]any{
		"name":  "crud-i3",
		"title": "CRUD I-3",
		"blocks": []map[string]any{
			{"id": "b1", "type": domain.BlockTypeInput},
		},
	}
	id := i3CreateInstruction(t, e, sess, csrf, base)

	// Create defaults: revision 1, format 1, normalized execution bounds,
	// non-null collections.
	rec := e.do(t, http.MethodGet, "/api/v1/instructions/"+id, i3Addr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("get status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var created map[string]any
	i3DecodeBody(t, rec.Body.String(), &created)
	if created["revision"] != float64(1) || created["format_version"] != float64(1) {
		t.Fatalf("created revision/format = %v/%v, want 1/1", created["revision"], created["format_version"])
	}
	ex, _ := created["execution"].(map[string]any)
	if ex["timeout_seconds"] != float64(30) || ex["max_steps"] != float64(128) {
		t.Fatalf("execution defaults = %v, want 30/128", ex)
	}
	for _, key := range []string{"inputs", "output", "blocks", "edges"} {
		if _, ok := created[key].([]any); !ok {
			t.Fatalf("collection %q is not an array: %v", key, created[key])
		}
	}
	if _, present := created["layout"]; present {
		t.Fatal("fresh definition must not carry a layout")
	}

	// Duplicate name ⇒ 409.
	rec = e.do(t, http.MethodPost, "/api/v1/instructions", i3Addr, sess, csrf, mustJSON(base))
	if rec.Code != http.StatusConflict {
		t.Fatalf("duplicate create status = %d, want 409; body=%s", rec.Code, rec.Body.String())
	}

	// Unknown id ⇒ 404 not_found.
	rec = e.do(t, http.MethodGet, "/api/v1/instructions/ent-nope", i3Addr, sess, "", "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown get status = %d, want 404", rec.Code)
	}
	var notFound map[string]any
	i3DecodeBody(t, rec.Body.String(), &notFound)
	if notFound["code"] != "not_found" {
		t.Fatalf("unknown body = %v, want code not_found", notFound)
	}

	// Update: revision +1, layout never part of the semantic write.
	updated := map[string]any{
		"name":  "crud-i3",
		"title": "CRUD I-3 rev2",
		"blocks": []map[string]any{
			{"id": "b1", "type": domain.BlockTypeInput},
		},
	}
	rec = e.do(t, http.MethodPut, "/api/v1/instructions/"+id, i3Addr, sess, csrf, mustJSON(updated))
	if rec.Code != http.StatusOK {
		t.Fatalf("update status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var afterUpdate map[string]any
	i3DecodeBody(t, rec.Body.String(), &afterUpdate)
	if afterUpdate["revision"] != float64(2) || afterUpdate["title"] != "CRUD I-3 rev2" {
		t.Fatalf("after update revision/title = %v/%v, want 2/CRUD I-3 rev2", afterUpdate["revision"], afterUpdate["title"])
	}

	// Layout write: revision NEVER bumps.
	layoutBody := `{"layout":{"blocks":{"b1":{"x":10,"y":20}},"viewport":{"zoom":1.5,"x":0,"y":0}}}`
	rec = e.do(t, http.MethodPut, "/api/v1/instructions/"+id+"/layout", i3Addr, sess, csrf, layoutBody)
	if rec.Code != http.StatusOK {
		t.Fatalf("layout write status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var afterLayout map[string]any
	i3DecodeBody(t, rec.Body.String(), &afterLayout)
	if afterLayout["revision"] != float64(2) {
		t.Fatalf("layout write bumped revision to %v, want 2", afterLayout["revision"])
	}
	lay, _ := afterLayout["layout"].(map[string]any)
	b1, _ := lay["blocks"].(map[string]any)["b1"]
	b1m, _ := b1.(map[string]any)
	if b1m["x"] != float64(10) || b1m["y"] != float64(20) {
		t.Fatalf("stored layout block = %v, want x=10 y=20", b1)
	}

	// Invalid layout (zoom out of bounds) ⇒ 400.
	rec = e.do(t, http.MethodPut, "/api/v1/instructions/"+id+"/layout", i3Addr, sess, csrf,
		`{"layout":{"viewport":{"zoom":99}}}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid layout status = %d, want 400; body=%s", rec.Code, rec.Body.String())
	}

	// Layout null CLEARS.
	rec = e.do(t, http.MethodPut, "/api/v1/instructions/"+id+"/layout", i3Addr, sess, csrf, `{"layout":null}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("layout clear status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var afterClear map[string]any
	i3DecodeBody(t, rec.Body.String(), &afterClear)
	if _, present := afterClear["layout"]; present {
		t.Fatalf("cleared layout still present: %v", afterClear["layout"])
	}

	// Delete then 404.
	rec = e.do(t, http.MethodDelete, "/api/v1/instructions/"+id, i3Addr, sess, csrf, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var del map[string]any
	i3DecodeBody(t, rec.Body.String(), &del)
	if del["status"] != "deleted" {
		t.Fatalf("delete body = %v, want status deleted", del)
	}
	rec = e.do(t, http.MethodGet, "/api/v1/instructions/"+id, i3Addr, sess, "", "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("get after delete status = %d, want 404", rec.Code)
	}

	// Audit taxonomy: create/update/layout/delete, identifier-only.
	for _, tc := range []struct {
		event string
	}{
		{audit.EventInstructionCreate},
		{audit.EventInstructionUpdate},
		{audit.EventInstructionLayout},
		{audit.EventInstructionDelete},
	} {
		events := e.query(t, 100, 0, tc.event)
		if len(events) == 0 {
			t.Fatalf("no audit events for %s", tc.event)
		}
		for _, ev := range events {
			for k, v := range ev.Detail {
				if strings.Contains(v, "rev2") || strings.Contains(k, "title") && v != "changed" {
					t.Fatalf("audit %s detail carries a value: %s=%s", tc.event, k, v)
				}
			}
		}
	}
}

// ── Block Registry API (owner task §5: metadata only, never internals). ───

func TestInstructionsBlockRegistryAPI(t *testing.T) {
	e := newInstructionEnv(t)
	sess, _ := e.loggedIn(t, i3Addr)

	rec := e.do(t, http.MethodGet, "/api/v1/blocks", i3Addr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("list blocks status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var types []map[string]any
	i3DecodeBody(t, rec.Body.String(), &types)
	if len(types) != 8 {
		t.Fatalf("block types = %d, want the closed MVP set of 8", len(types))
	}
	wantIDs := []string{
		"goalm.command.dispatch", "goalm.command.run_saved", "goalm.input",
		"goalm.logic.condition", "goalm.logic.set_variable", "goalm.output",
		"goalm.query.instances", "goalm.query.resources",
	}
	for i, id := range wantIDs {
		if types[i]["type_id"] != id {
			t.Fatalf("types[%d] = %v, want %s (type_id ascending)", i, types[i]["type_id"], id)
		}
	}
	byID := map[string]map[string]any{}
	for _, bt := range types {
		id, _ := bt["type_id"].(string)
		byID[id] = bt
	}

	cond := byID["goalm.logic.condition"]
	ports, _ := cond["ports"].([]any)
	if len(ports) != 2 || ports[0] != "true" || ports[1] != "false" {
		t.Fatalf("condition ports = %v, want [true false]", cond["ports"])
	}
	condFields, _ := cond["config_fields"].([]any)
	var opField map[string]any
	for _, f := range condFields {
		fm, _ := f.(map[string]any)
		if fm["name"] == "op" {
			opField = fm
		}
	}
	if opField == nil {
		t.Fatal("condition has no op config field")
	}
	allowed, _ := opField["allowed_values"].([]any)
	if len(allowed) != 6 {
		t.Fatalf("op allowed_values = %v, want the 6 ratified comparisons", allowed)
	}
	if opField["binding_allowed"] != false {
		t.Fatalf("op binding_allowed = %v, want false (definition-time closed set)", opField["binding_allowed"])
	}

	dispatch := byID["goalm.command.dispatch"]
	dFields, _ := dispatch["config_fields"].([]any)
	var cmdField map[string]any
	for _, f := range dFields {
		fm, _ := f.(map[string]any)
		if fm["name"] == "command" {
			cmdField = fm
		}
	}
	if cmdField == nil {
		t.Fatal("dispatch has no command config field")
	}
	dAllowed, _ := cmdField["allowed_values"].([]any)
	if len(dAllowed) != 6 || dAllowed[0] != "model.restart" || dAllowed[5] != "pipeline.stop" {
		t.Fatalf("dispatch command allowed_values = %v, want the 6 closed tokens", dAllowed)
	}

	qi := byID["goalm.query.instances"]
	oneOf, _ := qi["config_exactly_one_of"].([]any)
	if len(oneOf) != 1 {
		t.Fatalf("query.instances exactly_one_of = %v, want one group", oneOf)
	}
	group, _ := oneOf[0].([]any)
	if len(group) != 2 || group[0] != "model_id" || group[1] != "pipeline_id" {
		t.Fatalf("query.instances group = %v, want [model_id pipeline_id]", group)
	}

	if in := byID["goalm.input"]; len(in["config_fields"].([]any)) != 0 {
		t.Fatalf("input config_fields = %v, want [] (empty config only)", in["config_fields"])
	}

	sv := byID["goalm.logic.set_variable"]
	svFields, _ := sv["config_fields"].([]any)
	for _, f := range svFields {
		fm, _ := f.(map[string]any)
		if fm["name"] == "name" && fm["pattern"] != "^[a-z_][a-z0-9_]{0,63}$" {
			t.Fatalf("set_variable name pattern = %v", fm["pattern"])
		}
	}

	// Single-type fetch and unknown type.
	rec = e.do(t, http.MethodGet, "/api/v1/blocks/goalm.input", i3Addr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("get block status = %d; body=%s", rec.Code, rec.Body.String())
	}
	rec = e.do(t, http.MethodGet, "/api/v1/blocks/goalm.evil", i3Addr, sess, "", "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown block status = %d, want 404", rec.Code)
	}

	// No executable internals: the response is a pure metadata mapping.
	raw := rec.Body.String()
	if strings.Contains(raw, "ValidateConfig") || strings.Contains(raw, "func(") {
		t.Fatal("blocks response leaks implementation internals")
	}
}

// ── Compact discovery contract (owner task §6, ADR 029 clarification D). ──

func TestInstructionsDiscoveryContract(t *testing.T) {
	e := newInstructionEnv(t)
	sess, csrf := e.loggedIn(t, i3Addr)

	minimal := func(name, title string, visible bool) map[string]any {
		return map[string]any{
			"name": name, "title": title, "agent_visible": visible,
			"blocks": []map[string]any{{"id": "b1", "type": domain.BlockTypeInput}},
		}
	}
	i3CreateInstruction(t, e, sess, csrf, minimal("beta-disc", "Beta Disc", true))
	i3CreateInstruction(t, e, sess, csrf, minimal("gamma-disc", "Gamma Disc", true))
	i3CreateInstruction(t, e, sess, csrf, minimal("alpha-secret", "Alpha Secret", false))

	rec := e.do(t, http.MethodGet, "/api/v1/instructions/discovery", i3Addr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("discovery status = %d; body=%s", rec.Code, rec.Body.String())
	}
	if strings.Contains(rec.Body.String(), "alpha-secret") || strings.Contains(rec.Body.String(), "Alpha Secret") {
		t.Fatal("discovery list exposes a hidden instruction")
	}
	var list []map[string]any
	i3DecodeBody(t, rec.Body.String(), &list)
	if len(list) != 2 || list[0]["name"] != "beta-disc" || list[1]["name"] != "gamma-disc" {
		t.Fatalf("discovery list = %+v, want [beta-disc gamma-disc] name-ascending", list)
	}

	// Filter is case-sensitive.
	rec = e.do(t, http.MethodGet, "/api/v1/instructions/discovery?q=gamma", i3Addr, sess, "", "")
	i3DecodeBody(t, rec.Body.String(), &list)
	if len(list) != 1 || list[0]["name"] != "gamma-disc" {
		t.Fatalf("q=gamma list = %+v, want [gamma-disc]", list)
	}
	rec = e.do(t, http.MethodGet, "/api/v1/instructions/discovery?q=BETA", i3Addr, sess, "", "")
	i3DecodeBody(t, rec.Body.String(), &list)
	if len(list) != 0 {
		t.Fatalf("q=BETA list = %+v, want empty (case-sensitive)", list)
	}

	// Describe is COMPACT: no full graph, ever.
	rec = e.do(t, http.MethodGet, "/api/v1/instructions/discovery/beta-disc", i3Addr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("describe status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var desc map[string]any
	i3DecodeBody(t, rec.Body.String(), &desc)
	for _, forbidden := range []string{"blocks", "edges", "execution", "layout", "format_version", "revision", "created_at", "updated_at"} {
		if _, present := desc[forbidden]; present {
			t.Fatalf("compact discovery carries %q: %v", forbidden, desc[forbidden])
		}
	}
	for _, required := range []string{"id", "name", "title", "inputs", "outputs", "agent_visible"} {
		if _, present := desc[required]; !present {
			t.Fatalf("compact discovery missing %q", required)
		}
	}
	if desc["agent_visible"] != true {
		t.Fatalf("agent_visible = %v, want true", desc["agent_visible"])
	}

	// Hidden ≡ missing: identical bounded 404, existence never disclosed.
	recHidden := e.do(t, http.MethodGet, "/api/v1/instructions/discovery/alpha-secret", i3Addr, sess, "", "")
	recMissing := e.do(t, http.MethodGet, "/api/v1/instructions/discovery/no-such-name", i3Addr, sess, "", "")
	if recHidden.Code != http.StatusNotFound || recMissing.Code != http.StatusNotFound {
		t.Fatalf("hidden/missing statuses = %d/%d, want 404/404", recHidden.Code, recMissing.Code)
	}
	// Both legs answer with the SAME bounded 404 shape (the name echo is the
	// caller's own input): a hidden Definition is never distinguishable from
	// a missing one — no distinct hidden/forbidden/permission token exists.
	for _, rec := range []*httptest.ResponseRecorder{recHidden, recMissing} {
		body := rec.Body.String()
		if !strings.Contains(body, "instruction not found") {
			t.Fatalf("404 body lacks the not-found token: %s", body)
		}
		for _, leak := range []string{"hidden", "forbidden", "permission", "not_allowed"} {
			if strings.Contains(strings.ToLower(body), leak) {
				t.Fatalf("404 body discloses existence semantics (%q): %s", leak, body)
			}
		}
	}
}

// ── Auth / CSRF on every new surface (owner task §8). ─────────────────────

func TestInstructionsAuthAndCSRF(t *testing.T) {
	e := newInstructionEnv(t)

	// Unauthenticated ⇒ 401 on reads AND mutations.
	for _, tc := range []struct{ method, path, body string }{
		{http.MethodGet, "/api/v1/instructions", ""},
		{http.MethodGet, "/api/v1/blocks", ""},
		{http.MethodPost, "/api/v1/instructions", `{"name":"x","title":"x"}`},
		{http.MethodPost, "/api/v1/instructions/ent-x/runs", ""},
	} {
		rec := e.do(t, tc.method, tc.path, i3Addr, "", "", tc.body)
		if rec.Code != http.StatusUnauthorized {
			t.Fatalf("%s %s unauthenticated status = %d, want 401", tc.method, tc.path, rec.Code)
		}
	}

	sess, csrf := e.loggedIn(t, i3Addr)

	// Session without CSRF ⇒ 403 on mutations; reads stay open (existing
	// convention: read-only endpoints do not require CSRF).
	rec := e.do(t, http.MethodGet, "/api/v1/instructions", i3Addr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("authenticated read status = %d, want 200", rec.Code)
	}
	rec = e.do(t, http.MethodPost, "/api/v1/instructions", i3Addr, sess, "",
		`{"name":"csrf-probe","title":"CSRF","blocks":[{"id":"b1","type":"goalm.input"}]}`)
	if rec.Code != http.StatusForbidden {
		t.Fatalf("create without CSRF status = %d, want 403; body=%s", rec.Code, rec.Body.String())
	}
	id := i3CreateInstruction(t, e, sess, csrf, map[string]any{
		"name": "csrf-run", "title": "CSRF run",
		"blocks": []map[string]any{{"id": "b1", "type": domain.BlockTypeInput}},
	})
	rec = e.do(t, http.MethodPost, "/api/v1/instructions/"+id+"/runs", i3Addr, sess, "", "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("start run without CSRF status = %d, want 403; body=%s", rec.Code, rec.Body.String())
	}
	rec = e.do(t, http.MethodPost, "/api/v1/runs/run-nope/cancel", i3Addr, sess, "", "")
	if rec.Code != http.StatusForbidden {
		t.Fatalf("cancel without CSRF status = %d, want 403", rec.Code)
	}

	// Auth disabled (the existing contract is unchanged): everything open.
	open := newInstructionEnv(t, WithAuthEnabled(false))
	rec = open.do(t, http.MethodGet, "/api/v1/blocks", i3Addr, "", "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("auth-disabled blocks status = %d, want 200", rec.Code)
	}
	openID := i3CreateInstruction(t, open, "", "", map[string]any{
		"name": "open-i3", "title": "Open",
		"blocks": []map[string]any{{"id": "b1", "type": domain.BlockTypeInput}},
	})
	runID := i3StartRun(t, open, "", "", openID, "")
	waitForRunState(t, open, "", "", runID, instructions.RunStateSucceeded)
}

// ── Bounded errors (owner task §8: no oversized bodies, no invalid JSON,
// no arbitrary block types, no internal disclosure). ───────────────────────

func TestInstructionsBoundedErrors(t *testing.T) {
	e := newInstructionEnv(t)
	sess, csrf := e.loggedIn(t, i3Addr)

	// Unknown instruction start ⇒ bounded 404.
	rec := e.do(t, http.MethodPost, "/api/v1/instructions/ent-nope/runs", i3Addr, sess, csrf, "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown start status = %d, want 404", rec.Code)
	}
	var notFound map[string]any
	i3DecodeBody(t, rec.Body.String(), &notFound)
	if notFound["code"] != "not_found" {
		t.Fatalf("unknown start body = %v, want code not_found", notFound)
	}

	// Missing required input ⇒ 400 bad_request with the bounded token.
	instrID := i3CreateInstruction(t, e, sess, csrf, map[string]any{
		"name": "bounded-i3", "title": "Bounded",
		"inputs": []map[string]any{
			{"name": "need", "type": "string", "required": true},
		},
		"blocks": []map[string]any{{"id": "b1", "type": domain.BlockTypeInput}},
	})
	rec = e.do(t, http.MethodPost, "/api/v1/instructions/"+instrID+"/runs", i3Addr, sess, csrf, "")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("missing input status = %d, want 400; body=%s", rec.Code, rec.Body.String())
	}
	var badReq map[string]any
	i3DecodeBody(t, rec.Body.String(), &badReq)
	if badReq["code"] != "bad_request" || !strings.Contains(fmt.Sprint(badReq["error"]), "missing_input") {
		t.Fatalf("missing input body = %v, want bad_request/missing_input", badReq)
	}

	// Invalid JSON ⇒ 400, opaque internals never echoed.
	rec = e.do(t, http.MethodPost, "/api/v1/instructions", i3Addr, sess, csrf, `{"name":`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("invalid JSON status = %d, want 400", rec.Code)
	}
	if !strings.Contains(rec.Body.String(), "invalid request body") {
		t.Fatalf("invalid JSON body = %s", rec.Body.String())
	}

	// Oversized definition write ⇒ 413 (transport bound).
	huge := `{"name":"huge-i3","title":"` + strings.Repeat("a", instructionMaxBodyBytes) + `"}`
	rec = e.do(t, http.MethodPost, "/api/v1/instructions", i3Addr, sess, csrf, huge)
	if rec.Code != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized body status = %d, want 413", rec.Code)
	}

	// Arbitrary block type ⇒ 400, rejected at definition time.
	rec = e.do(t, http.MethodPost, "/api/v1/instructions", i3Addr, sess, csrf,
		`{"name":"evil-i3","title":"Evil","blocks":[{"id":"b1","type":"goalm.evil"}]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("evil block type status = %d, want 400; body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "unknown_block_type") {
		t.Fatalf("evil block type body = %s, want unknown_block_type", rec.Body.String())
	}

	// Unknown run id ⇒ bounded 404 run_not_found.
	rec = e.do(t, http.MethodGet, "/api/v1/runs/run-nope", i3Addr, sess, "", "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown run status = %d, want 404", rec.Code)
	}
	var runNF map[string]any
	i3DecodeBody(t, rec.Body.String(), &runNF)
	if !strings.Contains(fmt.Sprint(runNF["error"]), "run_not_found") {
		t.Fatalf("unknown run body = %v, want run_not_found", runNF)
	}
}

// ── Runs history + identifier-only run audit (owner task §7/§9). ──────────

func TestInstructionsRunHistoryAndAudit(t *testing.T) {
	e := newInstructionEnv(t,
		WithSystemProvider(&fakeSystemProvider{report: okSystemReport()}),
		WithGpuProvider(&fakeGpuProvider{report: i3GPUUnavailable()}),
	)
	sess, csrf := e.loggedIn(t, i3Addr)

	instrID := i3CreateInstruction(t, e, sess, csrf, map[string]any{
		"name": "hist-i3", "title": "History",
		"blocks": []map[string]any{{"id": "b1", "type": domain.BlockTypeInput}},
	})

	var runIDs []string
	for i := 0; i < 2; i++ {
		runIDs = append(runIDs, i3StartRun(t, e, sess, csrf, instrID, ""))
		waitForRunState(t, e, sess, csrf, runIDs[i], instructions.RunStateSucceeded)
	}

	// Active list is empty once both runs settled.
	rec := e.do(t, http.MethodGet, "/api/v1/runs", i3Addr, sess, "", "")
	var active []any
	i3DecodeBody(t, rec.Body.String(), &active)
	if len(active) != 0 {
		t.Fatalf("active runs = %d, want 0 after settle", len(active))
	}

	// Recent history: bounded, newest first.
	rec = e.do(t, http.MethodGet, "/api/v1/runs/recent", i3Addr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("recent status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var recent []map[string]any
	i3DecodeBody(t, rec.Body.String(), &recent)
	if len(recent) != 2 {
		t.Fatalf("recent = %d, want 2", len(recent))
	}
	if recent[0]["run_id"] != runIDs[1] || recent[1]["run_id"] != runIDs[0] {
		t.Fatalf("recent order = [%v %v], want newest first [%s %s]",
			recent[0]["run_id"], recent[1]["run_id"], runIDs[1], runIDs[0])
	}

	// The archived record is still fetchable by id.
	rec = e.do(t, http.MethodGet, "/api/v1/runs/"+runIDs[0], i3Addr, sess, "", "")
	var archived map[string]any
	i3DecodeBody(t, rec.Body.String(), &archived)
	if archived["state"] != instructions.RunStateSucceeded || archived["instruction_id"] != instrID {
		t.Fatalf("archived record = %v", archived)
	}

	// Run audit is identifier-only: exactly run_id/instruction_id/revision,
	// no inputs, no results, no secrets.
	events := e.query(t, 100, 0, audit.EventInstructionRun)
	if len(events) != 2 {
		t.Fatalf("instruction.run events = %d, want 2", len(events))
	}
	for _, ev := range events {
		if len(ev.Detail) != 3 {
			t.Fatalf("run audit detail = %v, want exactly 3 identifier keys", ev.Detail)
		}
		for k := range ev.Detail {
			switch k {
			case "run_id", "instruction_id", "revision":
			default:
				t.Fatalf("unexpected run audit detail key %q", k)
			}
		}
	}
	raw := e.auditRaw(t)
	if strings.Contains(raw, "History") && strings.Contains(raw, `"result"`) {
		t.Fatal("audit file carries run payloads")
	}
}

// ── I-6 evidence legs (Stage 0 gap probe, G3/G4/G5) ────────────────────────
//
// These tests strengthen the proof of already-correct behaviour through the
// REAL HTTP handler stack, the REAL CommandService and the REAL engine. None
// of them is expected to fail and none changes production code.

// literalOutputDefinition is the smallest Definition that runs: one output
// block echoing a literal, with the matching output contract.
func literalOutputDefinition(name, title, value string) map[string]any {
	return map[string]any{
		"name":  name,
		"title": title,
		"output": []map[string]any{
			{"name": "label", "type": "string"},
		},
		"blocks": []map[string]any{
			{"id": "out1", "type": domain.BlockTypeOutput, "config": map[string]any{
				"fields": []map[string]any{{"name": "label", "source": value}},
			}},
		},
		"edges":         []map[string]any{},
		"agent_visible": false,
	}
}

// TestInstructionsHiddenDefinitionStaysExecutable pins the other side of the
// ratified contract (ADR 029 clarification E: agent_visible governs discovery
// visibility ONLY, never the right to execute). A hidden Definition stays
// fully executable through the administrative surface for an authorized
// subject, while BOTH discovery legs keep answering it identically to a
// missing one — the visibility contract is preserved, not weakened.
func TestInstructionsHiddenDefinitionStaysExecutable(t *testing.T) {
	e := newInstructionEnv(t)
	sess, csrf := e.loggedIn(t, i3Addr)

	// The fixture name deliberately contains NONE of the existence-semantics
	// tokens scanned for below. The ratified contract echoes the CALLER'S OWN
	// INPUT in the bounded 404 ("instruction not found: <name>"), so a name
	// that itself contained "hidden" would trip the leak scan without the
	// product disclosing anything — a fixture defect, never a weakened check.
	instrID := i3CreateInstruction(t, e, sess, csrf,
		literalOutputDefinition("i6-concealed", "I-6 concealed definition", "concealed-but-runnable"))

	// Side 1 — hiddenness withholds nothing from an authorized subject.
	runID := i3StartRun(t, e, sess, csrf, instrID, "")
	run := waitForRunState(t, e, sess, csrf, runID, instructions.RunStateSucceeded)
	result, _ := run["result"].(map[string]any)
	if result == nil || result["label"] != "concealed-but-runnable" {
		t.Fatalf("a hidden Definition must still execute and return its result: %v", run["result"])
	}

	// Side 2 — the discovery list never exposes it.
	recList := e.do(t, http.MethodGet, "/api/v1/instructions/discovery", i3Addr, sess, "", "")
	if recList.Code != http.StatusOK {
		t.Fatalf("discovery list status = %d; body=%s", recList.Code, recList.Body.String())
	}
	if strings.Contains(recList.Body.String(), "i6-concealed") {
		t.Fatal("the discovery list exposes a hidden instruction")
	}

	// Side 3 — hidden ≡ missing on the describe leg: the SAME bounded 404
	// shape, with no existence semantics disclosed.
	recHidden := e.do(t, http.MethodGet, "/api/v1/instructions/discovery/i6-concealed", i3Addr, sess, "", "")
	recMissing := e.do(t, http.MethodGet, "/api/v1/instructions/discovery/no-such-name", i3Addr, sess, "", "")
	if recHidden.Code != http.StatusNotFound || recMissing.Code != http.StatusNotFound {
		t.Fatalf("hidden/missing statuses = %d/%d, want 404/404", recHidden.Code, recMissing.Code)
	}
	for _, rec := range []*httptest.ResponseRecorder{recHidden, recMissing} {
		body := rec.Body.String()
		if !strings.Contains(body, "instruction not found") {
			t.Fatalf("404 body lacks the not-found token: %s", body)
		}
		for _, leak := range []string{"hidden", "forbidden", "permission", "not_allowed"} {
			if strings.Contains(strings.ToLower(body), leak) {
				t.Fatalf("404 body discloses existence semantics (%q): %s", leak, body)
			}
		}
	}

	// Side 4 — the administrative fetch still serves the hidden Definition in
	// full: visibility is a discovery filter, never an access control.
	recAdmin := e.do(t, http.MethodGet, "/api/v1/instructions/"+instrID, i3Addr, sess, "", "")
	if recAdmin.Code != http.StatusOK {
		t.Fatalf("administrative fetch of a hidden Definition = %d; body=%s", recAdmin.Code, recAdmin.Body.String())
	}
	var stored map[string]any
	i3DecodeBody(t, recAdmin.Body.String(), &stored)
	if stored["agent_visible"] != false {
		t.Fatalf("agent_visible = %v, want false", stored["agent_visible"])
	}
}

// TestInstructionsUpdateThenRunExecutesTheStoredRevision pins the G4 leg: the
// Definition stored through PUT is what a later run executes. The run must
// carry the UPDATED graph, the UPDATED revision, and an audit event naming the
// revision that actually executed — proving the Definition is read from the
// store at admission and that no stale copy is cached.
func TestInstructionsUpdateThenRunExecutesTheStoredRevision(t *testing.T) {
	e := newInstructionEnv(t)
	sess, csrf := e.loggedIn(t, i3Addr)

	instrID := i3CreateInstruction(t, e, sess, csrf,
		literalOutputDefinition("i6-update-run", "I-6 rev1", "rev1-value"))

	// PUT a semantic replacement: a different output value and title.
	updated := literalOutputDefinition("i6-update-run", "I-6 rev2", "rev2-value")
	rec := e.do(t, http.MethodPut, "/api/v1/instructions/"+instrID, i3Addr, sess, csrf, mustJSON(updated))
	if rec.Code != http.StatusOK {
		t.Fatalf("PUT status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var after map[string]any
	i3DecodeBody(t, rec.Body.String(), &after)
	if after["revision"] != float64(2) {
		t.Fatalf("revision after PUT = %v, want 2", after["revision"])
	}
	if after["title"] != "I-6 rev2" {
		t.Fatalf("title after PUT = %v, want I-6 rev2", after["title"])
	}

	// Run the STORED Definition and require the updated one to execute.
	runID := i3StartRun(t, e, sess, csrf, instrID, "")
	run := waitForRunState(t, e, sess, csrf, runID, instructions.RunStateSucceeded)

	if run["revision"] != float64(2) {
		t.Fatalf("run revision = %v, want the updated revision 2", run["revision"])
	}
	if run["instruction_id"] != instrID {
		t.Fatalf("run instruction_id = %v, want %v", run["instruction_id"], instrID)
	}
	result, _ := run["result"].(map[string]any)
	if result == nil {
		t.Fatalf("the updated run carries no structured result: %v", run)
	}
	if result["label"] != "rev2-value" {
		t.Fatalf("the run executed a STALE Definition: result.label = %v, want rev2-value", result["label"])
	}

	// The executed revision is the one the audit records.
	runs := e.query(t, 100, 0, audit.EventInstructionRun)
	if len(runs) != 1 {
		t.Fatalf("instruction.run events = %d, want 1", len(runs))
	}
	if runs[0].Detail["revision"] != "2" {
		t.Fatalf("instruction.run revision = %q, want 2", runs[0].Detail["revision"])
	}
	// The update itself is audited, and the title never reaches the audit file.
	updates := e.query(t, 100, 0, audit.EventInstructionUpdate)
	if len(updates) != 1 || updates[0].Detail["id"] != instrID {
		t.Fatalf("instruction.update audit malformed: %+v", updates)
	}
}

// TestInstructionsTargetMissingFullPath pins the G5 leg end to end through the
// REAL CommandService: a COMMAND dispatch against a target that does not exist
// yields the bounded target_missing token at every layer — the delegate
// outcome, the engine's failed step, the failed run and the wire record — and
// never a success claim.
func TestInstructionsTargetMissingFullPath(t *testing.T) {
	e := newInstructionEnv(t)
	sess, csrf := e.loggedIn(t, i3Addr)

	const gone = "m-i6-never-existed"
	instrID := i3CreateInstruction(t, e, sess, csrf, map[string]any{
		"name":  "i6-target-missing",
		"title": "I-6 target missing",
		"output": []map[string]any{
			{"name": "label", "type": "string"},
		},
		"blocks": []map[string]any{
			{"id": "cmd1", "type": domain.BlockTypeCommandDispatch, "config": map[string]any{
				"command": "model.stop", "target_id": gone,
			}},
			{"id": "out1", "type": domain.BlockTypeOutput, "config": map[string]any{
				"fields": []map[string]any{{"name": "label", "source": "should-never-run"}},
			}},
		},
		"edges":         []map[string]any{{"from": "cmd1", "to": "out1"}},
		"agent_visible": false,
	})

	runID := i3StartRun(t, e, sess, csrf, instrID, "")
	run := waitForRunState(t, e, sess, csrf, runID, instructions.RunStateFailed)

	// The run is failed with the bounded token, never a success.
	if run["error"] != "target_missing" {
		t.Fatalf("run error = %v, want the bounded target_missing token", run["error"])
	}
	if v, ok := run["result"]; ok && v != nil {
		t.Fatalf("a failed run must carry no structured result: %v", v)
	}

	// The failed step carries the same bounded reason.
	steps := stepsByBlock(run)
	st, ok := steps["cmd1"]
	if !ok {
		t.Fatalf("run has no cmd1 step: %v", run["steps"])
	}
	if st["state"] != instructions.StepStateFailed {
		t.Fatalf("cmd1 state = %v, want failed", st["state"])
	}
	if st["error"] != "target_missing" {
		t.Fatalf("cmd1 error = %v, want target_missing", st["error"])
	}
	// The downstream block produced no success.
	for id, s := range steps {
		if s["state"] == instructions.StepStateSucceeded {
			t.Fatalf("a target_missing run must not record a succeeded step (%s): %v", id, steps)
		}
	}
	// The run settled and released its admission slot.
	if active := e.do(t, http.MethodGet, "/api/v1/runs", i3Addr, sess, "", ""); active.Code != http.StatusOK {
		t.Fatalf("GET /runs status = %d", active.Code)
	} else if strings.Contains(active.Body.String(), runID) {
		t.Fatalf("a settled run must not stay active: %s", active.Body.String())
	}
}
