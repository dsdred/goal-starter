# GoAl — User Guide

GoAl is a lightweight cross-platform manager for local AI runtimes and services. One binary for Windows and Linux.

---

## Table of Contents

1. [Installation](#installation)
2. [Quick Start](#quick-start)
3. [Configuration](#configuration)
4. [Web Interface](#web-interface)
5. [API](#api)
6. [Instance Management](#instance-management)
7. [Services](#services)
8. [Pipelines](#pipelines)
9. [Saved Commands](#saved-commands)
10. [Instructions](#instructions)
11. [Runtimes](#runtimes)
12. [Logs](#logs)
13. [Runtime Health](#runtime-health)
14. [Security](#security)
15. [Install as Service (Linux systemd)](#install-as-service-linux-systemd)
16. [Install as Service (Windows)](#install-as-service-windows)
17. [FAQ](#faq)

---

## Installation

### Windows

**Option A — Download a released binary:**

1. Download `goal-VERSION-windows-amd64.zip` from GitHub Releases
2. Extract to any directory (e.g., `C:\goal-starter\`)
3. Open PowerShell and navigate to that folder

> **SmartScreen:** The released binary is not code-signed. Windows may show a SmartScreen warning ("Unknown Publisher") on first run. If you downloaded from the official [GitHub Releases](https://github.com/dsdred/goal-starter/releases) and verified SHA-256 against `checksums.txt`, click "More info" → "Run anyway".

**Option B — Build from source:**

```powershell
git clone https://github.com/dsdred/goal-starter.git
cd goal-starter
.\scripts\build-all.ps1
```

The binary will appear at `bin\goal-windows-amd64.exe`.

### Linux

**Option A — Download a released binary:**

1. Download `goal-VERSION-linux-amd64.tar.gz` from GitHub Releases
2. Extract: `tar -xzf goal-VERSION-linux-amd64.tar.gz`

**Option B — Build from source:**

```bash
git clone https://github.com/dsdred/goal-starter.git
cd goal-starter
GOOS=linux GOARCH=amd64 go build -o bin/goal-linux-amd64 ./cmd/goal
```

---

## Quick Start

```powershell
# 1. Navigate to the binary directory
cd C:\goal-starter   # Windows
cd /opt/goal         # Linux

# 2. Create a configuration file
cp goal.example.json goal.json

# 3. Edit goal.json (see below)

# 4. Start GoAl
.\goal.exe           # Windows
sudo ./goal          # Linux
```

After starting, GoAl is available at: **http://127.0.0.1:8088**

> **Note:** If port 8088 is in use, change `webPort` in `goal.json`.

---

## Configuration

The `goal.json` file is located in the same directory as the binary. It is **excluded from git** (contains secrets and custom paths).

> **Config schema:** `goal.json` uses config schema version **2** (the v5 → v8 migration applies to the repository `goal_repo.json`, not to `goal.json`). The `profiles` entries become GoAl 2.0 **Models** (launch definitions) at startup. Legacy `models` entries (with `path`) are **not** seeded directly — they are folded into the launch args of the profile-derived Model that references them via `modelId`. New models created via the API or Web UI use the simplified GoAl 2.0 format.

### Full Configuration

```json
{
  "version": 2,
  "listenAddress": "127.0.0.1",
  "webPort": 8088,
  "dataDir": "./data",
  "adminUser": "admin",
  "adminPasswordHash": "",
  "authEnabled": false,
  "runtimes": [],
  "models": [],
  "profiles": []
}
```

### Configuration Fields

| Field | Description | Default | Required |
|-------|-------------|---------|----------|
| `version` | Configuration schema version | 2 | No |
| `listenAddress` | Server bind address — HTTP, and HTTPS when `tls` is enabled | `127.0.0.1` | No |
| `webPort` | HTTP server port | `8088` | No |
| `dataDir` | Directory for storing data | `./data` | No |
| `adminUser` | Administrator username | `admin` | No |
| `adminPasswordHash` | Bcrypt hash of the administrator password (required when `authEnabled=true`; normally set via Web UI Settings — plaintext is never persisted) | `""` | Conditional |
| `authEnabled` | Enable authentication | `false` | No |
| `logLevel` | Application log level: `debug`, `info`, `warn`, `error` (absent = `info`); hot field, applied by reload | `info` | No |
| `tls` | Optional native HTTPS block (`enabled`, `port`, absolute `certFile` / `keyFile`) — see [HTTPS access and secure origin](#https-access-and-secure-origin) | absent (= disabled) | No |
| `runtimes` | List of AI runtimes (seeded once, directly) | `[]` | No |
| `models` | Legacy physical-model definitions — not seeded directly; folded into a profile-derived Model via `modelId` | `[]` | No |
| `profiles` | Legacy launch templates — each becomes a GoAl 2.0 Model at startup | `[]` | No |

### Runtime Configuration

```json
{
  "runtimes": [
    {
      "id": "ollama",
      "name": "Ollama",
      "executable": "ollama",
      "workingDirectory": "C:\\Program Files\\Ollama",
      "defaultArgs": ["serve"],
      "environment": {},
      "healthCheck": {
        "type": "http",
        "enabled": true,
        "interval": 30,
        "timeout": 3,
        "host": "127.0.0.1",
        "port": 11434,
        "httpPath": "/"
      }
    }
  ]
}
```

**Runtime Fields:**

| Field | Description |
|-------|-------------|
| `id` | Unique identifier (lowercase letters, digits, hyphens) |
| `name` | Display name |
| `executable` | Path to the executable file |
| `workingDirectory` | Working directory for the process |
| `defaultArgs` | Legacy default arguments (folded into model args at startup) |
| `environment` | Process environment variables |
| `healthCheck` | Health check configuration (`type`, `enabled`, `interval`, `timeout`, `host`, `port`, `httpPath`) |

### Model Configuration (legacy `goal.json` format)

In `goal.json`, legacy `models` entries carry the old physical-model format (`path`, `arguments`).
They are **not** seeded as standalone models: at startup `SeedFromConfig` folds `path` and
`arguments` into the launch args of the GoAl 2.0 Model **derived from a `profiles` entry** that
references them via `modelId`. A `models` entry with no referencing profile produces no model.

**Example: llama.cpp with GGUF model:**

```json
{
  "models": [
    {
      "id": "qwen35b",
      "name": "Qwen 3.6 35B",
      "runtimeId": "llama-cpp",
      "arguments": [
        "-m", "E:/models/qwen/model.gguf",
        "--mmproj", "E:/models/qwen/mmproj.gguf",
        "--jinja",
        "-c", "200000",
        "--port", "8085",
        "--host", "127.0.0.1"
      ],
      "environment": {}
    }
  ]
}
```

> **Security — `--host 0.0.0.0`:** binding the inference server to `0.0.0.0` makes it
> listen on **all** network interfaces, exposing it to the LAN/internet without GoAl's
> authentication. Use `--host 127.0.0.1` (loopback) unless you deliberately need remote
> access and have secured the runtime independently. GoAl's own Web UI bind is controlled
> separately by `listenAddress`.

**Option B: via path (simple GGUF file, folded into args at startup):**

```json
{
  "models": [
    {
      "id": "llama3",
      "name": "Llama 3",
      "runtimeId": "ollama",
      "path": "E:/models/llama3/model.gguf"
    }
  ]
}
```

At startup, `path` becomes `-m E:/models/llama3/model.gguf` in the model's launch args.

**Model Fields (legacy `goal.json`):**

| Field | Description |
|-------|-------------|
| `id` | Unique identifier |
| `name` | Display name |
| `runtimeId` | ID of the runtime where the model will run |
| `path` | Path to GGUF file (folded into args as `-m <path>` at startup) |
| `arguments` | Command-line arguments array (appended to model args) |
| `environment` | Process environment variables |

### Launch Profile Configuration (legacy `goal.json` format)

Profiles in `goal.json` become GoAl 2.0 **Models** at startup. If `modelId` references
a legacy model entry, that model's `path` and `arguments` are folded into the resulting
model's launch args.

```json
{
  "profiles": [
    {
      "id": "chat-profile",
      "name": "Chat with Llama 3",
      "runtimeId": "ollama",
      "modelId": "llama3",
      "args": ["--port", "8080"],
      "environment": {"OMP_NUM_THREADS": "4"}
    }
  ]
}
```

**Profile Fields (legacy `goal.json` — becomes a Model at startup):**

| Field | Description |
|-------|-------------|
| `id` | Unique identifier |
| `name` | Display name |
| `runtimeId` | Runtime ID |
| `modelId` | Model ID (optional) |
| `args` | Additional command-line arguments |
| `environment` | Process environment variables |

### Hot Configuration Reload (ADR 009)

After editing `goal.json`, request a reload with `POST /api/v1/admin/reload` (auth + CSRF; no file watching or SIGHUP — a reload happens only when explicitly requested).

| Field | Class |
|-------|-------|
| `logLevel` | hot — applied immediately by reload |
| `listenAddress`, `webPort`, `dataDir`, `authEnabled`, `adminUser` | **require restart** |
| `adminPasswordHash` | hot via **Settings** only (password changes in the UI take effect immediately); a hand-edited hash applies at the next restart |
| `runtimes`, `models`, `profiles` | seed-only — applied once at first startup; never re-applied by reload |

The reload response tells you exactly what was applied and what still needs a restart: `{"status":"reloaded","applied":["logLevel"],"restart_required":["webPort"]}`. If the file is invalid, the reload is rejected (`400`) and nothing changes.

---

## Web Interface

After starting, GoAl is available at: **http://127.0.0.1:8088**

### Web Interface Features:

- **Dashboard** — overview of all instances and their statuses
- **Instance Management** — start, stop, restart
- **Runtime CRUD** — configure AI runtimes
- **Service CRUD** — configure launch definitions (runtime + launch args + environment)
- **Launch History** — persistent terminal instance records (survives restart)
- **Health Monitoring** — check runtime availability
- **Metrics** — built-in application metrics
- **Resource Monitoring** — read-only CPU / RAM / GPU and per-process RAM observation (Resources page, advanced group)
- **Saved Commands** — named, reusable control actions (start / stop / restart) for a Service or a Pipeline (Commands page, main sidebar)
- **Theme** — Dark / Light (compact toggle button in the sidebar footer: sun icon while dark is applied, moon icon while light; persisted in browser localStorage)
- **Language** — Russian / English (compact toggle button in the sidebar footer showing the current code RU / ENG; persisted in browser localStorage)
- **Server connection status** — the sidebar "Server" dot reflects live reachability (green = reachable, red = unreachable). If the server becomes unreachable, a red banner appears at the top of the page; when the connection is restored, the banner disappears and a short "connection restored" notification is shown. Detection polls `GET /api/v1/health` every 5 seconds and reacts immediately to browser network offline/online events.

### Theme and Language

The Web UI supports two themes (Dark, Light). The sidebar footer carries ONE
compact group of toggle buttons: the theme button shows the icon of the action
its click performs (sun while dark is applied, moon while light is applied),
and the language button shows the current code (RU / ENG). A previously stored
System theme preference is resolved on the first press: the applied theme flips
to the opposite and the explicit choice is persisted. The interface is available
in Russian and English; both choices are saved per-browser and restored on next
visit.

Translation dictionaries live in:
- `internal/webui/static/i18n/ru.json`
- `internal/webui/static/i18n/en.json`

To add a new language, create a new JSON file with the same key set in the
`i18n/` directory and extend the language toggle in `app.js`
(`renderLangToggle` / `toggleLanguage`).

### Resource Monitoring

The **Resources** page (sidebar → Advanced → Resources) shows a read-only view of
the host's compute resources, backed by `GET /api/v1/system/resources` (ADR 026).
It observes; it never starts, stops, or schedules anything.

- **CPU** — utilization percent and logical core count.
- **RAM** — total, used, available, and usage percent. Used RAM is an estimate
  (total − available) and is labelled `estimated`.
- **GPU** — one card per detected device, each showing vendor, model, driver and
  memory class, plus ONE compact video-memory block: a usage percent, the block
  label, the reported total, a color-coded progress bar (same thresholds as the
  other meters), and a `Used` / `Free` sub-row. Every figure is read from the
  source's own telemetry — the free value is the source's reported reading and
  is never computed as total − used. Multiple GPUs from different vendors
  (NVIDIA, AMD, Intel, Apple) are shown side by side; there are no
  NVIDIA-specific assumptions. The vendor chip already states the vendor, so a
  device name that begins with that vendor is displayed without the duplicated
  leading word (display layer only — the API keeps the full name).
  - **Utilization / Temperature / Power** (NVIDIA, optional) — when the source
    reports them, a card also shows GPU utilization (its own compact block: a
    percent with a progress bar) and, on one shared horizontal row, core
    temperature (°C) and power draw (watts; the source reports milliwatts and
    the UI shows watts). Temperature and power each carry a small SVG icon with
    a localized tooltip and accessible label. Each metric is independent per
    card and is never averaged across cards.
    These are optional: a metric the source does not report is shown as `—` with a
    short reason — **Metric unavailable** (the source did not report it in this
    sample, which does not mean the hardware cannot measure it) or **Invalid
    measurement** (the source returned a value that could not be used safely) —
    never as a fabricated `0`. If none of the three is reported, the card shows no
    extra block.
- **GoAl processes** — one card per tracked live launch of GoAl (starting,
  running, stopping) and per identity-confirmed orphan, showing the service,
  runtime, PID and RAM usage (RSS). Pipeline launches also name their pipeline
  and component entry. An `unavailable` RSS (e.g. the process exited before the
  sample completed or its identity could not be confirmed) renders as `—` with
  a bounded reason — never `0` — and the process stays in the list. When a
  launch reaches a terminal state its entry disappears; completed launches
  remain visible in Launch History, not here. With no tracked live launches
  the section shows a clear empty state. Process RSS is accounting, not
  ownership: cards of concurrent launches each describe their own process, so
  their values say nothing about a "total RAM used by GoAl"; RSS measures
  system RAM usage, never GPU VRAM; the figures are never summed into the
  system RAM ones; and the page never controls the processes it shows
  (ADR 026 Amendment A-026-1; Windows and Linux — on other platforms the
  section stays empty).
- **GPU ↔ GoAl process association** (R-3.1, NVIDIA) — when the `nvidia-smi`
  compute-apps source reports which GoAl processes are running on which GPU, the
  page shows the **observed** association in both directions: an **Observed GoAl
  processes** block on each GPU card whose title carries the associated-process
  count and whose process list (service name, pipeline component when present, PID)
  is collapsed by default — click the title to expand it — and compact **GPU #0 /
  GPU #1** chips on each GoAl process card whose full GPU identity is available in
  the chip tooltip and a collapsed **Details** block. The placement semantics —
  the association is an observation, **not proof of model placement** — is
  reference information: it lives in the information tip (ⓘ) beside the
  Resources page title, not as a line in the view, and is not repeated inside
  individual cards. Each card's
  disclosure state survives the automatic telemetry refreshes: an expanded list
  stays expanded, a collapsed one stays collapsed, and every card keeps its own
  state. The relationship is many-to-many: one
  process can be listed on several GPUs and one GPU can list several processes.
  The per-process VRAM is shown only where the source reports a value; where the
  source returns `[N/A]` (the common Windows WDDM case) no VRAM row is repeated
  per association — one muted "not reported by this source" note covers the
  absence, the value `0` is never fabricated, and the association itself is still
  shown. This is an **observed
  fact, not an ownership or placement claim** — it does not say a model's layers
  live on or are computed by an associated GPU, and it is not GPU utilization or
  configured affinity. It is shown only for identity-verified GoAl processes,
  never for unrelated system processes. When no GoAl process is observed on a
  GPU, the page simply shows no association (a healthy empty, not an error);
  when the compute-apps source itself is unavailable, a neutral "association
  unavailable" note is shown and the rest of the page (GPU, RAM, CPU, processes)
  is unaffected.
Since R-3.1B the process card carries a **process tree**: a compact
"Process tree (N)" button opens the tree in a modal window (Owner decision
2026-12-09) — the instance root PID plus every confirmed descendant process,
discovered through the existing ownership mechanism (Job Object on Windows,
process group on Linux) and verified against its OWN observed executable path
and start time — the root's path is never assigned to a child. The table shows
root and descendant explicitly marked, the process as its executable FILE NAME
(the full path is available through the info hint), the PID, its own RAM (a
child's RAM is never summed into the model memory figure) and GPU markers
joined on the actually matched PID (`matched_pids`). The open window refreshes
through the shipped Resources poll cycle without closing and preserves the
scroll position; a stopped service renders the bounded stopped fact. An
unmeasured child RAM renders as an absence with the bounded reason, never 0.
When the association source is healthy but observed no GoAl process holding a
GPU, the section shows the compact healthy-empty explanation; on platforms
without a confirmed ownership mechanism (macOS) the tree button is replaced by
an unavailable note.

Readings carry a provenance: `measured` (no tag), `estimated`, or `unavailable`
(shown as `—`). A measured zero is a real value, not a missing one. The report
state is shown as a badge:

- **OK** — all sources reported successfully. A CPU-only host (no GPU) is a
  first-class healthy state, not an error.
- **Partial** — some optional metrics are unavailable; available readings are
  still shown. Missing optional metrics never hide the rest.
- **Unavailable** — no resource provider reported a successful measurement; a
  neutral empty state is shown (this is not a failure).
- **Measurement failed** — a provider broke during measurement; a failure banner
  and the provider error list are shown.

**Refresh.** Data is fetched when you open the page, on the manual **Refresh**
button, and automatically every 5 seconds **only while the Resources page is
visible**. Leaving the page stops sampling, so a hidden view creates no load on
the backend or GPU providers. Each refresh re-samples the association, so no
stale association survives a refresh — a process that has exited or a GPU whose
process left is no longer associated on the next sample. Switching the interface
language re-localizes the cached report without a new sample.

### Authentication

If `authEnabled` is set:

1. Go to `http://127.0.0.1:8088`
2. Click **Login**
3. Enter `adminUser` and your password
4. After login, the session is stored in an HTTP-only cookie

---

## API

### Base URL

All API calls start with: `http://127.0.0.1:8088`

### Authentication

| Method | Path | Description |
|--------|------|-------------|
| POST | `/api/v1/auth/login` | Login (HTTP-only cookies) |
| POST | `/api/v1/auth/logout` | Logout |
| GET | `/api/v1/auth/session` | Check session |

### Instance Management

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/instances` | List all instances |
| GET | `/api/v1/instances/{id}` | Instance status |
| GET | `/api/v1/history` | Terminal instances (persists across restart) |
| POST | `/api/v1/instances/{id}/stop` | Stop instance |
| POST | `/api/v1/instances/{id}/restart` | Restart instance |

### Models

Models are configured launch definitions combining a runtime with launch arguments
and environment. All launch parameters (`--host`, `--port`, `-m`, etc.) are
expressed through Args.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/models` | List models |
| GET | `/api/v1/models/{id}` | Get model |
| POST | `/api/v1/models` | Create model |
| PUT | `/api/v1/models/{id}` | Update model |
| DELETE | `/api/v1/models/{id}` | Delete model |
| POST | `/api/v1/models/{id}/start` | Start an instance |
| POST | `/api/v1/models/{id}/stop` | Stop active instances |
| POST | `/api/v1/models/{id}/restart` | Restart |
| GET | `/api/v1/models/{id}/status` | Instance status |
| POST | `/api/v1/models/{id}/activate` | Enable autostart |
| POST | `/api/v1/models/{id}/deactivate` | Disable autostart |
| POST | `/api/v1/models/{id}/resolve` | Preview resolved command |

Model environment values are write-only. The API and Web UI show only their
keys. Editing other model fields preserves the stored environment (omitting
`environment_patch` is a no-op for the map). To change values, send
`environment_patch` with per-key `set`/`delete` operations.

### Runtimes

Runtime environment values are write-only through the HTTP API. Runtime reads
and mutation responses show sorted variable names in `environment_keys`, never
their values. Editing other runtime fields preserves the stored environment
(omitting `environment_patch` is a no-op for the map). To change values, send
`environment_patch` with per-key `set`/`delete` operations. Values remain stored
locally in `goal_repo.json` for process launch; this file is not an encrypted
secret vault.

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/runtimes` | List runtimes |
| GET | `/api/v1/runtimes/{id}` | Get runtime |
| POST | `/api/v1/runtimes` | Create runtime |
| PUT | `/api/v1/runtimes/{id}` | Update runtime |
| DELETE | `/api/v1/runtimes/{id}` | Delete runtime |
| GET | `/api/v1/runtimes/health` | Health of all runtimes |
| GET | `/api/v1/runtimes/health/{id}` | Health of specific runtime |

### Health Check and Version

| Method | Path | Description |
|--------|------|-------------|
| GET | `/api/v1/health` | Health check |
| GET | `/api/v1/version` | Application version |
| GET | `/api/v1/metrics` | Application metrics |

> Migration runs automatically at startup — no status endpoint.

---

## Instance Management

### What is an Instance?

- **Service** — configured launch definition (runtime reference + launch args + environment); the internal entity name in the API and storage is Model
- **Instance** — a process launch (runtime entity) with a lifecycle state

One service can create multiple instances. Stopping an instance does not delete the service. Restart reuses the same instance: the old process is stopped and a new process is started under the same instance ID. Restart uses the service's **current** configuration — arguments, environment, and runtime edits made after the initial launch are picked up on restart (for pipeline-owned instances, the pipeline entry's `Args` override continues to win, all-or-nothing). If the service, its runtime, or the owning pipeline entry no longer exists, the restart fails with a bounded error instead of silently relaunching the old configuration.

**State semantics:** `RUNNING` means the child process is alive. It does **not** guarantee that the runtime has finished loading the model, that its HTTP inference endpoint is accepting connections, or that no other process shares the same port. GoAl is runtime-agnostic and tracks process liveness only; runtime readiness is the responsibility of the external runtime.

### Instances vs Launch History

| Page | Shows | Actions |
|------|-------|---------|
| **Instances** | Active processes only (`starting`, `running`, `stopping`) | Logs, Stop, Restart |
| **Launch History** | Terminal runs only (`exited`, `failed`, `stale`) | Logs, Cleanup |

When an instance stops or fails, it moves from Instances to Launch History automatically.
History is **repository-backed**: terminal instances are persisted in `goal_repo.json`
and survive GoAl restart. The `/api/v1/history` endpoint returns these persistent
records. History cleanup removes terminal instances (all, older than 7 days, or
older than 30 days). Active instances are never deleted by cleanup.

The **Reason** column shows a human-readable termination reason:

| Reason | Meaning |
|--------|---------|
| Completed | the process finished normally (exit code 0) |
| Stopped | stopped by GoAl (user Stop, Restart, or GoAl shutdown) |
| Crashed | abnormal non-zero termination |
| Force stopped | forced termination (kill escalation, or an orphan killed via the Kill action) |
| Startup failed: … | the process never started; the bounded diagnostic follows |
| Process not found | stale record: the process no longer exists |
| Identity not confirmed | stale record: the process identity could not be verified |
| Dismissed | the orphan record was dismissed (reconciled) |

The raw exit code is never the primary reason: a routine GoAl stop reports the
platform control code (3221225786 on Windows, 143 on Linux), which is a normal
stop, not a crash. A non-zero exit code stays available as secondary tooltip
information ("Exit code: N").

### Stop behavior

- **User-initiated Stop** → instance reaches `exited` state (shown as STOPPED in UI). This is a normal, successful outcome.
- **Unexpected process crash** → instance reaches `failed` state (shown as FAILED in UI).
- **Restart** → the same instance transitions from terminal back to `running` (new PID, same instance ID).

### Orphaned processes (UNMANAGED)

After a GoAl restart, a previously active instance whose process may still be running outside GoAl is shown as **UNMANAGED** ("May still be running outside GoAl") — on the Instances page and on the Services page (the service row shows the UNMANAGED badge with the instance PID; no Start/Stop/Restart action is offered while the instance is `orphan`, so a second copy of the service is not launched by mistake). Two actions are available:

- **Dismiss** — safe reconciliation: the record moves to `stale`, but the process is **not touched**. Use it when you are sure the process is gone or you will stop it yourself.
- **Kill** — destructive: actually terminates the orphan process. The UI asks for explicit confirmation. Before every signal GoAl re-verifies the process identity (executable + start time); if it cannot confirm the identity, the kill is refused and the orphan stays listed (retry, or Dismiss). On Windows the process is terminated immediately; on Linux a graceful stop (5 s) is attempted first, then a forced kill. If the process is already gone, the record is reconciled without sending any signal.

Kill is a user action only — GoAl never kills automatically.

### CLI Management

```bash
# List all instances
curl http://127.0.0.1:8088/api/v1/instances

# Status of specific instance
curl http://127.0.0.1:8088/api/v1/instances/INSTANCE_ID

# Stop instance
curl -X POST http://127.0.0.1:8088/api/v1/instances/INSTANCE_ID/stop

# Restart instance
curl -X POST http://127.0.0.1:8088/api/v1/instances/INSTANCE_ID/restart
```

### Web Interface Management

1. Open http://127.0.0.1:8088
2. Click on the desired instance
3. Use **Stop** / **Restart** buttons

---

## Services

A **Service** is a configured launch definition: a runtime reference, launch arguments,
and environment. All launch parameters (`--host`, `--port`, `-m`, `--mmproj`, etc.)
are expressed through Args. Physical model files (GGUF, MMProj) are not separate
entities — they are ordinary launch arguments.

> **Terminology.** "Service" is the user-facing name of the managed Model entity.
> In the API, storage, and configuration the entity and its fields remain
> `models` / `model_id`. The term "model" is kept where it really means an AI
> model (weight files, layers, inference parameters).

**Args editor syntax.** The Args field (in the service wizard and the Pipeline
"Custom" args) is a command line. It is split into individual tokens on
whitespace; wrap a token in double quotes to keep its inner spaces in one
argument (e.g. `-m "E:\models\my model.gguf"`). Inside double quotes a backslash
escapes the next character — `\"` becomes a literal `"` and `\\` a literal `\` —
so JSON values pass through intact, e.g.
`--chat-template-kwargs "{\"reasoning_effort\":\"medium\"}"` is sent to the runtime
as the single argument `{"reasoning_effort":"medium"}`. Outside quotes a backslash
is a literal character, so Windows paths such as `E:\models\m.gguf` are kept as
typed. The exact same rules apply to the service Args and to a Pipeline entry's
Custom Args.

### Variable references

GoAl resolves `${VAR}` references in Args, executable paths, working directories,
and environment values at **launch/restart time** (not at save time). This makes
configurations portable across machines.

**Built-in:** `${GOAL_DATA}` resolves to GoAl's data directory (absolute path).

**Process environment:** `${MY_VAR}` resolves from the GoAl server's environment.

**Escape:** `$${GOAL_DATA}` produces the literal text `${GOAL_DATA}`.

**Examples:**

```
# Service Args (portable across machines):
-m ${GOAL_DATA}/models/my-model.gguf --port 8080

# Runtime executable:
${GOAL_DATA}/bin/llama-server

# Environment value:
HF_HOME=${GOAL_DATA}/hf-cache
```

**Behavior:**

- **Preview/Start/Restart** all resolve variables from the *current* process environment.
- **Restart** picks up environment changes: if you set `MY_VAR=B` after launching with `MY_VAR=A`, a Restart uses `B`.
- **Undefined** `${MISSING}` or **malformed** `${123}` refuses the launch with a clear diagnostic.
- **No recursion:** if `A` is set to `${B}`, then `${A}` resolves to the literal text `${B}` (not to B's value).
- **Export/Import** carries these references **as written**: the bundle stores the raw `${VAR}` text, not the resolved path, so the target machine resolves it at launch time. Environment **values** are never exported (only their key names, as advisory metadata). See [Portable Configuration](#portable-configuration-export--import).

### Creating a Service

**Via Web Interface:**

1. Go to the **Services** section
2. Click **Add** — the **New service** wizard opens
3. Fill in the fields:
    - Service name
    - Select runtime
    - AutoStart (optional)
    - Environment variables (optional)
    - Launch Args (optional)
4. Click **Create**

**Via API:**

```bash
curl -X POST http://127.0.0.1:8088/api/v1/models \
  -H "Content-Type: application/json" \
  -d '{
    "id": "my-model",
    "name": "My Model",
    "runtime_id": "ollama",
    "active": true
  }'
```

### Environment variables

**When to use:** The "Environment Variables" field (Переменные окружения) is for
configuration that the launched runtime process or its dependencies read from
the OS environment — not for command-line arguments. Use it when the runtime
(or a library it links) expects a setting via an environment variable rather
than a `--flag`. Ordinary launch parameters belong in Args.

**Semantics:**

- Variables are passed to the child process at launch time. The child
  inherits the GoAl parent environment; runtime-level and service-level
  variables override parent values (service overrides runtime).
- They are **not** command-line arguments and **not** macros/substitutions
  inside Args. They are a separate channel.
- Values are **write-only**: the API accepts them on create/update but never
  returns them to the client. The Edit Service wizard shows existing keys
  without revealing values. Leaving an existing key unchanged preserves its
  value. Replacing a value requires explicitly typing a new value. Deleting
  a variable requires removing its row.

**Example:**

```
CUDA_VISIBLE_DEVICES=0,1
HF_HOME=D:\cache\huggingface
```

GoAl does not interpret or validate these values — they are passed verbatim to
the runtime process. Whether a specific variable has effect depends entirely on
the external runtime and its dependencies.

### Example: llama.cpp with Qwen GGUF

A typical llama.cpp service configuration:

```bash
curl -X POST http://127.0.0.1:8088/api/v1/models \
  -H "Content-Type: application/json" \
  -d '{
    "id": "qwen-35b",
    "name": "Qwen 3.6 35B",
    "runtime_id": "llama-cpp",
    "args": ["-m", "E:\\models\\qwen\\Qwen.gguf", "--mmproj", "E:\\models\\qwen\\mmproj.gguf", "-ngl", "99", "-c", "131072", "--host", "127.0.0.1", "--port", "8085"],
    "active": true
  }'
```

The resolved command will be:
`llama-server -m E:\models\qwen\Qwen.gguf --mmproj E:\models\qwen\mmproj.gguf -ngl 99 -c 131072 --host 127.0.0.1 --port 8085`

### Launch Command Preview

```bash
curl -X POST http://127.0.0.1:8088/api/v1/models/my-model/resolve \
  -H "Content-Type: application/json"
```

Returns the full command that will be executed.

---

## Pipelines

A **Pipeline** is an ordered group of existing Services that start, stop, and restart
together. It is a *launcher* over your services — it does not create new services and does
not store its own launch parameters.

**Repeatable entries.** The same service may appear in a pipeline **more than once** as
independent entries (e.g. `Qwen3.8-27B` on `--port 8081` and again on `--port 8082`).
Each entry is a distinct launch with its own identity; the list order is the launch order.

**Per-entry Args mode (all-or-nothing, explicit).** Each entry chooses one of two modes in a
compact segmented control: **From service** (the service's own Args are used) or **Custom**
(a textarea, with the note "Service arguments are fully replaced."). A Custom value is a complete
launch command that **fully replaces** the service's Args for that entry (no merge, no append);
two entries of one service can therefore launch with different arguments. The mode is applied
only at launch; the service's stored Args are never modified. The Launch History shows exactly
what ran, including overrides.

**Group lifecycle (per entry).**
- **Start** launches the entries in list order, sequentially and best-effort: a failure on
  one entry does not stop the rest, and already-started entries are not rolled back. An entry
  yields `already-running` when the service already has an active instance owned by another
  pipeline or started manually — a pipeline never adopts another owner's instance. Within one
  pipeline, two entries of the same service launch two independent instances. An entry whose
  service's latest instance is `orphan` is skipped (`orphan-skipped`).
- **Stop** stops only the instances the pipeline started, per entry, in **reverse** order.
  Manually started instances of the same service are untouched.
- **Restart** = reverse stop, then an always-forward start of all entries.
- The list shows a **Services-style inline icon strip** — stopped: Start + Edit + Delete;
  running: Restart + Stop + Edit + Delete. A **State** column
  aggregates the entries' live states (running / starting / stopping / failed / orphan /
  stopped), and repeated services render once per entry with their own state.

**Autostart (distinct from the Start button).** A pipeline has an **Active** toggle
("Pipeline autostart"). This is a *startup setting only* — it does not affect the manual
**Start** action. When GoAl starts, `Active` pipelines launch **all** their entries
(before service-level autostart), so a service covered by both mechanisms gets instances owned
by the pipeline. (The legacy per-entry `AutoStart` field is preserved in storage for
backward compatibility but no longer gates any launch.)

**Integrity (no implicit cascade).** Deleting a service that a pipeline references returns a
conflict — edit or delete the pipeline first. Structural edits (add/remove/reorder entries)
and deletion are refused with a conflict while the pipeline has active owned instances;
rename, Args, and `Active` can always be changed.

**Via Web Interface:**
1. Go to the **Pipelines** section
2. Click **+ Create pipeline**
3. Enter a name, optionally enable **Pipeline autostart**, and for each block pick the service
    and an args mode (**From service** or **Custom**); the blocks stack top to bottom in launch
    order — add more with **Add service** and reorder with the ↑/↓ buttons (× removes a block)
4. **Start / Stop / Restart / Edit / Delete** act on the whole group via the inline icon
    strip; the per-entry status chips and the **State** column show running/stopped/orphan state
5. **Per-component control.** A chip whose entry is precisely attributed to one running
    component offers inline **Stop** and **Restart**; once that component has exited or
    failed, the chip offers **Start** (the same instance is relaunched under its existing
    ID). Each control acts only on that component's instance — sibling entries in the same
    pipeline and other copies of the same service are not touched. An entry that cannot be
    attributed to a single instance (e.g. a legacy pipeline) shows no per-component buttons;
    use the pipeline-wide Start in that case.

---

## Saved Commands

A **saved command** is a named, reusable control action you can run again in one click.
It targets either a **Service** or a **Pipeline** and performs one of three actions —
**Start**, **Stop**, or **Restart** — by delegating to the same control path the per-object
buttons use, so a saved command behaves exactly like clicking the corresponding button on the
target. There is no separate "instance" command type: saved commands cover the six
Service/Pipeline × Start/Stop/Restart combinations only.

Open the **Commands** page (in the main sidebar, alongside Services and Pipelines). It lists every
saved command with its name, target, action, and target status. On wide screens it is a table; on
narrow screens it reflows into cards automatically.

### Creating a command

1. Click **Add**.
2. Enter a **Name** (a display label you choose — it is not tied to the target's name).
3. Pick the **Target type** — Service or Pipeline.
4. Pick the **Target** from the list of existing services or pipelines.
5. Pick the **Action** — Start, Stop, or Restart.
6. Save. The command is stored by the target's stable ID.

A new command must point at a target that exists; GoAl refuses to save a command for a target
that is not there. The form checks this before sending anything: «Цель» is a required field, and
saving without a selected target highlights the field, focuses it and shows the inline message
**"Select a command target"** ("Выберите цель команды" in Russian) instead of a server error. Your
other entries stay as you typed them and the form stays open; picking a live target clears the
message.

### Editing a command

Click **Edit** on a command to change its name, target, action, or target type. Changing the
name alone never requires the target to exist again (see below). If you change the target or its
type to something that does not exist, the save is refused.

### Copying a command

Click **Copy** to duplicate a command. The copy opens pre-filled with a default name of
**"Copy of {name}"** (English) / **"{name} (копия)"** (Russian) and the same target and action,
but is a brand-new command until you save it. Copying a command whose target is missing is
allowed — the copy starts out with the same missing-target state.

### Executing a command

Click **Run** (the primary action) on a command row to execute it. Running a command **accepts**
the action — it sends the start/stop/restart and returns the action's own result — but it does
**not** wait for the target's full lifecycle to finish. For example, running a Start does not block
until the process is up; it returns as soon as the start is accepted (the same as the Start button
on the target). A command whose target no longer exists cannot be run.

### Missing targets

If a command's target (Service or Pipeline) is later **deleted**, the command is **kept** —
deleting a target does not remove the saved commands that reference it, and deleting a command
does not delete its target. The command is shown with a **Target missing** status in place of a
name, and its **Run** action is **hidden** (not merely disabled) until the target is restored or
replaced. You can still **edit** such a command to point it at a new, existing target — this is how
you "replace" a missing target. There is **no automatic re-binding by name**: a command always
refers to the target by its stable ID, and if a target is renamed the command simply shows the new
name without you doing anything.

### Deleting a command

Click **Delete** to remove a saved command. This removes only the command record; the target
(Service or Pipeline) and anything it launched are left untouched.

### Storage and portability

Saved commands are stored in the repository file (`goal_repo.json`, schema v10) by stable ID with
timestamps. They are **not** part of the portable Configuration bundle: a portable export/import
does not carry saved commands and does not remove the ones a machine already has. To move saved
commands to another machine, use a full repository backup, not the portable bundle.

---

## Instructions

An **instruction** is a declarative, versioned **block graph** (a *Definition*) that GoAl executes
server-side on demand. An instruction can query the current instance and resource state, evaluate a
condition, set a variable, and dispatch a **saved command** — so a repeatable scenario ("check the
GPUs, then stop the service if it is busy") is stored once and run in one click.

Execution is performed by the single ADR 029 engine inside the GoAl process. There is no separate
runner, and an instruction never executes an arbitrary command line: lifecycle side effects happen
**only** through the Commands surface — either through a saved command you have already created
(see [Saved Commands](#saved-commands)) or through the instruction's own command blocks, which
dispatch one allowed action directly: the closed vocabulary of service / pipeline × start, stop,
restart (an `instance.*` command is never dispatchable from an instruction).

Open the **Instructions** page in the main sidebar, right after **Commands**. On wide screens it is
a table; on narrow screens it reflows into compact cards automatically.

> **The visual graph editor is a technical prototype (stage I-5A).** Every instruction row carries an
> **Editor** action: a full-screen graph editor with a block catalog (built from the GoAl block
> registry), a canvas, drag-and-drop, connections, zoom and pan. A block is added by dragging it
> from the catalog onto the canvas (a ghost block follows the pointer; releasing outside the canvas
> or Escape cancels) or by a single click on the type followed by the **Add block** button — the
> click alone only previews the type description in the right panel and creates nothing. Block
> positions on the canvas are visual metadata: they never affect instruction execution and never
> increment its revision. Graph changes are stored only through **Save**; leaving with unsaved
> changes asks what to do. A comment or color draft follows the same guard: it marks the editor
> unsaved, **Save** persists it, «Stay» keeps the draft in the editor, and «Leave without saving» reverts every channel — block coordinates, comments and connection colors alike — to the LAST VALUE THE SERVER CONFIRMED. Manual block moves and an **unsaved Auto-layout** arrangement follow ONE contract: «Leave without saving» reverts them to the confirmed state, and a confirmed **Save** makes them the new starting point. A block the server never confirmed coordinates for keeps the position it had when the editor opened. The view (zoom and pan) is the exception that proves the rule: it is ALWAYS saved on close — also when «Leave without saving» reverts everything else — so a camera-only change never marks the editor unsaved and never raises this question. Escape closes one effect per press: an open information hint first, then the selection, then the
> editor. The «Blocks» and «Properties» panels, like the main menu, collapse
> independently (the state is stored in the browser). Once the canvas carries
> blocks, the canvas control bar offers an **Auto-layout** action (I-5B) as its
> last element, right after the **reset-zoom** icon: one click arranges the blocks in layers
> along the connection direction — entry blocks first, every connection pointing
> left to right — and centers the whole graph in the viewport. Blocks that carry
> no connection at all are placed as one compact group below the connected graph,
> at even spacing and without overlapping anything; the arrangement is
> deterministic, so repeating the action reproduces exactly the same result. It
> is a layout-only change: it never affects execution and never increments the
> revision, and it is kept through **Save**; an arrangement that was never saved is reverted by «Leave without saving» to the last CONFIRMED coordinates — the one unified rule shared with manual moves — while the centered view stays saved on close like every camera change (the action is disabled while the canvas is empty). A field whose registry type
> declares a name pattern — the variable name of «Set variable» — is checked
> locally before the save is sent: an invalid or empty value is flagged with a
> red border and a short localized message under the field, the entered data is
> kept, and no request leaves the editor until the value is corrected. The
> detailed rules of a field (the allowed characters, the first-character
> restriction, the maximum length and whether the field accepts `{{…}}`
> references) live in the single ⓘ hint beside its label, so no standing
> reference text sits under the field.
> When the server rejects a save, the report names what was and was not stored:
> positions, comments and connection colors are committed before the definition,
> so a rejected definition lists the saved and the unsaved channels instead of
> failing bare, and the entered data is kept with the editor still open. When an
> outcome cannot be read, the editor says the state is not confirmed rather than
> guessing it, and edits made during a save already in flight are reported as not
> saved. «Leave without saving» reverts a draft to the last value the server
> confirmed, not the one the editor opened with.
> The editor top bar also carries the
> application's own **theme** and **language** controls, between the save state
> and «Exit»: they are the same shared controls as the sidebar footer, they
> switch in place without leaving the editor, reloading, saving or creating a
> revision, and they never mark the instruction as changed. Next to a block name an info button appears
> **only** when the block carries a user comment, and its hint shows that comment — the block type
> description lives in the catalog's own hints and is never mixed with the user text; a block
> without a comment shows no icon and no empty placeholder. The properties panel of a selected
> block carries an optional multiline **Comment** field: the comment belongs to the instance
> (stored with the instruction, survives reopen and reload), it is never an execution parameter
> and never part of the block parameters. The properties panel of a selected connection carries a
> compact **color palette** (standard, gray, green, red, yellow, blue, purple, teal, orange) plus
> **Reset color**: a user color restyles that ONE connection — line, rounded corners and arrow
> head together — without touching the graph semantics, the «Да»/«Нет» branch labels or the route
> geometry; reset restores the semantic branch color. The block delete control is anchored to the
> block's top-right corner, and deleting a block or a connection deletes its comment / color
> metadata with it. The visual editor is still a stage of the I-5 plan: the auto-layout action
> (I-5B) is in place, while the remaining planned editor capabilities stay deferred.
> When the editor cannot confirm that the server still holds the state it believes it
> holds — a save whose outcome stayed unconfirmable, or a detected conflict with another
> writer's committed changes — it never writes automatically on close, whatever the
> state of your draft. Closing then asks: «Не удалось подтвердить состояние инструкции»
> («Could not confirm the instruction state») — **Stay** keeps the editor and your whole
> draft with nothing written; **Leave without saving** closes the editor leaving the
> server data untouched (your local changes and the current camera position are lost,
> the camera is not saved). Escape or closing the dialog never confirms the exit; the
> dialog never offers an automatic re-save. The reliable recovery is **Save** — a
> committed save clears the unconfirmed state.

### The list

Each row starts with the **agent-visibility badge** («Visible» / «Hidden»), then the state of the
instruction's **active run** — `—` while the instruction never ran, never an invented state — and
then ONE instruction column carrying the **title** (primary), the **machine name** and the
**description** (secondary lines), followed by the **block count**; the actions stay on the right.
The **revision** is a technical property: it is not shown in the list or on compact cards, but in
the edit form (read-only field), the run modal, the result record and the run history. The search
box filters the loaded list by title, machine name or description; it is a client-side filter and
sends no request per keystroke.

The list reports five distinct states instead of faking one: **loading** (the first fetch is in
flight), **empty** (no instructions yet), **populated**, **search empty** (nothing matched your
query), and an explicit **load error** when the API cannot be reached — a failure never
masquerades as an empty list, and a loading pass never masquerades as blank space. Refreshing the
list (the **Refresh** icon button in the header, or re-opening the page) rebuilds only the rows,
so text you typed into the search box survives. No per-row polling is started.

Beside the section title a small **info button** toggles the localized section note through the
application's single hint mechanism: hover, keyboard focus, click or tap show it; Escape or an
outside click dismisses it; the floating note never shifts the page content. On compact cards a
truncated description is a button: the same hint exposes the **full** text (mouse, keyboard and
touch), without opening the editor, and a card without a description shows no hint at all.

### Creating an instruction

1. Click **Add**.
2. Enter a **Machine name**: 3–64 characters — lowercase letters, digits, hyphen and underscore —
   starting with a lowercase letter or digit. It must be **unique**, and the comparison is
   **case-sensitive**.
3. Enter a **Title** and an optional **Description**. These are the human-facing labels; the
   machine name is the identifier and is never the main title in the list.
4. Optionally tick **Visible to AI agents**. This affects **agent visibility only** — it grants
   and withholds no execution right in either direction.
5. Set **Timeout, seconds** (1–3600, default 30) and **Max steps** (1–256, default 128).
6. Click **Create**.

The **revision** is assigned by the server: a new instruction is revision 1, and it increases by one
only when a saved change is *semantic*. You never type a revision, and the interface never
increments one itself — it always shows what the server returned.

A duplicate machine name, or a definition the server rejects, produces a localized error naming the
actual cause, and nothing is partially written.

### Editing an instruction

Click **Edit** on a row. The form owns only the metadata above; the instruction's **inputs,
outputs, blocks, edges and execution settings are preserved as they are**. Saving a metadata edit
never rewrites the graph with an empty array and never drops an existing binding. Cancelling the
form (**Cancel** or **Escape**) writes nothing at all.

Saving is a **full semantic replacement**, so the revision increases only when the submitted
definition actually differs from the stored one.

### Copying an instruction

Click **Copy** to duplicate an instruction. The form opens pre-filled with the machine name
`<name>-copy`, the title **"Copy of {title}"** (RU: *"{title} (копия)"*), the same description and
execution settings, and the **entire graph copied verbatim** — block IDs, edges and bindings stay
consistent. **Agent visibility is reset to off** on a copy.

Nothing is written until you confirm: cancelling the copy form leaves the store untouched. The
saved copy receives a **new ID**, a **unique machine name** (rename it if `-copy` is taken) and
**revision 1**. Run history and timestamps are **not** copied — a copy starts with no runs. There
is no separate copy endpoint: a copy is an ordinary create.

### Deleting an instruction

Click **Delete** to open GoAl's styled confirmation dialog, which names the instruction. No
browser-native `confirm()` is involved. Deleting removes **only the instruction**: related saved
commands, services and pipelines are **not** touched, and there is **no cascade**. Runs already
recorded keep their snapshot. Cancelling writes nothing; after a successful delete the list
refreshes, and on an error the row stays with a localized message.

### Running an instruction

Click **Run** on a row. The run form is built from a **freshly fetched Definition**, so it always
reflects the current input contract rather than a cached list snapshot. The modal names the
instruction and shows its machine name and the revision being run.

- Every input is marked **required** or **optional**, receives the control matching its declared
  type (`string`, `number`, `boolean`, `json`), and shows its default when it has one.
- An optional input is sent only once you tick **Provide a value**; until then the server applies
  its own default. This keeps the difference between *absent*, *empty string*, *`false`*, *`0`* and
  *null* intact.
- A **required** input left without a value is refused by the server (`missing_input`) **even when
  it has a default** — the existence of a default never makes a required input optional.
- Values you do provide override the defaults, including `false` and `0`, which are never lost.
- A `json` input is checked in the browser before it is sent, so malformed JSON is reported
  immediately and **no run is admitted**. This is a convenience only: the server re-validates every
  input, and the client-side check never replaces it.

Clicking **Run** submits once. The button is protected against double submission, and reloading the
page never re-runs an instruction.

Two refusals can come back from the server, each reported with its actual cause:

- **`run_in_flight`** — the instruction already has an active run. The state of the **existing** run
  is shown instead of starting a second one. **No automatic retry is performed.**
- **`run_limit_reached`** — the global cap of **8 concurrent runs** across all instructions is
  reached. This is a clear error, not a queue.

### Run status and cancellation

The receipt returned when a run is admitted only says the run was **accepted**. The state you are
shown always comes from the run record, never from the act of sending — **accepted ≠ completed**.

A run is exactly one of five states: **running**, **succeeded**, **failed**, **cancelled**,
**timeout**. The interface invents no other state and never simulates percentage progress. While a
run is active its status is polled at a bounded cadence with no overlapping requests; polling stops
at a terminal state, when you close the modal, and when you navigate away, so no timer survives the
screen. Returning to the page restores state from the backend, not from memory.

Click **Cancel run** to request cancellation. Cancellation is **cooperative**: the request is sent,
and the modal then shows the state the record actually reaches. A command already dispatched to a
service or pipeline **cannot be recalled** — GoAl promises no rollback and performs none.

### Run results

Open a result from the run itself, or click **Runs** on a row to open the run history window — it
lists the active and recent runs of ALL instructions: the row button is a shortcut to the shared
window, not a filter for that instruction, so identify the runs by their instruction's title and
machine name. A result shows the instruction's title and machine name, the **revision**, the **run
ID**, the actual terminal state, the start and finish times, the duration when both are known, the
structured result, the bounded error when the run failed, and the **per-block** outcomes.

A block is reported as **succeeded**, **failed** or **skipped**; *skipped* means its predecessors did
not activate it, so it produced no output and no fictitious result. A block is never shown as
running inside a finished run, and a missing result is reported as *no result* rather than as an
error unless the backend says the run failed. Result text is rendered as **escaped text**:
user-supplied titles and descriptions can never inject HTML or run script, long lines wrap, and the
layout stays bounded. The result can be copied to the clipboard.

The history is **bounded and volatile**: up to **50 completed runs** and **24 hours**, held **in
memory only** and cleared when GoAl restarts. Active runs are never evicted. Do not treat run
history as a durable record.

### Storage and portability

Instructions are stored in the repository file (`goal_repo.json`, schema v10) by stable ID with
their revision and timestamps. They are **not** part of the portable Configuration bundle: a
portable export/import carries runtimes, services and pipelines only, and neither adds nor removes
instructions on the target machine. To move instructions to another machine, use a full repository
backup.

---

## Runtimes

### Name Uniqueness

Runtime names must be unique (case-insensitive). Creating or renaming a runtime to an already-existing name returns a conflict error. This prevents ambiguity in selectors and replacement operations.

### Creating a Runtime

**Via Web Interface:**

1. Go to **Runtimes** section
2. Click **Create runtime**
3. Fill in the fields:
   - Runtime name
   - Executable path
   - Working directory (optional)
   - Environment variables (optional)
4. Click **Create**

**Via API:**

```bash
curl -X POST http://127.0.0.1:8088/api/v1/runtimes \
  -H "Content-Type: application/json" \
  -d '{
    "id": "my-ollama",
    "name": "Ollama",
    "executable": "C:\\Program Files\\Ollama\\ollama.exe",
    "working_directory": "C:\\Program Files\\Ollama",
    "environment": {}
  }'
```

Launch arguments belong to the **service**, not the runtime; the runtime API accepts only
`id`, `name`, `executable`, `working_directory`, and `environment`.

### Health Check

GoAl automatically checks runtime health every 30 seconds with a **TCP connect**
(3-second timeout). Checks are **instance-based**: the target `host:port` is derived from
each service's launch args (`--host` / `--port`; host defaults to `127.0.0.1`, and a service
without `--port` is skipped), grouped per runtime. There is no `healthCheck` object to
configure on a runtime via the API or Web UI, and no HTTP-path check — only TCP
reachability. Results are exposed at `GET /api/v1/runtimes/health` (all runtimes) and
`GET /api/v1/runtimes/health/{id}` (one runtime).

### Checking Health

```bash
# Health of all runtimes
curl http://127.0.0.1:8088/api/v1/runtimes/health

# Health of specific runtime
curl http://127.0.0.1:8088/api/v1/runtimes/health/ollama
```

---

## Logs

### Live Log Stream in the Web UI

The Logs page shows a live SSE stream (all instances, or one selected instance). The stream is **page-scoped**: leaving the Logs page closes the stream (the server subscription and background updates stop), and returning reconnects to the selected instance. Replayed history is deduplicated by sequence, so lines are not duplicated after a return or a network reconnect. The visible view always shows at most the last 2000 lines; full history stays available through the API.

### Viewing Instance Logs

**Via API:**

```bash
# Logs of specific instance
curl http://127.0.0.1:8088/api/v1/instances/INSTANCE_ID/logs

# SSE log stream
curl http://127.0.0.1:8088/api/v1/logs/stream
```

### Filtering Logs

```bash
# With instance_id filter
curl "http://127.0.0.1:8088/api/v1/logs?instance_id=INSTANCE_ID"
```

### Pagination

```bash
# Page 2, 50 records per page
curl "http://127.0.0.1:8088/api/v1/logs?page=2&page_size=50"
```

---

## Portable Configuration (Export / Import)

Export and import your runtimes, services, and pipelines as a single portable JSON file.

### Web UI

Navigate to **Settings → Portable Configuration**.

**Export:**
1. Choose a scope: **All** (default), **Runtime**, **Service**, or **Pipeline**.
2. If a specific scope is selected, choose the entity from the dropdown.
3. Click **Download**. When the page is served over a **secure origin** (HTTPS, or `localhost` / `127.0.0.1`) in a browser that provides the native save-dialog capability, GoAl opens the system save dialog, where you choose the file name and the destination; the suggested file name is `goal-portable-config.json`. GoAl does not learn or store the destination you select. On a **plain-HTTP address reached by a non-loopback host name** (for example `http://server-name:8088`) the browser does not expose that capability at all — this is a property of the address, not of GoAl: serve GoAl over HTTPS, or use it from the machine itself, to get the dialog back (see [HTTPS access and secure origin](#https-access-and-secure-origin)). In any other unsupported browser, GoAl falls back to the ordinary browser download: `goal-portable-config.json` is written to the browser's own download location according to the browser's settings, and GoAl cannot offer a destination choice there.

**Import:**
1. Click **Choose file** and select a `goal-portable-config.json` file. The chosen file name is shown next to the button.
2. Click **Validate**. The UI shows two separate things: whether the **file is valid**, and the **import plan** — per entity type how many entities are **new**, **to restore**, **up to date**, and **blocked**. It also shows the totals *Will be imported* / *Will restore*.
3. **Import** is enabled only when the plan contains at least one entity that is new or restorable and no blocked entities. If the repository already matches the file, the UI reports "Nothing to import — the repository already matches the file." and Import stays disabled. If any entity is blocked, the UI reports "Configuration is valid, but the import cannot proceed" with a readable reason per blocked entity, and Import stays disabled.
4. If Import is enabled, click **Import** and confirm in the dialog.
5. The result states how many entities were **added**, how many were **restored**, and how many were **up to date** — "Import complete: added N, restored M, up to date K". The added and restored entities appear immediately in the UI.

Re-importing the same file is safe. If you changed entities in GoAl after the export, the plan shows them as **Will restore** and the import writes the file's configuration back. If the repository already matches the file, every entity is **Up to date**, Import stays disabled, and nothing is written.

The same API is available via `curl` for scripting:

### Export (API)

```bash
# Export everything
curl -b "goal_session=..." -o goal-portable-config.json \
  "http://127.0.0.1:8088/api/v1/export"

# Export a single service (includes its runtime)
curl -b "goal_session=..." -o goal-portable-config.json \
  "http://127.0.0.1:8088/api/v1/export?model_id=your-model-id"
```

The downloaded file is named `goal-portable-config.json`. It contains the full dependency closure of the selected root.

**Security notes:**
- Environment **values** are NOT exported. Only environment **key names** (`environment_keys`) are included as advisory metadata.
- Service **Args are exported unchanged** and may contain sensitive values you supplied (API keys, tokens in command-line arguments). **Inspect Args before sharing the file.**

### Import

```bash
# Dry-run (validates the file and returns the import plan, but does NOT modify anything)
curl -b "goal_session=..." -X POST \
  "http://127.0.0.1:8088/api/v1/import?dry_run=true" \
  -d @goal-portable-config.json

# Real import
curl -b "goal_session=..." -X POST -H "X-CSRF-Token: <token>" \
  "http://127.0.0.1:8088/api/v1/import" \
  -d @goal-portable-config.json
```

**Import behavior:**
- The exported JSON file can be imported directly as the POST body.
- Conflict policy is **RESTORE** (ADR 018; it supersedes the 2026-09-25 SKIP EXISTING amendment of ADR 014). Every entity in the file is classified exactly once: **new** (will be created), **update** (will be restored), **unchanged** (already matches the file, nothing to write), or **blocked**. A same-ID entity is matched by identity: if the stored record already carries the file's values it is unchanged, otherwise the restorable configuration the file describes is written onto the stored record. Nothing is ever overwritten wholesale, merged, copied, or automatically ID-remapped.
- Identity: a Runtime is matched when its ID is present (a Runtime whose **name** is taken by a *different* ID is a blocking conflict, because names are unique case-insensitively); a Service or a Pipeline is matched by ID only — a same-name/different-ID Service or Pipeline is a distinct, new entity.
- Blocked entities are those that can be neither created nor safely restored: a runtime whose **name** is claimed by a different runtime that would also write it, a Pipeline that carries **no service entries** (an empty Pipeline cannot exist in the repository), and any entity that depends on a blocked one. A bundle with at least one blocked entity imports **nothing** (HTTP 409 with the full plan and a reason per blocked entity). A reference to an entity that is not in the file at all is a file-validity error (HTTP 400), not a blocked plan.
- Runtime name contests are decided once, over the intended final state, and never depend on the order of entities in the file: every runtime that would write a name claimed by a different runtime is blocked — a pending restore beside a new runtime, two new runtimes, and a rename swap between two pending restores all block (a file that carries one Runtime name twice is rejected as invalid before planning, so the two-new-runtimes shape is a guarantee the planner holds, not a screen a user reaches). A runtime that keeps its own name never conflicts with itself, and an up-to-date runtime reserves its name without ever being blocked by the contest. The technical detail of a blocked runtime names the counterpart as `(related: <id>)`. If such a collision nevertheless survives planning, GoAl re-checks the final state before writing and reports it as an ordinary blocked conflict with nothing written.
- Create and restore decisions are dependency-aware: an entity is written only when every entity it references is either written by this same import or already exists in the repository.
- Pipeline entries are matched by **entry ID**, never by position: an entry in the file updates the stored entry with the same ID, an entry with an unknown ID is added, and a stored entry the file does not carry is dropped. An entry with an empty ID is allocated at write time.
- Import is **atomic**: everything the plan creates or restores is written in a single durable save, and the in-memory state is rolled back if that save fails. A plan with nothing to create or restore leaves the repository file byte-identical.
- A stored entity's **Environment values are preserved**: the file carries no values, so an import never takes them from the file and never clears them.
- The server **revalidates and rebuilds the plan at import time** under the repository write lock; a dry-run is advisory only. If the repository changed in between, the real import re-plans and may report a conflict instead of importing.
- Import does **not** launch services or pipelines immediately. Preserved `Active`/`AutoStart` flags apply on the next normal server startup.
- `environment_keys` in the bundle are advisory only and are NOT restored as Environment entries on the target machine.
- Variable references (`${VAR}`) are validated for syntax. Undefined variables are accepted (they will be resolved at launch time on the target machine).
- Maximum file size: 10 MiB.

---

## Security

### Current Security Settings

| Parameter | Value |
|-----------|-------|
| Authentication | Session-based, cookie `goal_session` (bcrypt credential validation) |
| Transport | Plain HTTP by default; native HTTPS on a second port when the optional `tls` block is enabled — no reverse proxy required |
| CSRF Protection | Yes, for all unsafe methods (double-submit cookie) |
| Rate Limiting | Login: 100 requests/min per client address → HTTP 429 |
| Limit Request Body | http.MaxBytesReader |
| Bind Address | 127.0.0.1 (localhost) by default |

### Authentication

When `authEnabled=true`:
- `adminUser` and a valid `adminPasswordHash` (bcrypt, cost 12) must be present in `goal.json`. Set the password via **Settings → Server** in the Web UI; a legacy plaintext `adminPassword` is auto-migrated to a hash on first startup.
- Login validates credentials against the stored bcrypt hash. Wrong password or unknown user → 401.
- Login is rate-limited: more than 100 login requests per minute from one client address → 429 (code `rate_limited`); wait until the next minute.
- A session cookie is created on successful login. Logout destroys the session.
- The authenticated username shown in the sidebar comes from the server-verified identity.

When `authEnabled=false`:
- All endpoints are accessible without credentials.
- The sidebar shows "—" (no user). No login form is shown.
- A prominent warning is emitted if bound to a non-loopback address, naming each listener that is open (HTTP, and HTTPS when `tls` is enabled).

### Configuring for Network Access

To make GoAl accessible from the network:

1. Open `goal.json`
2. Change `listenAddress` to `"0.0.0.0"`
3. Enable authentication: `"authEnabled": true`
4. Restart GoAl
5. Set a password via **Settings → Server** in the Web UI (stored as `adminPasswordHash`)

```json
{
  "listenAddress": "0.0.0.0",
  "webPort": 8088,
  "authEnabled": true,
  "adminUser": "admin",
  "adminPasswordHash": "$2a$12$..."
}
```

### HTTPS access and secure origin

Some browser capabilities work only on a **secure origin**: `https://…`, or `http://localhost` / `http://127.0.0.1`. A plain-HTTP address reached by a host name (`http://server-name:8088`) is **not** a secure origin, no matter which machine it points at. This is what limits the native save dialog in [Portable Configuration export](#portable-configuration-export--import).

GoAl serves HTTPS itself — no reverse proxy required:

1. Place a certificate and its private key on the machine running GoAl. Paths in `goal.json` must be **absolute** (a relative path is a startup error, because the service has no dependable working directory).
2. Add the `tls` block and restart GoAl:

```json
{
  "listenAddress": "0.0.0.0",
  "webPort": 8088,
  "authEnabled": true,
  "tls": {
    "enabled": true,
    "port": 8443,
    "certFile": "C:\\certs\\aids.crt",
    "keyFile": "C:\\certs\\aids.key"
  }
}
```

3. Open the HTTPS address in the browser: `https://server-name:8443`.

What to expect:

- **HTTP stays available** on `8088`. GoAl never redirects HTTP → HTTPS and never disables it when TLS is on; both addresses work at once.
- GoAl does not obtain or install certificates. If your browser does not already trust the certificate, it shows a warning; continuing past the warning still gives a secure origin (the native save dialog works), and a warning-free setup needs a certificate chaining to a root that browser trusts, whose **SAN covers the exact name you type** (`DNS:server-name`, plus `IP:192.168.3.245` if you connect by address).
- A missing, unreadable, mismatched or expired certificate/key **stops GoAl at startup** instead of quietly serving HTTP only; the message names the field, the reason and the file path.
- The private key file must be readable by the account running GoAl and, on Linux, by nothing else (a group- or other-readable key produces a startup warning).
- **HTTPS encrypts the connection; it does not authenticate anyone.** Authentication remains the `authEnabled` setting, and an unauthenticated admin API over the LAN is exposed on both addresses.
- Service mode behaves identically: the Windows service and the systemd unit run the same startup path, so a TLS misconfiguration fails the service start loudly rather than half-listening.

**One address per browser.** HTTP and HTTPS on the same host name share a single cookie jar in the browser, so the session cookie can only be marked `Secure` or not. After you log in **over HTTPS**, that cookie is no longer sent to the plain-HTTP address (it looks logged out) and, while it lives, a login attempted over HTTP cannot store its own session cookie. Logging in over HTTP **first** does carry over to HTTPS. The practical rule is: pick one address per browser and stay on it; to move back to HTTP cleanly, log out over HTTPS (or clear the cookie). Different host names never share a session. See [SECURITY.md](SECURITY.md#https-and-secure-origin-adr-019) for the full cookie semantics.

### Security audit log

GoAl records security-relevant actions in a durable audit log: `<dataDir>/goal_audit.jsonl` (one JSON line per event). Recorded events: logins (success/failure/rate-limited), logout, settings saves (changed field names only; a password change is recorded as a `password_changed` flag — never the password), and instance start/stop/restart/dismiss/kill/cleanup.

Each line carries the timestamp, event name, user (or attempted user for logins), the TCP client address, and a small detail map (identifiers only). The file **never** contains passwords, session/CSRF tokens, or environment values.

- **Read it directly:** `tail goal_audit.jsonl`, `grep login.failure goal_audit.jsonl`, etc.
- **Query it:** `GET /api/v1/admin/audit` (authenticated session) with optional `limit` (default 100, max 1000), `offset`, and exact `event` filter; events are returned newest first.
- **Retention:** the file rotates at 10 MiB and at most 3 generations are kept (max ~30 MiB). No configuration in the first release.
- **Backups:** include `goal_audit.jsonl*` in your `dataDir` backups.

---

## Install as Service (Linux systemd)

### Manual Installation

```bash
# 1. Copy the binary
sudo cp goal /opt/goal/goal

# 2. Create configuration
sudo mkdir -p /etc/goal
sudo cp goal.example.json /etc/goal/goal.json
sudo nano /etc/goal/goal.json  # edit

# 3. Install systemd service
sudo cp deploy/systemd/goal.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable goal
sudo systemctl start goal

# 4. Check status
sudo systemctl status goal
```

### Service Logs

```bash
sudo journalctl -u goal -f
```

### Updating the Service

```bash
sudo systemctl stop goal
# replace the binary
sudo cp goal /opt/goal/goal
sudo systemctl start goal
```

---

## Windows Service (in-binary, `goal --service`)

GoAl registers itself as a real Windows service from the same binary (no external
scripts; [ADR 011](adr/011-windows-service.md)). `goal --service …` is Windows-only;
on Linux the service is owned by systemd (`deploy/systemd/goal.service`) and the verb
prints a bounded "not supported" error.

### Installing the Service (Administrator required)

```powershell
# 1. Copy binary + config to a stable location, e.g. C:\GoAl
# 2. Create the dataDir directory and goal.json with an ABSOLUTE existing dataDir (and absolute runtime paths)
# 3. Install (as Administrator)
goal.exe --service install --config "C:\GoAl\goal.json"

# 4. Start it (install does NOT start the service)
goal.exe --service start
```

- Service name defaults to `GoAl` (`--service-name` to change), display name
  "GoAl - Local AI Runtime Manager", account **LocalSystem**, start type
  `auto` on boot (`--start manual` to opt out), SCM stop timeout 45 s.
- **Install refuses** (nothing is written) when the config cannot be loaded and
  validated, when the effective `dataDir` is relative **or does not exist**
  (install never creates it), when any runtime `workingDirectory` (in the config
  or in an existing `goal_repo.json`) or model path (in the config) is a
  relative path, or when a runtime `executable` is not service-safe. An
  `executable` is service-safe when it is absolute, **or** when it is relative
  and its `workingDirectory` is an absolute path in which the executable exists
  — the service then runs the joined absolute path, exactly as a normal launch
  does (e.g. `executable: llama-server.exe` +
  `workingDirectory: C:\tools\llamacpp\b10519` is accepted and runs
  `C:\tools\llamacpp\b10519\llama-server.exe`). A relative `executable` with an
  empty or relative `workingDirectory`, or whose joined path does not exist, is
  refused — a service's working directory is `C:\Windows\System32`, so such
  paths cannot be anchored deterministically. Stored values are never rewritten
  by install.
- Re-running install with the same image is an idempotent no-op; a different
  image (exe, config, or arguments) is refused — uninstall first.

### Managing the Service

```powershell
goal.exe --service status     # SCM state, PID, uptime
goal.exe --service stop       # graceful: StopPending -> Stopped (<= 30 s app budget)
goal.exe --service start
goal.exe --service restart    # Stop -> wait Stopped -> Start -> wait Running
```

### Uninstalling the Service

```powershell
goal.exe --service uninstall
```

Uninstall performs the graceful stop first, then deletes the registration. It
never touches user data (config, repository, audit, logs).

### Service mode notes

- The service runs the exact same application as foreground mode: Web UI on the
  configured port, instances, autostart, and audit (`goal_audit.jsonl`) work
  identically. The Web UI is the primary interface.
- Operational logs go to the **Windows Event Log** (Application, source `GoAl`)
  in service mode and to stdout in foreground mode. The audit file is never
  mirrored into the Event Log.
- **LocalSystem account:** the service has no interactive user profile.
  Everything GoAl touches (config, `dataDir`, runtimes, services) must be
  accessible to LocalSystem; locations under `C:\Users\<user>\…` are not a
  supported service configuration.
- A stop request takes at most the unchanged 30 s application shutdown budget
  (well inside the 45 s SCM timeout). A hard kill beyond that leaves the same
  accepted residual as foreground (orphans/stale reconciled on next start).

---

## Migration

If you upgrade from GoAl v1.x, the `goal_repo.json` is automatically migrated to the current schema (v8) on first startup:

| Legacy (v5) | Current (v8) |
|-------------|--------------|
| `profiles` entries | Become `models` (launch definitions) |
| `models` entries (physical GGUF) | Folded into the model's launch args (e.g., `-m <path>`) |
| Instance `profile_id` | Renamed to `model_id` |
| Instance history | Preserved unchanged |

The resolved launch command is identical before and after migration. No user action is required.

---

## FAQ

### Where is data stored?

Data is stored in `dataDir` from configuration (default `./data`). Repository file: `goal_repo.json`. The previous version of each JSON state file (`goal_repo.json`, `goal.json`) is kept as `<file>.bak` (one generation) so a corrupted or failed write can be rolled back.

### How to change the port?

Change `webPort` in `goal.json` and restart GoAl.

### How to change the address?

Change `listenAddress` in `goal.json` and restart GoAl.

### What does "stale" status mean?

The process was restarted by the OS, but GoAl cannot restore its state. You need to restart it manually.

### How to reset the administrator password?

Set a new password via **Settings → Server** in the Web UI (it takes effect immediately and is stored as `adminPasswordHash`). Alternatively, write a valid bcrypt hash to `adminPasswordHash` in `goal.json` and restart GoAl.

### Where are GoAl's own logs?

Logs are output to stdout/stderr. For systemd: `journalctl -u goal`. For Windows — Event Log.

### How to cross-compile?

```powershell
# Windows -> Linux
$env:GOOS='linux'; $env:GOARCH='amd64'; go build -o goal-linux ./cmd/goal
```

### How to verify binary integrity?

```bash
# Check SHA256 from checksums.txt
Get-FileHash bin/goal-windows-amd64.exe -Algorithm SHA256
```

### How to update GoAl?

1. Download the new version
2. Stop the current process
3. Replace the binary
4. Restart

The `goal.json` configuration and data in `dataDir` remain unchanged.

### How to run multiple instances of GoAl?

Each instance must have its own `goal.json` with different `webPort` and `dataDir`:

```powershell
$env:GOAL_CONFIG = "C:\goal-instance-1\goal.json"
.\goal.exe

$env:GOAL_CONFIG = "C:\goal-instance-2\goal.json"
.\goal.exe
