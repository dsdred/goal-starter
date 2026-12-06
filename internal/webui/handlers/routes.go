package handlers

import (
	"io/fs"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/dsdred/goal/internal/application"
	"github.com/dsdred/goal/internal/config"
	"github.com/dsdred/goal/internal/platform"
	"github.com/dsdred/goal/internal/process"
	"github.com/dsdred/goal/internal/resource"
	"github.com/dsdred/goal/internal/storage"
	"github.com/dsdred/goal/internal/webui/audit"
	apierrors "github.com/dsdred/goal/internal/webui/errors"
	"github.com/dsdred/goal/internal/webui/security"
)

// Login rate limiting: at most loginRateLimit requests per loginRateWindow per client address.
const (
	loginRateLimit  = 100
	loginRateWindow = time.Minute
)

// RouteRegistry registers all HTTP routes.
type RouteRegistry struct {
	authHandler        *AuthHandler
	runtimeHandler     *RuntimesHandler
	modelHandler       *ModelsHandler
	instanceHandler    *InstancesHandler
	commandSvc         *application.CommandService
	commandHandler     *CommandsHandler
	commandCRUDHandler *CommandsCRUDHandler
	pipelineHandler    *PipelineHandler
	systemHandler      *SystemHandler
	auditHandler       *AuditHandler
	csrf               *security.CSRF
	sessionStore       *security.SessionStore
	passwordStore      *security.PasswordStore
	loginLimiter       *security.RateLimiter
	loggingMiddleware  func(http.Handler) http.Handler
	authEnabled        bool
	staticFS           fs.FS
	audit              *audit.AuditLogger
	portableHandler    *PortableHandler
}

type RouteRegistryOption func(*RouteRegistry)

func WithAuthEnabled(enabled bool) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.authEnabled = enabled
	}
}

func WithWebAssets(templateFS, staticFS fs.FS) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.systemHandler.WithTemplateFS(templateFS)
		r.staticFS = staticFS
	}
}

func WithServerInfo(listenAddr string, webPort int, authEnabled bool) RouteRegistryOption {
	return func(r *RouteRegistry) {
		host, port, err := net.SplitHostPort(listenAddr)
		if err != nil {
			r.systemHandler.listenAddr = listenAddr
			r.systemHandler.webPort = webPort
		} else {
			r.systemHandler.listenAddr = host
			if p, convErr := strconv.Atoi(port); convErr == nil {
				r.systemHandler.webPort = p
			} else {
				r.systemHandler.webPort = webPort
			}
		}
		r.systemHandler.authEnabled = authEnabled
	}
}

func WithConfigPath(path string) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.systemHandler.configPath = path
	}
}

// WithGpuProvider injects the GPU telemetry provider (ADR 025 D-10). Production
// uses the default nvidia-smi provider; tests inject a fake to exercise every
// state branch without GPU hardware. When the injected provider also exposes the
// R-3.1 compute-apps face (GpuAppsSampler), it is wired onto the association
// source too, so a test that swaps the GPU provider also drives the association
// deterministically and never spawns a real nvidia-smi child.
func WithGpuProvider(p platform.GpuProvider) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.systemHandler.gpu = p
		if sampler, ok := p.(platform.GpuAppsSampler); ok {
			r.systemHandler.gpuApps = sampler
		}
	}
}

// WithSystemProvider injects the system RAM/CPU provider (ADR 026 RES-03B).
// Production uses the default OS provider; tests inject a fake to exercise
// every state branch deterministically.
func WithSystemProvider(p platform.SystemProvider) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.systemHandler.sys = p
	}
}

// WithProcessMemProvider injects the per-process RSS provider (ADR 026
// Amendment A-026-1, RES-05A). Production uses the default OS provider; tests
// inject a fake to exercise every A-5 boundary deterministically.
func WithProcessMemProvider(p platform.ProcessMemProvider) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.systemHandler.proc = p
	}
}

// WithInstanceAttributor wires the read-only tracked-instance seam
// (ADR 026 Amendment A-026-1 A-2). Without it the resources report keeps the
// published processes=[] shape; with it the process adapter joins RSS
// attribution to the tracked live instances. It changes no lifecycle
// semantics.
func WithInstanceAttributor(a resource.InstanceAttributor) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.systemHandler.attr = a
	}
}

