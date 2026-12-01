package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/dsdred/goal/internal/application"
	"github.com/dsdred/goal/internal/process"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
	"github.com/dsdred/goal/internal/webui/security"
	fakeruntime "github.com/dsdred/goal/testdata/fake-runtime/testutil"
)

// ─── I-4 saved-command REST API (ADR 028 D-9/D-10/D-11) ───
//
// These tests run the saved-command CRUD + execute surface through the FULL
// authenticated router (newAuditEnv): real audit logger, session store and CSRF,
// so the request-bound audit, auth/CSRF boundary and the direct-adapter execute
// reuse are exercised exactly as production wires them.

const cmdAddr = "10.9.8.7:4444"

// cmdBody builds the create / edit body for the saved-command endpoints.
func cmdBody(name, targetType, action, targetID string) string {
	return fmt.Sprintf(`{"name":%q,"target_type":%q,"action":%q,"target_id":%q}`, name, targetType, action, targetID)
}

// postCommand posts a create to the saved-command endpoint and returns the status
// and raw body.
func postCommand(t *testing.T, e *auditEnv, addr, sess, csrf, body string) (int, string) {
	t.Helper()
	rec := e.do(t, http.MethodPost, "/api/v1/commands", addr, sess, csrf, body)
	return rec.Code, rec.Body.String()
}

// cmdID extracts the id field of a CommandResponse from a create/update body.
func cmdID(t *testing.T, body string) string {
	t.Helper()
	var cr CommandResponse
	if err := json.Unmarshal([]byte(body), &cr); err != nil {
		t.Fatalf("decode CommandResponse: %v (body=%s)", err, body)
	}
	return cr.ID
}

// fetchCommand gets one saved command through the API.
func fetchCommand(t *testing.T, e *auditEnv, addr, sess, csrf, id string) (int, string) {
	t.Helper()
	rec := e.do(t, http.MethodGet, "/api/v1/commands/"+id, addr, sess, csrf, "")
	return rec.Code, rec.Body.String()
}