// WithAssocVerifier injects the process-identity verifier for the R-3.1 GPU
// association. Production uses the recovery-layer composition; tests inject a
// fake so the verified-edge logic is testable without a real live PID.
func WithAssocVerifier(v platform.IdentityVerifier) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.systemHandler.assocVerifier = v
	}
}

// WithLiveConfig sets the currently effective configuration used by the
// hot-reload endpoint to compute the restart-pending diff (ADR 009 D3).
func WithLiveConfig(cfg *config.Config) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.systemHandler.liveCfg = cfg
	}
}

// WithAuditLogger wires the durable audit logger (ADR 007) into the auth,
// system, instance, model, runtime, pipeline, and command handlers and the login
// rate-limit wrapper. The command handler is wired so pipeline commands emit the
// same control-action audit events as their per-object routes (ADR 024 D-7 parity);
// model commands stay unaudited to match their unaudited per-object routes.
func WithAuditLogger(logger *audit.AuditLogger) RouteRegistryOption {
	return func(r *RouteRegistry) {
		r.audit = logger
		r.authHandler.WithAudit(logger)
		r.systemHandler.WithAudit(logger)
		r.instanceHandler.WithAudit(logger).WithSessionStore(r.sessionStore)
		r.modelHandler.WithAudit(logger).WithSessionStore(r.sessionStore)
		r.runtimeHandler.WithAudit(logger).WithSessionStore(r.sessionStore)
		if r.pipelineHandler != nil {
			r.pipelineHandler.WithAudit(logger).WithSessionStore(r.sessionStore)
		}
		r.commandHandler.WithAudit(logger).WithSessionStore(r.sessionStore)
		// The CommandService OWNS the command.* definition audit (D-11): the real
		// logger is bridged onto its AuditSink here, and the CRUD adapter resolves
		// each request's actor + IP into the operation context the service
		// forwards to the sink. A CRUD mutation is therefore recorded exactly
		// once, by the service (identifier-only, success-only, fail-open) — with
		// no handler-side emission and no per-request state in the shared service.
		// The delegated execute path reuses commandHandler's lifecycle audit.
		r.commandSvc.WithAudit(commandAuditBridge{logger: logger})
		r.commandCRUDHandler.WithSessionStore(r.sessionStore)
		r.auditHandler = NewAuditHandler(logger)
	}
}

func NewRouteRegistry(
	instanceSvc *application.InstanceService,
	runtimeSvc *application.RuntimeService,
	modelSvc *application.ModelService,
	pipelineSvc *application.PipelineService,
	supervisor *process.Supervisor,
	repo storage.Repository,
	csrf *security.CSRF,
	sessionStore *security.SessionStore,
	passwordStore *security.PasswordStore,
	opts ...RouteRegistryOption,
) *RouteRegistry {
	commandSvc := application.NewCommandService(repo, instanceSvc, pipelineSvc)
	commandHandler := NewCommandsHandler(commandSvc)
	r := &RouteRegistry{
		authHandler:        NewAuthHandler(sessionStore, passwordStore, csrf),
		runtimeHandler:     NewRuntimesHandler(runtimeSvc, instanceSvc, supervisor, csrf),
		modelHandler:       NewModelsHandler(modelSvc, instanceSvc, supervisor, repo, csrf),
		instanceHandler:    NewInstancesHandler(instanceSvc, csrf),
		commandSvc:         commandSvc,
		commandHandler:     commandHandler,
		commandCRUDHandler: NewCommandsCRUDHandler(commandSvc, repo, commandHandler),
		pipelineHandler:    NewPipelineHandler(pipelineSvc, repo, instanceSvc, csrf),
		systemHandler:      NewSystemHandler(supervisor, sessionStore, csrf, instanceSvc),
		portableHandler:    NewPortableHandler(repo),
		csrf:               csrf,
		sessionStore:       sessionStore,
		passwordStore:      passwordStore,
		loginLimiter:       security.NewRateLimiter(loginRateLimit, loginRateWindow),
		authEnabled:        true,
	}
	if pipelineSvc != nil {
		modelSvc.WithPipelineIntegrity(pipelineSvc.ListPipelinesReferencingModel)
	}
	r.systemHandler.passStore = passwordStore
	for _, opt := range opts {
		opt(r)
	}
	r.authHandler.WithAuthEnabled(r.authEnabled)
	return r
}

func (r *RouteRegistry) WithLoggingMiddleware(m func(http.Handler) http.Handler) *RouteRegistry {
	r.loggingMiddleware = m
	return r
}

func (r *RouteRegistry) Build() http.Handler {
	mux := http.NewServeMux()

	mux.HandleFunc("GET /api/v1/health", r.systemHandler.Health)
	mux.HandleFunc("GET /api/v1/version", r.systemHandler.Version)

	mux.HandleFunc("POST /api/v1/auth/login", r.rateLimited(r.authHandler.Login))
	mux.HandleFunc("POST /api/v1/auth/logout", r.requireAuthCSRF(r.authHandler.Logout))
	mux.HandleFunc("GET /api/v1/auth/session", r.authHandler.CheckSession)

	mux.HandleFunc("GET /api/v1/metrics", r.requireAuth(r.systemHandler.Metrics))
	mux.HandleFunc("GET /api/v1/system/gpu", r.requireAuth(r.systemHandler.GPU))
	mux.HandleFunc("GET /api/v1/system/resources", r.requireAuth(r.systemHandler.Resources))
	mux.HandleFunc("PUT /api/v1/settings", r.requireAuthCSRF(r.systemHandler.SaveSettings))
	mux.HandleFunc("GET /api/v1/instances", r.requireAuth(r.instanceHandler.List))
	mux.HandleFunc("GET /api/v1/instances/{id}", r.requireAuth(r.instanceHandler.Get))
	mux.HandleFunc("GET /api/v1/history", r.requireAuth(r.instanceHandler.History))
	mux.HandleFunc("GET /api/v1/logs", r.requireAuth(r.systemHandler.QueryLogs))
	mux.HandleFunc("GET /api/v1/logs/stream", r.requireAuth(r.systemHandler.LogsStream))
	mux.HandleFunc("GET /api/v1/admin/users", r.requireAuth(r.systemHandler.AdminUsers))
	mux.HandleFunc("GET /api/v1/admin/sessions", r.requireAuth(r.systemHandler.AdminSessions))
	if r.auditHandler != nil {
		mux.HandleFunc("GET /api/v1/admin/audit", r.requireAuth(r.auditHandler.Query))
	}
	mux.HandleFunc("POST /api/v1/admin/reload", r.requireAuthCSRF(r.systemHandler.ReloadConfig))
	mux.HandleFunc("GET /api/v1/session", r.requireAuth(r.systemHandler.SessionInfo))

	mux.HandleFunc("POST /api/v1/instances/start", r.requireAuthCSRF(r.instanceHandler.StartModel))
	mux.HandleFunc("POST /api/v1/instances/{id}/stop", r.requireAuthCSRF(r.instanceHandler.StopInstance))
	mux.HandleFunc("POST /api/v1/instances/{id}/restart", r.requireAuthCSRF(r.instanceHandler.RestartInstance))
	mux.HandleFunc("POST /api/v1/instances/{id}/dismiss", r.requireAuthCSRF(r.instanceHandler.Dismiss))
	mux.HandleFunc("POST /api/v1/instances/{id}/kill", r.requireAuthCSRF(r.instanceHandler.Kill))
	mux.HandleFunc("POST /api/v1/instances/cleanup", r.requireAuthCSRF(r.instanceHandler.Cleanup))
	mux.HandleFunc("GET /api/v1/instances/{id}/logs", r.requireAuth(r.systemHandler.InstanceLogs))
	mux.HandleFunc("GET /api/v1/instances/{id}/logs/stream", r.requireAuth(r.systemHandler.InstanceLogStream))

	// Models CRUD + lifecycle.
	mux.HandleFunc("GET /api/v1/models", r.requireAuth(r.modelHandler.List))
	mux.HandleFunc("GET /api/v1/models/{id}", r.requireAuth(r.modelHandler.Get))
	mux.HandleFunc("POST /api/v1/models", r.requireAuthCSRF(r.modelHandler.Create))
	mux.HandleFunc("PUT /api/v1/models/{id}", r.requireAuthCSRF(r.modelHandler.Update))
	mux.HandleFunc("DELETE /api/v1/models/{id}", r.requireAuthCSRF(r.modelHandler.Delete))
	mux.HandleFunc("POST /api/v1/models/{id}/start", r.requireAuthCSRF(r.modelHandler.Start))
	mux.HandleFunc("POST /api/v1/models/{id}/stop", r.requireAuthCSRF(r.modelHandler.Stop))
	mux.HandleFunc("POST /api/v1/models/{id}/restart", r.requireAuthCSRF(r.modelHandler.Restart))
	mux.HandleFunc("GET /api/v1/models/{id}/status", r.requireAuth(r.modelHandler.Status))
	mux.HandleFunc("POST /api/v1/models/{id}/activate", r.requireAuthCSRF(r.modelHandler.Activate))
	mux.HandleFunc("POST /api/v1/models/{id}/deactivate", r.requireAuthCSRF(r.modelHandler.Deactivate))
	mux.HandleFunc("POST /api/v1/models/{id}/resolve", r.requireAuthCSRF(r.modelHandler.Resolve))

	// Commands (ADR 024 Stage 1): one dispatch point that delegates to the services.
	mux.HandleFunc("POST /api/v1/commands/execute", r.requireAuthCSRF(r.commandHandler.Execute))

	// Saved-command CRUD + execute (ADR 028 D-9): a thin adapter over the shared
	// CommandService. Reads are requireAuth; mutations + execute are
	// requireAuthCSRF. The parameterized {id} routes and the literal
	// /commands/execute route are distinct (Go 1.22 pattern matching) and do not
	// conflict.
	mux.HandleFunc("GET /api/v1/commands", r.requireAuth(r.commandCRUDHandler.List))
	mux.HandleFunc("POST /api/v1/commands", r.requireAuthCSRF(r.commandCRUDHandler.Create))
	mux.HandleFunc("GET /api/v1/commands/{id}", r.requireAuth(r.commandCRUDHandler.Get))
	mux.HandleFunc("PUT /api/v1/commands/{id}", r.requireAuthCSRF(r.commandCRUDHandler.Update))
	mux.HandleFunc("DELETE /api/v1/commands/{id}", r.requireAuthCSRF(r.commandCRUDHandler.Delete))
	mux.HandleFunc("POST /api/v1/commands/{id}/execute", r.requireAuthCSRF(r.commandCRUDHandler.ExecuteSaved))

	// Runtimes CRUD.
	mux.HandleFunc("GET /api/v1/runtimes", r.requireAuth(r.runtimeHandler.List))
	mux.HandleFunc("GET /api/v1/runtimes/health", r.requireAuth(r.runtimeHandler.HealthCheck))
	mux.HandleFunc("GET /api/v1/runtimes/health/{id}", r.requireAuth(r.runtimeHandler.RuntimeHealth))
	mux.HandleFunc("GET /api/v1/runtimes/{id}", r.requireAuth(r.runtimeHandler.Get))
	mux.HandleFunc("POST /api/v1/runtimes", r.requireAuthCSRF(r.runtimeHandler.Create))
	mux.HandleFunc("PUT /api/v1/runtimes/{id}", r.requireAuthCSRF(r.runtimeHandler.Update))
	mux.HandleFunc("DELETE /api/v1/runtimes/{id}", r.requireAuthCSRF(r.runtimeHandler.Delete))
	mux.HandleFunc("POST /api/v1/runtimes/{id}/replace", r.requireAuthCSRF(r.runtimeHandler.Replace))
	mux.HandleFunc("POST /api/v1/runtimes/{id}/cascade-delete", r.requireAuthCSRF(r.runtimeHandler.CascadeDelete))
	mux.HandleFunc("POST /api/v1/runtimes/{id}/action/{action}", r.requireAuthCSRF(r.runtimeHandler.Action))

	// Pipelines (ADR 010 D5).
	mux.HandleFunc("GET /api/v1/pipelines", r.requireAuth(r.pipelineHandler.List))
	mux.HandleFunc("GET /api/v1/pipelines/{id}", r.requireAuth(r.pipelineHandler.Get))
	mux.HandleFunc("POST /api/v1/pipelines", r.requireAuthCSRF(r.pipelineHandler.Create))
	mux.HandleFunc("PUT /api/v1/pipelines/{id}", r.requireAuthCSRF(r.pipelineHandler.Update))
	mux.HandleFunc("DELETE /api/v1/pipelines/{id}", r.requireAuthCSRF(r.pipelineHandler.Delete))
	mux.HandleFunc("POST /api/v1/pipelines/{id}/start", r.requireAuthCSRF(r.pipelineHandler.Start))
	mux.HandleFunc("POST /api/v1/pipelines/{id}/stop", r.requireAuthCSRF(r.pipelineHandler.Stop))
	mux.HandleFunc("POST /api/v1/pipelines/{id}/restart", r.requireAuthCSRF(r.pipelineHandler.Restart))

	// Portable configuration (ADR 014 Slice 2B).
	mux.HandleFunc("GET /api/v1/export", r.requireAuth(r.portableHandler.Export))
	mux.HandleFunc("POST /api/v1/import", r.requireAuthCSRF(r.portableHandler.Import))

	mux.HandleFunc("/", r.systemHandler.ServeIndex)

	if r.staticFS != nil {
		sub, err := fs.Sub(r.staticFS, "static")
		if err == nil {
			mux.Handle("/static/", http.StripPrefix("/static/", http.FileServerFS(sub)))
		} else {
			mux.Handle("/static/", http.StripPrefix("/static/", http.FileServerFS(r.staticFS)))
		}
	}

	var handler http.Handler = mux
	handler = r.applyCachePolicy(handler)
	handler = r.applyLogging(handler)
	return handler
}