// TestCommandsCRUD_CreateGetListUpdateDelete is category A: the CRUD contract.
func TestCommandsCRUD_CreateGetListUpdateDelete(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm")

	code, body := postCommand(t, e, cmdAddr, sess, csrf, cmdBody("c1", "model", "start", "cm"))
	if code != http.StatusCreated {
		t.Fatalf("create status = %d, want 201; body=%s", code, body)
	}
	var created CommandResponse
	if err := json.Unmarshal([]byte(body), &created); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	if created.ID == "" || created.Name != "c1" || created.TargetType != "model" ||
		created.Action != "start" || created.TargetID != "cm" {
		t.Fatalf("create response = %+v", created)
	}
	if created.TargetName != "cm-model" || created.TargetMissing {
		t.Fatalf("target resolution = name %q missing %v, want cm-model/false", created.TargetName, created.TargetMissing)
	}
	if created.CreatedAt == "" || created.UpdatedAt == "" {
		t.Fatalf("timestamps not set: %+v", created)
	}
	origCreatedAt := created.CreatedAt

	// List returns a bare array with the live-resolved target name.
	rec := e.do(t, http.MethodGet, "/api/v1/commands", cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var list []CommandResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatalf("decode list (must be a bare array): %v", err)
	}
	if len(list) != 1 || list[0].ID != created.ID || list[0].TargetName != "cm-model" {
		t.Fatalf("list = %+v", list)
	}

	// Get by id.
	code, body = fetchCommand(t, e, cmdAddr, sess, csrf, created.ID)
	if code != http.StatusOK {
		t.Fatalf("get status = %d; body=%s", code, body)
	}
	var got CommandResponse
	_ = json.Unmarshal([]byte(body), &got)
	if got.ID != created.ID || got.Name != "c1" {
		t.Fatalf("get = %+v", got)
	}

	// Get an unknown id → 404 not_found.
	code, body = fetchCommand(t, e, cmdAddr, sess, csrf, "nope")
	if code != http.StatusNotFound {
		t.Fatalf("get unknown status = %d, want 404; body=%s", code, body)
	}
	var errBody map[string]string
	_ = json.Unmarshal([]byte(body), &errBody)
	if errBody["code"] != "not_found" {
		t.Fatalf("get unknown code = %q, want not_found", errBody["code"])
	}

	// Update (name-only) preserves the identity and created_at.
	rec = e.do(t, http.MethodPut, "/api/v1/commands/"+created.ID, cmdAddr, sess, csrf, cmdBody("c1-renamed", "model", "start", "cm"))
	if rec.Code != http.StatusOK {
		t.Fatalf("update status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var updated CommandResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &updated)
	if updated.Name != "c1-renamed" || updated.CreatedAt != origCreatedAt {
		t.Fatalf("update = %+v, want name c1-renamed and preserved created_at %q", updated, origCreatedAt)
	}

	// Update an unknown id → 404.
	rec = e.do(t, http.MethodPut, "/api/v1/commands/nope", cmdAddr, sess, csrf, cmdBody("x", "model", "start", "cm"))
	if rec.Code != http.StatusNotFound {
		t.Fatalf("update unknown status = %d, want 404; body=%s", rec.Code, rec.Body.String())
	}

	// Delete → 200 {"status":"deleted"}; the command is gone.
	rec = e.do(t, http.MethodDelete, "/api/v1/commands/"+created.ID, cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var delBody map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &delBody)
	if delBody["status"] != "deleted" {
		t.Fatalf("delete body = %v, want status=deleted", delBody)
	}
	if code, _ = fetchCommand(t, e, cmdAddr, sess, csrf, created.ID); code != http.StatusNotFound {
		t.Fatalf("get after delete status = %d, want 404", code)
	}

	// Delete an unknown id → 404.
	rec = e.do(t, http.MethodDelete, "/api/v1/commands/nope", cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("delete unknown status = %d, want 404; body=%s", rec.Code, rec.Body.String())
	}
}

// TestCommandsCRUD_CreateValidation pins the D-6 closed set on create: a
// missing name, a target_type outside {model,pipeline}, an action outside
// {start,stop,restart}, a target that does not exist, and invalid JSON are each
// a bounded 400 bad_request.
func TestCommandsCRUD_CreateValidation(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm")

	cases := []struct {
		name string
		body string
	}{
		{"missing name", `{"target_type":"model","action":"start","target_id":"cm"}`},
		{"invalid target_type", cmdBody("x", "instance", "stop", "cm")},
		{"invalid action", cmdBody("x", "model", "explode", "cm")},
		{"missing target", cmdBody("x", "model", "start", "ghost")},
	}
	for _, tc := range cases {
		code, body := postCommand(t, e, cmdAddr, sess, csrf, tc.body)
		if code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400; body=%s", tc.name, code, body)
		}
		var errBody map[string]string
		_ = json.Unmarshal([]byte(body), &errBody)
		if errBody["code"] != "bad_request" {
			t.Fatalf("%s: code = %q, want bad_request", tc.name, errBody["code"])
		}
	}

	// Invalid JSON follows the codebase-wide convention: 400 + flat error, no code.
	if code, body := postCommand(t, e, cmdAddr, sess, csrf, `{`); code != http.StatusBadRequest {
		t.Fatalf("invalid json: status = %d, want 400; body=%s", code, body)
	}
}

// TestCommandsCRUD_TargetResolutionDynamic is category B: the target display is
// resolved from live repository state, never persisted. A rename is reflected on
// the next read; a deletion yields target_missing:true with an empty target_name
// but the stable target_id retained (no name-based rebinding); a name-only edit on
// a now-missing target still succeeds (D-6/D-7); and the missing-target command is
// deletable.
func TestCommandsCRUD_TargetResolutionDynamic(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-res")

	code, body := postCommand(t, e, cmdAddr, sess, csrf, cmdBody("c", "model", "start", "cm-res"))
	if code != http.StatusCreated {
		t.Fatalf("create status = %d; body=%s", code, body)
	}
	id := cmdID(t, body)

	// Rename the model → the next read reflects the new name (not persisted).
	m, err := e.repo.GetModel("cm-res")
	if err != nil {
		t.Fatalf("GetModel: %v", err)
	}
	m.Name = "cm-res-renamed"
	if err := e.repo.UpdateModel(m); err != nil {
		t.Fatalf("UpdateModel: %v", err)
	}
	_, body = fetchCommand(t, e, cmdAddr, sess, csrf, id)
	var afterRename CommandResponse
	_ = json.Unmarshal([]byte(body), &afterRename)
	if afterRename.TargetName != "cm-res-renamed" || afterRename.TargetMissing {
		t.Fatalf("after rename = name %q missing %v, want cm-res-renamed/false", afterRename.TargetName, afterRename.TargetMissing)
	}

	// Delete the target → missing:true, empty name, target_id retained.
	if err := e.repo.DeleteModel("cm-res"); err != nil {
		t.Fatalf("DeleteModel: %v", err)
	}
	_, body = fetchCommand(t, e, cmdAddr, sess, csrf, id)
	var afterDelete CommandResponse
	_ = json.Unmarshal([]byte(body), &afterDelete)
	if !afterDelete.TargetMissing || afterDelete.TargetName != "" || afterDelete.TargetID != "cm-res" {
		t.Fatalf("after delete = %+v, want missing true, empty name, target_id cm-res", afterDelete)
	}

	// A name-only edit on a missing-target command succeeds (no repair required).
	rec := e.do(t, http.MethodPut, "/api/v1/commands/"+id, cmdAddr, sess, csrf, cmdBody("c-renamed", "model", "start", "cm-res"))
	if rec.Code != http.StatusOK {
		t.Fatalf("name-only update on missing target status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	// The missing-target command is deletable (D-7).
	rec = e.do(t, http.MethodDelete, "/api/v1/commands/"+id, cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("delete missing-target command status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
}

// TestCommandsCRUD_PipelineTargetResolution pins category B on the pipeline half:
// the target name resolves to the pipeline's live name and a deletion flips
// target_missing while retaining the stable target_id.
func TestCommandsCRUD_PipelineTargetResolution(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-pipe")
	if err := e.repo.CreatePipeline(&storage.PipelineEntry{
		ID: "pipe-res", Name: "Pipe Res", Models: []storage.PipelineModel{{ModelID: "cm-pipe"}},
	}); err != nil {
		t.Fatalf("CreatePipeline: %v", err)
	}

	code, body := postCommand(t, e, cmdAddr, sess, csrf, cmdBody("c", "pipeline", "start", "pipe-res"))
	if code != http.StatusCreated {
		t.Fatalf("create status = %d; body=%s", code, body)
	}
	var created CommandResponse
	_ = json.Unmarshal([]byte(body), &created)
	if created.TargetName != "Pipe Res" || created.TargetMissing {
		t.Fatalf("pipeline target resolution = name %q missing %v, want Pipe Res/false", created.TargetName, created.TargetMissing)
	}

	if err := e.repo.DeletePipeline("pipe-res"); err != nil {
		t.Fatalf("DeletePipeline: %v", err)
	}
	_, body = fetchCommand(t, e, cmdAddr, sess, csrf, created.ID)
	var after CommandResponse
	_ = json.Unmarshal([]byte(body), &after)
	if !after.TargetMissing || after.TargetName != "" || after.TargetID != "pipe-res" {
		t.Fatalf("after delete = %+v, want missing true, empty name, target_id pipe-res", after)
	}
}

// TestCommandsCRUD_ExecuteAllSixCombos is category C: every one of the six saved
// (target_type, action) combos is actually executed through the SAVED execute
// endpoint (POST /api/v1/commands/{id}/execute), not merely the direct Dispatch
// core, and each returns the same body its direct / per-object twin returns.
func TestCommandsCRUD_ExecuteAllSixCombos(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-exec")
	if err := e.repo.CreatePipeline(&storage.PipelineEntry{
		ID: "pipe-exec", Name: "Pipe Exec", Models: []storage.PipelineModel{{ModelID: "cm-exec"}},
	}); err != nil {
		t.Fatalf("CreatePipeline: %v", err)
	}
	t.Cleanup(func() {
		e.do(t, http.MethodPost, "/api/v1/pipelines/pipe-exec/stop", cmdAddr, sess, csrf, "")
	})

	execute := func(commandID string) *httptest.ResponseRecorder {
		return e.do(t, http.MethodPost, "/api/v1/commands/"+commandID+"/execute", cmdAddr, sess, csrf, "")
	}
	mk := func(targetType, action, targetID string) string {
		code, body := postCommand(t, e, cmdAddr, sess, csrf, cmdBody("c-"+targetType+"-"+action, targetType, action, targetID))
		if code != http.StatusCreated {
			t.Fatalf("create %s.%s: %d %s", targetType, action, code, body)
		}
		return cmdID(t, body)
	}

	// model.start → instance entry (model_id, environment nulled).
	rec := execute(mk("model", "start", "cm-exec"))
	if rec.Code != http.StatusOK {
		t.Fatalf("model.start status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var inst map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &inst); err != nil || inst["model_id"] != "cm-exec" {
		t.Fatalf("model.start body = %s, want model_id cm-exec", rec.Body.String())
	}
	if iid, ok := inst["id"].(string); ok && iid != "" {
		iid := iid
		t.Cleanup(func() { _ = e.do(t, http.MethodPost, "/api/v1/instances/"+iid+"/stop", cmdAddr, sess, csrf, "") })
	}

	// model.stop → {"status":"stopped"}.
	rec = execute(mk("model", "stop", "cm-exec"))
	if rec.Code != http.StatusOK {
		t.Fatalf("model.stop status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var stopBody map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &stopBody)
	if stopBody["status"] != "stopped" {
		t.Fatalf("model.stop body = %v, want status=stopped", stopBody)
	}

	// model.restart → {"status":"restarted"}.
	rec = execute(mk("model", "restart", "cm-exec"))
	if rec.Code != http.StatusOK {
		t.Fatalf("model.restart status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var restartBody map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &restartBody)
	if restartBody["status"] != "restarted" {
		t.Fatalf("model.restart body = %v, want status=restarted", restartBody)
	}

	// pipeline.start → aggregate with a started row.
	rec = execute(mk("pipeline", "start", "pipe-exec"))
	if rec.Code != http.StatusOK {
		t.Fatalf("pipeline.start status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var ps struct {
		PipelineID string `json:"pipeline_id"`
		Results    []struct {
			Status string `json:"status"`
		} `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &ps); err != nil || ps.PipelineID != "pipe-exec" || len(ps.Results) != 1 || ps.Results[0].Status != "started" {
		t.Fatalf("pipeline.start = %s", rec.Body.String())
	}

	// pipeline.stop → aggregate with a stopped row.
	rec = execute(mk("pipeline", "stop", "pipe-exec"))
	if rec.Code != http.StatusOK {
		t.Fatalf("pipeline.stop status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var ps2 struct {
		Results []struct {
			Status string `json:"status"`
		} `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &ps2); err != nil || len(ps2.Results) != 1 || ps2.Results[0].Status != "stopped" {
		t.Fatalf("pipeline.stop = %s", rec.Body.String())
	}

	// pipeline.restart → one stop row + one started row.
	rec = execute(mk("pipeline", "restart", "pipe-exec"))
	if rec.Code != http.StatusOK {
		t.Fatalf("pipeline.restart status = %d; body=%s", rec.Code, rec.Body.String())
	}
	var ps3 struct {
		StopResults  []any `json:"stop_results"`
		StartResults []struct {
			Status string `json:"status"`
		} `json:"start_results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &ps3); err != nil || len(ps3.StopResults) != 1 || len(ps3.StartResults) != 1 || ps3.StartResults[0].Status != "started" {
		t.Fatalf("pipeline.restart = %s", rec.Body.String())
	}
}

// TestCommandsCRUD_ExecuteMissingCommand pins category C: executing an
// unknown command id is a bounded 404 not_found.
func TestCommandsCRUD_ExecuteMissingCommand(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)

	rec := e.do(t, http.MethodPost, "/api/v1/commands/nope/execute", cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("execute missing status = %d, want 404; body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &errBody)
	if errBody["code"] != "not_found" {
		t.Fatalf("execute missing code = %q, want not_found", errBody["code"])
	}
}

// TestCommandsCRUD_ExecuteMissingTarget pins category C: a saved command whose
// target has since been deleted is a bounded 404 not_found ("target not found") —
// the ADR 024 not_found result preserved by ExecuteSavedCommand, and no
// name-based rebinding is attempted.
func TestCommandsCRUD_ExecuteMissingTarget(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-mt")

	code, body := postCommand(t, e, cmdAddr, sess, csrf, cmdBody("c", "model", "start", "cm-mt"))
	if code != http.StatusCreated {
		t.Fatalf("create status = %d; body=%s", code, body)
	}
	id := cmdID(t, body)
	if err := e.repo.DeleteModel("cm-mt"); err != nil {
		t.Fatalf("DeleteModel: %v", err)
	}

	rec := e.do(t, http.MethodPost, "/api/v1/commands/"+id+"/execute", cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusNotFound {
		t.Fatalf("execute missing-target status = %d, want 404; body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &errBody)
	if errBody["code"] != "not_found" {
		t.Fatalf("execute missing-target code = %q, want not_found", errBody["code"])
	}
}

// TestCommandsCRUD_ExecuteInvalidPersistedDefinition pins the D-2 guard at the
// HTTP layer: a hand-written definition whose target_type is outside the closed
// saved set (here "instance") cannot be executed through a saved command — the
// token is rejected as unknown_command (400) and is never dispatched, while the
// shared direct dispatcher still serves instance.* for direct commands.
func TestCommandsCRUD_ExecuteInvalidPersistedDefinition(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-bad")

	if err := e.repo.CreateCommand(&storage.CommandEntry{
		ID: "cmd-bad", Name: "bad", TargetType: "instance", Action: "stop", TargetID: "ghost",
	}); err != nil {
		t.Fatalf("CreateCommand: %v", err)
	}

	rec := e.do(t, http.MethodPost, "/api/v1/commands/cmd-bad/execute", cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("execute invalid-definition status = %d, want 400; body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &errBody)
	if errBody["code"] != "unknown_command" {
		t.Fatalf("execute invalid-definition code = %q, want unknown_command", errBody["code"])
	}
}

// newCommandNoAuthRouter builds the full command router with authentication
// DISABLED, to prove the shared requireAuth/requireAuthCSRF wrappers are preserved
// (the routes unwrap when auth is off).
func newCommandNoAuthRouter(t *testing.T) (http.Handler, storage.Repository) {
	t.Helper()
	repo, err := storage.NewJSONRepository(filepath.Join(t.TempDir(), "repo.json"))
	if err != nil {
		t.Fatalf("create repository: %v", err)
	}
	sup := process.NewSupervisor(repo)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = sup.Shutdown(ctx)
	})
	router := NewRouteRegistry(
		application.NewInstanceService(sup, repo),
		application.NewRuntimeService(repo),
		application.NewModelService(repo),
		application.NewPipelineService(sup, repo),
		sup,
		repo,
		security.NewCSRF(),
		security.NewSessionStore(),
		security.NewPasswordStore(),
		WithAuthEnabled(false),
	).Build()
	return router, repo
}

// TestCommandsCRUD_AuthAndCSRF is category D: unauthenticated reads and mutations
// are 401; an authenticated read needs no CSRF token; an authenticated mutation
// without a CSRF token is 403; and an authenticated mutation WITH the token
// succeeds.
func TestCommandsCRUD_AuthAndCSRF(t *testing.T) {
	e := newAuditEnv(t, 0)
	e.seedGracefulModel(t, "cm-auth")

	// Unauthenticated read → 401.
	rec := e.do(t, http.MethodGet, "/api/v1/commands", cmdAddr, "", "", "")
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth list status = %d, want 401; body=%s", rec.Code, rec.Body.String())
	}
	// Unauthenticated mutation → 401.
	rec = e.do(t, http.MethodPost, "/api/v1/commands", cmdAddr, "", "", cmdBody("c", "model", "start", "cm-auth"))
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("unauth create status = %d, want 401; body=%s", rec.Code, rec.Body.String())
	}

	sess, csrf := e.loggedIn(t, cmdAddr)

	// Authenticated read WITHOUT CSRF → 200 (reads are requireAuth only).
	rec = e.do(t, http.MethodGet, "/api/v1/commands", cmdAddr, sess, "", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("authed read without CSRF status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}

	// Authenticated mutation WITHOUT CSRF → 403.
	rec = e.do(t, http.MethodPost, "/api/v1/commands", cmdAddr, sess, "", cmdBody("c", "model", "start", "cm-auth"))
	if rec.Code != http.StatusForbidden {
		t.Fatalf("create without CSRF status = %d, want 403; body=%s", rec.Code, rec.Body.String())
	}

	// Authenticated mutation WITH CSRF → 201.
	rec = e.do(t, http.MethodPost, "/api/v1/commands", cmdAddr, sess, csrf, cmdBody("c", "model", "start", "cm-auth"))
	if rec.Code != http.StatusCreated {
		t.Fatalf("create with CSRF status = %d, want 201; body=%s", rec.Code, rec.Body.String())
	}
}

// TestCommandsCRUD_AuthDisabled is category D: with authentication disabled the
// command routes are reachable with no session and no CSRF token (the shared
// requireAuth/requireAuthCSRF wrappers return the handler unchanged).
func TestCommandsCRUD_AuthDisabled(t *testing.T) {
	router, repo := newCommandNoAuthRouter(t)
	if err := repo.CreateModel(&storage.ModelEntry{ID: "nm", Name: "nm-model", RuntimeID: "nm-rt"}); err != nil {
		t.Fatalf("CreateModel: %v", err)
	}

	req := httptest.NewRequest(http.MethodPost, "/api/v1/commands", strings.NewReader(cmdBody("c", "model", "start", "nm")))
	req.Header.Set("Content-Type", "application/json")
	req.RemoteAddr = cmdAddr
	w := httptest.NewRecorder()
	router.ServeHTTP(w, req)
	if w.Code != http.StatusCreated {
		t.Fatalf("auth-disabled create status = %d, want 201; body=%s", w.Code, w.Body.String())
	}

	w = httptest.NewRecorder()
	router.ServeHTTP(w, httptest.NewRequest(http.MethodGet, "/api/v1/commands", nil))
	if w.Code != http.StatusOK {
		t.Fatalf("auth-disabled list status = %d, want 200; body=%s", w.Code, w.Body.String())
	}
}

// TestCommandsCRUD_AuditCRUD is category E: the command.* CRUD audit is emitted at
// the adapter, request-bound (actual actor + request IP), success-only and
// identifier-only. A create carries the new id (never the name or target value);
// a name-only update carries the changed-field NAME (never the value) and only for
// the field that changed; a no-op update emits nothing; a delete carries the id;
// and a FAILED create emits no command.create.
func TestCommandsCRUD_AuditCRUD(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-aud")

	code, body := postCommand(t, e, cmdAddr, sess, csrf, cmdBody("c", "model", "start", "cm-aud"))
	if code != http.StatusCreated {
		t.Fatalf("create status = %d; body=%s", code, body)
	}
	id := cmdID(t, body)

	creates := e.query(t, 100, 0, audit.EventCommandCreate)
	if len(creates) != 1 {
		t.Fatalf("command.create events = %d, want 1: %+v", len(creates), creates)
	}
	if creates[0].Detail["id"] != id {
		t.Fatalf("create detail id = %v, want %s", creates[0].Detail["id"], id)
	}
	if creates[0].User != "admin" || creates[0].SourceIP != "10.9.8.7" {
		t.Fatalf("create attribution = user %q ip %q, want admin/10.9.8.7", creates[0].User, creates[0].SourceIP)
	}
	for _, v := range creates[0].Detail {
		if v == "c" || v == "cm-aud" {
			t.Fatalf("command.create detail leaked a value: %v", creates[0].Detail)
		}
	}

	rec := e.do(t, http.MethodPut, "/api/v1/commands/"+id, cmdAddr, sess, csrf, cmdBody("c2", "model", "start", "cm-aud"))
	if rec.Code != http.StatusOK {
		t.Fatalf("update status = %d; body=%s", rec.Code, rec.Body.String())
	}
	updates := e.query(t, 100, 0, audit.EventCommandUpdate)
	if len(updates) != 1 {
		t.Fatalf("command.update events = %d, want 1: %+v", len(updates), updates)
	}
	if updates[0].Detail["id"] != id || updates[0].Detail["name"] != "changed" {
		t.Fatalf("update detail = %v, want id + name=changed", updates[0].Detail)
	}
	if _, has := updates[0].Detail["target_type"]; has {
		t.Fatalf("update detail flagged an unchanged target_type: %v", updates[0].Detail)
	}
	for _, v := range updates[0].Detail {
		if v == "c2" || v == "cm-aud" {
			t.Fatalf("command.update detail leaked a value: %v", updates[0].Detail)
		}
	}

	// A no-op update (nothing changed) emits no command.update event.
	rec = e.do(t, http.MethodPut, "/api/v1/commands/"+id, cmdAddr, sess, csrf, cmdBody("c2", "model", "start", "cm-aud"))
	if rec.Code != http.StatusOK {
		t.Fatalf("no-op update status = %d; body=%s", rec.Code, rec.Body.String())
	}
	if n := len(e.query(t, 100, 0, audit.EventCommandUpdate)); n != 1 {
		t.Fatalf("command.update events after no-op = %d, want still 1", n)
	}

	rec = e.do(t, http.MethodDelete, "/api/v1/commands/"+id, cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d; body=%s", rec.Code, rec.Body.String())
	}
	deletes := e.query(t, 100, 0, audit.EventCommandDelete)
	if len(deletes) != 1 || deletes[0].Detail["id"] != id {
		t.Fatalf("command.delete events = %+v, want 1 with id", deletes)
	}

	// A FAILED create (missing target) emits no command.create (success-only).
	before := len(e.query(t, 100, 0, audit.EventCommandCreate))
	e.do(t, http.MethodPost, "/api/v1/commands", cmdAddr, sess, csrf, cmdBody("bad", "model", "start", "ghost"))
	if after := len(e.query(t, 100, 0, audit.EventCommandCreate)); after != before {
		t.Fatalf("failed create emitted command.create: %d -> %d", before, after)
	}
}

// TestCommandsCRUD_NoCommandExecuteAndLifecyclePreserved is category E: executing a
// saved command emits NO command.execute event (D-11), while the delegated
// pipeline lifecycle audit IS preserved and request-bound (the same pipeline.start
// event the direct surface records).
func TestCommandsCRUD_NoCommandExecuteAndLifecyclePreserved(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-lf")
	if err := e.repo.CreatePipeline(&storage.PipelineEntry{
		ID: "pipe-lf", Name: "Pipe Lf", Models: []storage.PipelineModel{{ModelID: "cm-lf"}},
	}); err != nil {
		t.Fatalf("CreatePipeline: %v", err)
	}
	t.Cleanup(func() { e.do(t, http.MethodPost, "/api/v1/pipelines/pipe-lf/stop", cmdAddr, sess, csrf, "") })

	code, body := postCommand(t, e, cmdAddr, sess, csrf, cmdBody("c", "pipeline", "start", "pipe-lf"))
	if code != http.StatusCreated {
		t.Fatalf("create status = %d; body=%s", code, body)
	}
	id := cmdID(t, body)
	rec := e.do(t, http.MethodPost, "/api/v1/commands/"+id+"/execute", cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("execute status = %d; body=%s", rec.Code, rec.Body.String())
	}

	// Lifecycle preserved: exactly one pipeline.start event, request-bound.
	starts := e.query(t, 100, 0, audit.EventPipelineStart)
	if len(starts) != 1 {
		t.Fatalf("pipeline.start events = %d, want 1: %+v", len(starts), starts)
	}
	if starts[0].Detail["pipeline_id"] != "pipe-lf" || starts[0].User != "admin" || starts[0].SourceIP != "10.9.8.7" {
		t.Fatalf("pipeline.start audit = detail %v user %q ip %q", starts[0].Detail, starts[0].User, starts[0].SourceIP)
	}

	// No command.execute event exists anywhere in the log (D-11).
	for _, ev := range e.query(t, 200, 0, "") {
		if ev.Event == "command.execute" {
			t.Fatalf("a command.execute event was emitted: %+v", ev)
		}
	}
}

// TestCommandsCRUD_ConcurrentAttributionIsolated is category E (3.4): concurrent
// create requests from distinct client addresses must not leak or exchange
// attribution. The shared CommandService holds no per-request actor/IP state — the
// audit is emitted in the adapter from each request — so each command.create
// event carries the src_ip of its OWN request and the session's user.
func TestCommandsCRUD_ConcurrentAttributionIsolated(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-cc")

	const n = 24
	type result struct {
		id   string
		host string
	}
	resCh := make(chan result, n)
	errCh := make(chan error, n)
	start := make(chan struct{})
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		host := fmt.Sprintf("10.1.%d.%d", i/250, i%250)
		addr := host + ":9999"
		wg.Add(1)
		go func(host, addr string) {
			defer wg.Done()
			<-start
			req := httptest.NewRequest(http.MethodPost, "/api/v1/commands", strings.NewReader(cmdBody("c", "model", "start", "cm-cc")))
			req.Header.Set("Content-Type", "application/json")
			req.RemoteAddr = addr
			req.AddCookie(&http.Cookie{Name: "goal_session", Value: sess})
			req.AddCookie(&http.Cookie{Name: "goal_csrf_token", Value: csrf})
			req.Header.Set("X-CSRF-Token", csrf)
			w := httptest.NewRecorder()
			e.router.ServeHTTP(w, req)
			if w.Code != http.StatusCreated {
				errCh <- fmt.Errorf("create from %s: status %d %s", host, w.Code, w.Body.String())
				return
			}
			var cr CommandResponse
			if err := json.Unmarshal(w.Body.Bytes(), &cr); err != nil || cr.ID == "" {
				errCh <- fmt.Errorf("decode create from %s: %v", host, err)
				return
			}
			resCh <- result{id: cr.ID, host: host}
		}(host, addr)
	}
	close(start)
	wg.Wait()
	close(resCh)
	close(errCh)
	for err := range errCh {
		t.Fatal(err)
	}

	want := map[string]string{}
	for r := range resCh {
		want[r.id] = r.host
	}
	if len(want) != n {
		t.Fatalf("created %d distinct commands, want %d", len(want), n)
	}

	creates := e.query(t, 200, 0, audit.EventCommandCreate)
	if len(creates) != n {
		t.Fatalf("command.create events = %d, want %d", len(creates), n)
	}
	for _, ev := range creates {
		id := ev.Detail["id"]
		host, ok := want[id]
		if !ok {
			t.Fatalf("command.create event for unknown id %q", id)
		}
		if ev.SourceIP != host {
			t.Fatalf("attribution leak: id %s src_ip %q, want its own request %q", id, ev.SourceIP, host)
		}
		if ev.User != "admin" {
			t.Fatalf("id %s user %q, want the session user admin", id, ev.User)
		}
	}
}

// TestCommandsCRUD_AuditFailOpen is category E: a command create succeeds even when
// the audit write fails (fail-open, ADR 007 §6) and no command.create is persisted;
// the structured diagnostic names the event but carries no payload.
func TestCommandsCRUD_AuditFailOpen(t *testing.T) {
	var diagBuf bytes.Buffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&diagBuf, nil)))
	t.Cleanup(func() { slog.SetDefault(prev) })

	dataDir := t.TempDir()
	blocker := filepath.Join(dataDir, "blocker")
	if err := os.WriteFile(blocker, []byte("x"), 0o600); err != nil {
		t.Fatalf("write blocker: %v", err)
	}
	logger := audit.New(filepath.Join(blocker, audit.FileName))
	t.Cleanup(func() { _ = logger.Close() })

	repo, err := storage.NewJSONRepository(filepath.Join(dataDir, "repo.json"))
	if err != nil {
		t.Fatalf("create repository: %v", err)
	}
	sup := process.NewSupervisor(repo)
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		_ = sup.Shutdown(ctx)
	})
	passStore := security.NewPasswordStore()
	if err := passStore.SetHash("admin", auditTestOldPasswordHash); err != nil {
		t.Fatalf("set password hash: %v", err)
	}
	if err := repo.CreateRuntime(&storage.RuntimeEntry{ID: "rt", Name: "rt", Executable: fakeruntime.Path(t)}); err != nil {
		t.Fatalf("create runtime: %v", err)
	}
	if err := repo.CreateModel(&storage.ModelEntry{ID: "cm", Name: "cm-model", RuntimeID: "rt"}); err != nil {
		t.Fatalf("create model: %v", err)
	}
	router := NewRouteRegistry(
		application.NewInstanceService(sup, repo),
		application.NewRuntimeService(repo),
		application.NewModelService(repo),
		application.NewPipelineService(sup, repo),
		sup,
		repo,
		security.NewCSRF(),
		security.NewSessionStore(),
		passStore,
		WithAuthEnabled(true),
		WithAuditLogger(logger),
	).Build()

	addr := "10.9.8.7:4444"
	loginReq := httptest.NewRequest(http.MethodPost, "/api/v1/auth/login", strings.NewReader(fmt.Sprintf(`{"username":"admin","password":%q}`, auditTestOldPassword)))
	loginReq.Header.Set("Content-Type", "application/json")
	loginReq.RemoteAddr = addr
	loginRec := httptest.NewRecorder()
	router.ServeHTTP(loginRec, loginReq)
	if loginRec.Code != http.StatusOK {
		t.Fatalf("login status = %d; body=%s", loginRec.Code, loginRec.Body.String())
	}
	var loginOut struct {
		CSRF string `json:"csrf"`
	}
	_ = json.Unmarshal(loginRec.Body.Bytes(), &loginOut)
	var sessCookie string
	for _, c := range loginRec.Result().Cookies() {
		if c.Name == "goal_session" {
			sessCookie = c.Value
		}
	}

	req := httptest.NewRequest(http.MethodPost, "/api/v1/commands", strings.NewReader(cmdBody("c", "model", "start", "cm")))
	req.Header.Set("Content-Type", "application/json")
	req.RemoteAddr = addr
	req.AddCookie(&http.Cookie{Name: "goal_session", Value: sessCookie})
	req.AddCookie(&http.Cookie{Name: "goal_csrf_token", Value: loginOut.CSRF})
	req.Header.Set("X-CSRF-Token", loginOut.CSRF)
	rec := httptest.NewRecorder()
	router.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create must succeed despite audit failure: %d; body=%s", rec.Code, rec.Body.String())
	}

	if _, total, _ := logger.Query(100, 0, audit.EventCommandCreate); total != 0 {
		t.Fatalf("a failed audit write must not persist command.create (total=%d)", total)
	}
	diag := diagBuf.String()
	if !strings.Contains(diag, "event=command.create") {
		t.Fatalf("diagnostic must name the failed event command.create: %q", diag)
	}
	if strings.Contains(diag, "cm-model") || strings.Contains(diag, `"c"`) {
		t.Fatalf("diagnostic must not carry a payload value: %q", diag)
	}
}

// TestCommandsCRUD_DirectEndpointStillWorks is category F: adding the saved-command
// surface leaves the ADR 024 direct endpoint (POST /api/v1/commands/execute) fully
// functional. A direct-only token (instance.stop, unreachable through a saved
// command) still dispatches through the shared core and returns its bounded result.
func TestCommandsCRUD_DirectEndpointStillWorks(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)

	rec := e.do(t, http.MethodPost, "/api/v1/commands/execute", cmdAddr, sess, csrf, `{"command":"instance.stop","targetId":"ghost"}`)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("direct execute status = %d, want 404; body=%s", rec.Code, rec.Body.String())
	}
	var errBody map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &errBody)
	if errBody["code"] != "not_found" {
		t.Fatalf("direct execute code = %q, want not_found", errBody["code"])
	}
}

// TestCommandsCRUD_NoRouteConflict pins category F: the six saved-command routes and
// the literal /commands/execute do not shadow each other or the parameterized
// /commands/{id} routes. A literal /execute resolves to its own handler (not the
// {id} route), a GET /commands/execute is treated as an {id} lookup (id "execute" →
// 404), and POST /commands/execute vs POST /commands/{id}/execute each dispatch
// their distinct target.
func TestCommandsCRUD_NoRouteConflict(t *testing.T) {
	e := newAuditEnv(t, 0)
	sess, csrf := e.loggedIn(t, cmdAddr)
	e.seedGracefulModel(t, "cm-r")

	code, body := postCommand(t, e, cmdAddr, sess, csrf, cmdBody("c", "model", "stop", "cm-r"))
	if code != http.StatusCreated {
		t.Fatalf("create status = %d; body=%s", code, body)
	}
	id := cmdID(t, body)

	// GET /api/v1/commands/{id} → the saved command.
	if code, _ = fetchCommand(t, e, cmdAddr, sess, csrf, id); code != http.StatusOK {
		t.Fatalf("GET /commands/{id} status = %d, want 200", code)
	}

	// GET /api/v1/commands/execute is NOT a registered GET route; it is matched by
	// the {id} GET as id "execute" → 404, never 200 (the literal is POST-only).
	rec := e.do(t, http.MethodGet, "/api/v1/commands/execute", cmdAddr, sess, csrf, "")
	if rec.Code == http.StatusOK {
		t.Fatalf("GET /commands/execute must not match the {id} GET; got 200: %s", rec.Body.String())
	}
	if rec.Code != http.StatusNotFound {
		t.Fatalf("GET /commands/execute status = %d, want 404 (id lookup of 'execute')", rec.Code)
	}

	// POST /api/v1/commands/execute (direct, POST-only) still dispatches.
	rec = e.do(t, http.MethodPost, "/api/v1/commands/execute", cmdAddr, sess, csrf, `{"command":"model.start","targetId":"cm-r"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /commands/execute status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var inst map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &inst)
	if iid, ok := inst["id"].(string); ok && iid != "" {
		iid := iid
		t.Cleanup(func() { _ = e.do(t, http.MethodPost, "/api/v1/instances/"+iid+"/stop", cmdAddr, sess, csrf, "") })
	}

	// POST /api/v1/commands/{id}/execute (saved) runs the saved command (model.stop).
	rec = e.do(t, http.MethodPost, "/api/v1/commands/"+id+"/execute", cmdAddr, sess, csrf, "")
	if rec.Code != http.StatusOK {
		t.Fatalf("POST /commands/{id}/execute status = %d, want 200; body=%s", rec.Code, rec.Body.String())
	}
	var stopBody map[string]string
	_ = json.Unmarshal(rec.Body.Bytes(), &stopBody)
	if stopBody["status"] != "stopped" {
		t.Fatalf("saved execute body = %v, want status=stopped", stopBody)
	}
}