// applyCachePolicy sets Cache-Control headers based on request path.
// API/auth: no-store (never cache dynamic data).
// Static assets: no-store (never cache; guarantees fresh content after binary
//
//	replacement with no reliance on browser revalidation of old entries).
//
// Index/other: no-cache (always revalidate the HTML document).
func (r *RouteRegistry) applyCachePolicy(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		switch {
		case strings.HasPrefix(req.URL.Path, "/api/"):
			w.Header().Set("Cache-Control", "no-store, private")
		case strings.HasPrefix(req.URL.Path, "/static/"):
			w.Header().Set("Cache-Control", "no-store")
		default:
			w.Header().Set("Cache-Control", "no-cache")
		}
		next.ServeHTTP(w, req)
	})
}

func (r *RouteRegistry) requireAuth(next http.HandlerFunc) http.HandlerFunc {
	if !r.authEnabled {
		return next
	}
	return func(w http.ResponseWriter, req *http.Request) {
		token, err := security.GetSessionToken(req)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		if _, err := r.sessionStore.ValidateSession(token); err != nil {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		next(w, req)
	}
}

func (r *RouteRegistry) requireAuthCSRF(next http.HandlerFunc) http.HandlerFunc {
	if !r.authEnabled {
		return next
	}
	return func(w http.ResponseWriter, req *http.Request) {
		token, err := security.GetSessionToken(req)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		session, err := r.sessionStore.ValidateSession(token)
		if err != nil {
			writeError(w, http.StatusUnauthorized, "unauthorized")
			return
		}
		if err := r.csrf.ValidateSessionCSRF(req, session); err != nil {
			writeError(w, http.StatusForbidden, "invalid CSRF token")
			return
		}
		next(w, req)
	}
}

// rateLimited bounds brute-force attempts on the login endpoint.
// The key is the client's TCP peer address; X-Forwarded-For / X-Real-IP are
// intentionally not trusted, because client-supplied headers would allow an
// attacker to bypass the limiter by rotating fake addresses.
func (r *RouteRegistry) rateLimited(next http.HandlerFunc) http.HandlerFunc {
	return func(w http.ResponseWriter, req *http.Request) {
		if !r.loginLimiter.Allow(clientIP(req)) {
			// No username: the request body is not parsed before rate limiting.
			logAudit(r.audit, r.sessionStore, req, audit.EventLoginRateLimited, nil)
			writeAPIError(w, http.StatusTooManyRequests, apierrors.NewAPIError(apierrors.CodeRateLimited, "too many login attempts, please try again later"))
			return
		}
		next(w, req)
	}
}

func (r *RouteRegistry) applyLogging(next http.Handler) http.Handler {
	if r.loggingMiddleware != nil {
		return r.loggingMiddleware(next)
	}
	return next
}
