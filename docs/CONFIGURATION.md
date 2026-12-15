# Configuration Reference

Configuration is loaded from a JSON file (default: `goal.json`) at application startup. The path can be overridden with `GOAL_CONFIG` environment variable.

**Schema version:** `2`

## Root fields

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `version` | int | No | `2` | Configuration schema version. Auto-migrated on load. |
| `listenAddress` | string | Yes | `127.0.0.1` | Bind address of the Web UI listeners — HTTP always, plus HTTPS when `tls.enabled` (both use this address). |
| `webPort` | int | No | `8088` | HTTP server port (1–65535). Must differ from `tls.port` when TLS is enabled. |
| `dataDir` | string | No | `./data` | Directory for `goal_repo.json` and runtime data. |
| `adminUser` | string | No | `admin` | Administrator username. Required when `authEnabled` is true. |
| `adminPasswordHash` | string | Conditional | `""` | Bcrypt hash of the admin password (cost 12, 60 chars). Required when `authEnabled=true`. Never plaintext. |
| `authEnabled` | bool | No | `false` | Enable session-based authentication and CSRF. |
| `logLevel` | string | No | `info` | Application log level: `debug`, `info`, `warn`, `error`. Absent means `info`. Hot field (applied by reload, no restart). |
| `tls` | object | No | absent | Optional native HTTPS settings ([TLS configuration](#tls-configuration-adr-019)). Absent means disabled. Restart field. |
| `runtimes` | array | No | `[]` | Initial runtime definitions (seeded once, directly). |
| `models` | array | No | `[]` | Legacy physical-model definitions. **Not seeded directly**: folded into the args of a profile-derived Model when a `profiles` entry references them via `modelId`. A `models` entry with no referencing profile produces no model. |
| `profiles` | array | No | `[]` | Legacy launch templates (seeded once). Each profile becomes a GoAl 2.0 **Model** at startup. |

### Configuration migration

GoAl automatically migrates configuration at startup:

- `1 -> 2`: Adds default `HealthCheck` configuration to all profiles and runtimes.
- **Credential migration** (content-based): If a legacy `adminPassword` plaintext is detected in the config, it is hashed with bcrypt (cost 12) and stored in `adminPasswordHash`. The `adminPassword` field is then cleared. This runs as an explicit step after `config.Load()` via `config.MigrateCredentials()`. If the hash already exists, no re-hashing occurs.

Migration runs at startup. No separate status endpoint.

### Config vs Repository

| Source | Role | Lifecycle |
|--------|------|-----------|
| `goal.json` | Startup seed | Read once at startup; subsequent edits do not update existing entities. New entities (by ID) are added. |
| `goal_repo.json` | Authoritative store | Written by API/UI; survives restarts; contains runtimes, models, and instances. |

`goal_repo.json` can contain runtime and model environment values and must be
protected as sensitive local data. Runtime and model API responses omit those
values and expose only their keys; the values remain available internally when
GoAl launches a runtime. This storage is not an encrypted secret vault.

After the first startup, `goal_repo.json` is the source of truth. To modify existing entities after the first run, use the API or Web UI.

### Audit log file

The security audit log (ADR 007) lives in the data directory as `goal_audit.jsonl` (JSON Lines, mode `0600`). There are **no config fields** for it in the first scope: file location, the 10 MiB rotation threshold, and the 3-generation retention (3 × 10 MiB max: `goal_audit.jsonl`, `.1`, `.2`) are fixed constants in the audit package (`internal/webui/audit`). Every event line is fsynced on write; a write failure is fail-open for the business operation (structured operational log entry, no event payload). Query it through `GET /api/v1/admin/audit` or read the file directly (`tail`/`grep`); include `goal_audit.jsonl*` in `dataDir` backups. See [SECURITY.md](SECURITY.md#audit-trail) for the event taxonomy and secret-safety rules.

### Write durability

Both `goal.json` and `goal_repo.json` are written with the same durable-write contract (`fsutil.WriteFileDurable`): an fsynced temp file in the same directory, read-back verification, an atomic backup of the previous file as `<file>.bak` before every write, an atomic `rename`, and a parent-directory `fsync` on POSIX (Windows: rename durability is provided by the NTFS log commit — see [ARCHITECTURE.md](ARCHITECTURE.md#authoritative-persistence) for the exact per-platform sequence and guarantees). A failed write is returned as an error and never leaves a partially written file at the target path. One generation of backup is kept (`goal.json.bak` / `goal_repo.json.bak`) and must be protected with the same permissions as the main files.

## Runtime configuration

Each runtime entry defines an external inference server or service.

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `id` | string | Yes | — | Unique identifier (lowercase, digits, hyphens). |
| `name` | string | Yes | — | Display name. |
| `executable` | string | Yes | — | Path to the server executable. |
| `workingDirectory` | string | No | `""` | Working directory for the process. |
| `defaultArgs` | array of string | No | `[]` | Legacy; migrated to model args. Retained for backward compatibility only. |
| `environment` | map[string]string | No | `{}` | Process environment variables. |
| `healthCheck` | object | No | — | Health check configuration (see below). |

Runtime environment values may contain sensitive process configuration. The
HTTP API accepts them as write-only input and returns sorted
`environment_keys`, never the values. For API updates, the legacy `environment`
field is rejected; use `environment_patch` with per-key `set`/`delete`
operations. Omitting `environment_patch` preserves the stored map.

### Runtime healthCheck

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `type` | string | No | `"tcp"` | `"tcp"` or `"http"`. |
| `enabled` | bool | No | `true` | Whether periodic health checking is active. |
| `interval` | int | No | `30` | Seconds between health checks. |
| `timeout` | int | No | `3` | Seconds per health check attempt. |
| `host` | string | Conditional | — | Target host for TCP checks. |
| `port` | int | Conditional | — | Target port for TCP checks. |
| `httpPath` | string | Conditional | — | HTTP path for HTTP health checks. |

## Model configuration

`goal.json` uses config schema version **2**. (The v5 → v8 migration applies to the
repository `goal_repo.json`, not to `goal.json` — see [Storage migration](#storage-migration).)
Legacy `models` entries carry the old physical-model format (`path`, `arguments`). At startup,
`SeedFromConfig` folds that data into the launch args of the corresponding GoAl 2.0 Model
**derived from a `profiles` entry** (via `modelId`); a `models` entry is **not** seeded as a
standalone model. New models created via the API/UI use the simplified format:
`id`, `name`, `runtime_id`, `args`, `environment`.

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `id` | string | Yes | — | Unique identifier. |
| `name` | string | Yes | — | Display name. |
| `runtimeId` | string | No | — | ID of the runtime this model targets. |
| `path` | string | No | `""` | Direct path to a GGUF file (legacy; folded into args as `-m <path>`). |
| `arguments` | array of string | No | `[]` | Command-line arguments (legacy; folded into model args). |
| `environment` | map[string]string | No | `{}` | Process environment variables. |

## Variable resolution (ADR 014)

GoAl supports environment-variable-style references in launch-consumed fields. Variables are resolved **at consumption time** (launch, restart, preview) — stored values remain raw and portable.

### Syntax

```
${NAME}
```

`NAME` must match `[A-Za-z_][A-Za-z0-9_]*`. An unescaped `${` begins an attempted variable reference.

### Escape

`$$` produces a literal `$`. Therefore:

| Stored | Resolved |
|--------|----------|
| `${GOAL_DATA}/models` | `<dataDir>/models` |
| `$${GOAL_DATA}` | `${GOAL_DATA}` (literal) |
| `$$` | `$` |
| `$foo` | `$foo` (literal; no braces) |

### Sources and precedence

1. **Built-in GoAl variables** (fixed, authoritative):
   - `GOAL_DATA` — the absolute data directory (e.g., `C:\Users\me\GoAl` or `~/.local/share/goal`)
2. **Process environment variables** of the GoAl server process.

A known built-in (e.g., `GOAL_DATA`) **cannot** be overridden by a process environment variable of the same name. Non-built-in `GOAL_*` names are resolved from the process environment normally.

### Resolution rules

- **Single pass, non-recursive:** a resolved value that itself contains `${...}` is NOT further expanded.
- **Fail-fast:** if any reference in a field fails, the entire field resolution fails. No partial substitution.
- **Environment keys are never resolved** — only values.
- **Defined-empty vs undefined:** a variable set to `""` resolves to an empty string. A missing variable is an error.
- **Path semantics unchanged:** variable substitution is textual. After substitution, the existing relative/absolute path logic applies.

### Supported fields

Variables are resolved in:

- `Runtime.Executable`
- `Runtime.WorkingDirectory`
- `Runtime.Environment` values
- `Model.Args` tokens
- `Model.Environment` values
- Pipeline entry custom `Args` tokens

NOT resolved: entity IDs, display names, booleans, numeric fields, environment keys.

### Errors

| Error | Meaning | Example diagnostic |
|-------|---------|--------------------|
| `UndefinedVariable` | Valid `${NAME}` but no value exists | `model.args[1]: undefined variable MY_MODEL_PATH` |
| `InvalidVariableReference` | Malformed `${...}` syntax | `runtime.executable: invalid variable reference "${1BAD}"` |

Both errors **refuse the launch** and surface a bounded diagnostic in the resolve/preview endpoint (HTTP 400).

### What is NOT available (yet)

- No persisted user-defined variable store.
- No variable CRUD endpoints or UI editor.
- No relative-root path system.

### Portable export/import and variables (ADR 014 Slice 2)

Raw variable references (`${VAR}`) are preserved in the portable bundle. Import validates
variable **grammar only** — the target machine need not currently define the referenced
variables. Resolution happens later at launch/restart/preview time.

- Environment **values** are excluded from portable files. Only `environment_keys` (key
  names) are exported as advisory metadata. They are NOT restored as Environment entries
  on import.
- Model **Args** are exported unchanged and may contain sensitive user-supplied values.
- **Saved commands are excluded** from the portable bundle (ADR 028 Phase 1). The Bundle v1
  does not carry the `commands` collection, so a portable import neither adds nor removes
  saved commands on the target — it leaves whatever is already there. Preserving saved
  commands across a machine move requires a full `goal_repo.json` backup, not a portable bundle.

## Profile configuration (legacy `goal.json` format)

Profiles in `goal.json` are the legacy launch template format. At startup, each profile
becomes a GoAl 2.0 **Model**: the profile's `args` are preserved, and if `modelId`
references a legacy model entry, that model's `path` and `arguments` are folded into
the resulting model's args (e.g., `-m <path>`). There is no separate "profile" entity
in the GoAl 2.0 domain.

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `id` | string | Yes | — | Unique identifier. |
| `name` | string | Yes | — | Display name. |
| `runtimeId` | string | Yes | — | ID of the target runtime. |
| `modelId` | string | No | `""` | ID of a legacy model entry to fold into args (optional). |
| `host` | string | No | `""` | Override target host. |
| `port` | int | No | `0` | Override target port. |
| `args` | array of string | No | `[]` | Additional command-line arguments (accepts legacy `arguments` key). |
| `environment` | map[string]string | No | `{}` | Process environment variables. |
| `healthCheck` | object | No | — | Profile-specific health check (see below). |

### Profile healthCheck

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `enabled` | bool | No | `true` | Whether health checking is active. |
| `interval` | int | No | `30` | Seconds between checks. |
| `timeout` | int | No | `5` | Seconds per check. |
| `httpPath` | string | No | `"/health"` | HTTP path to check. |
| `httpStatus` | int | No | `200` | Expected HTTP status code. |

### Profile args key compatibility

The profile JSON accepts both `args` and `arguments` as the key for additional command-line arguments. The parser treats them as equivalent for backward compatibility.

## TLS configuration (ADR 019)

`tls` is an optional block in `goal.json` only. No HTTP endpoint and no Settings-UI form accepts it, and it never enters a Portable Configuration bundle ([ADR 019 §D16, §D25](adr/019-native-https-secure-origin.md)). It is configured by an operator who can already place files on the host.

| Field | Type | Required | Default | Description |
|-------|------|----------|---------|-------------|
| `enabled` | bool | No | `false` | Turns native HTTPS on. Any shape that is not `true` means disabled. |
| `port` | int | When `enabled` | — | HTTPS listen port (1–65535) on the same `listenAddress` as HTTP. No default port is chosen; it must differ from `webPort`. An absent key and an explicit `0` are both invalid and are reported as two different failures (`tls.port is required…` and `tls.port out of range…`): `0` is never treated as "auto". |
| `certFile` | string | When `enabled` | — | **Absolute** path to a PEM certificate chain, leaf first. GoAl serves exactly the blocks in the file — no chain assembly, no fetching, no reordering. The SAN must cover every name or address clients use and the chain must be trusted by those browsers; GoAl is not a CA and installs nothing. |
| `keyFile` | string | When `enabled` | — | **Absolute** path to the PEM private key. Keep it readable only by the account that runs GoAl. |

Disabled shapes are the same value after parsing, so no configuration shape other than a complete `enabled: true` block can open a second listener. The exhaustive shape table:

| Config shape | Meaning | Startup outcome |
|--------------|---------|-----------------|
| `tls` key absent | disabled | proceeds; single HTTP listener (unchanged behavior) |
| `"tls": {}` | disabled | proceeds, **no warning** — after parsing this is the same struct as `enabled: false` |
| `"tls": null` | disabled | proceeds, no warning (the pointer stays nil) |
| `"tls": { "enabled": false }` | disabled | proceeds, no warning (explicit opt-out) |
| `"tls": { "port": 0 }` with `enabled` absent or `false` | disabled | proceeds, **no warning** — a zero port is inert, so this is the `{}` case |
| `"tls": { "enabled": false, "port": 8443, "certFile": …, "keyFile": … }` | disabled | proceeds; **warning** `tls configured but disabled`, and those inert values are never applied or partially applied |
| `"tls": { "enabled": true }` with **no** `port` | invalid | **startup fails**: `tls.port is required when tls.enabled is true` — no default port is chosen for an opt-in listener |
| `"tls": { "enabled": true, "port": 0 }` | invalid | **startup fails**: `tls.port out of range 1-65535, got 0` — `0` is never treated as "auto" |
| `"tls": { "enabled": true, "port": -1 }` or `"port": 70000` | invalid | **startup fails**, same range rule |
| `enabled: true` with `tls.port` equal to `webPort` | invalid | **startup fails**, naming both fields: both listeners would bind the same address |
| `"tls": { "enabled": true }` with **no** `certFile` / **no** `keyFile` | invalid | **startup fails**: `tls.certFile is required` / `tls.keyFile is required` |
| `enabled: true` with a **relative** `certFile` / `keyFile` | invalid | **startup fails**: `tls.certFile must be an absolute path: <path>` |
| `enabled: true` + port + both paths, files valid | enabled | proceeds with **two** listeners |
| Unknown key inside `tls` (e.g. `certificate`) | parsed and ignored on load | fails only **indirectly**: config load has no `DisallowUnknownFields`, so the typo surfaces as the missing required field above, and the next `config.Save` drops the unknown key |

Startup validation is fail-closed and runs before any listener is created. When `enabled` is true, the port must be present, in range and different from `webPort`; both paths must be absolute; both files must be readable, parse as a matching certificate/key pair, and lie inside the certificate validity window. Any of these failures aborts startup with a message naming the field, the reason and the file path — never the file contents. A relative path is an error rather than a warning because the Windows Service control manager and systemd give the process no dependable working directory. A group- or other-readable `keyFile` is a POSIX-only warning and startup proceeds.

The same fail-closed rule governs the listeners themselves: GoAl binds **every** intended listener before it serves a single request, and the TLS pair is loaded into each listener before its bind. If a bind or that load fails, the already-bound listeners are closed and startup fails — no port is left published while another intended port is not. Each listener is named in the startup log (`starting HTTP server addr=…`, `starting HTTPS server addr=… tls=enabled cert=<path> expires=<RFC3339> san=<list>`); private-key material and file contents never appear in any log line. Stopping is symmetric: every listener is shut down **concurrently against one shared 10 s deadline**, so adding the HTTPS listener does not lengthen the stop (the unchanged service-level stop budget applies on top of it), and each one is named in the log (`shutting down HTTP server...`, `shutting down HTTPS server...`).

**Delivered scope:** an enabled `tls` block opens a real HTTPS listener on `listenAddress` + `tls.port` alongside the unchanged HTTP listener, and cookies GoAl emits over that TLS connection carry `Secure`. HTTPS browser acceptance is **delivered and passing**: the maintained suite `tests/browser/https.cjs` (58 checks, sections `0`–`10`) starts the real binary with this exact configuration shape and exercises a non-loopback secure origin (`https://<hostname>:<port>`) — dual-listener startup and the §D19 log lines, the secure/insecure-context split, `Secure` on both cookies derived from the connection, the measured one-way session ratchet, the HTTP download fallback, and loud TLS failure controls. It passed locally and for the exact published SHA (`7125cc3f1030a67815401ed6dccb2a04b56b21bb`, CI run `36899769739`, attempt 1, 7/7 jobs, browser job **749 raw `PASS |` lines / 0 raw `FAIL |`** across 14 suites). That is implementation slicing item 5 of [ADR 019 — Native HTTPS / Secure Origin](adr/019-native-https-secure-origin.md), recorded in [ADR019-HTTPS-BROWSER-ACCEPTANCE.md](acceptance/ADR019-HTTPS-BROWSER-ACCEPTANCE.md). **That automated pass is not the manual leg.** OWNER-EXPORT-01 — a person completing the browser's native **Save As** dialog for a Portable Configuration export over `https://<hostname>:<port>` — was **performed by the Owner on 2026-10-03 and PASSED**: the native Windows dialog appeared at `https://aids:8443`, the Owner chose the file name and destination, and the saved Bundle v1 artifact was re-hashed independently. *(The wording this paragraph carried until then — "still **pending** … it remains open until the Owner repeats it against an acceptance binary" — was accurate when written; no headless run drives an operating-system dialog, which is why the manual leg is recorded as its own evidence class in [ADR019-HTTPS-BROWSER-ACCEPTANCE.md](acceptance/ADR019-HTTPS-BROWSER-ACCEPTANCE.md).)*

`tls` is **not** a hot field: reload validates the file and reports `tls` under `restart_required` without applying anything. Certificate renewal is replace-files-then-restart; startup validation then confirms the new chain.

Because `config.Save` rewrites `goal.json` from the parsed struct, keys it does not know are dropped. Key lookup is Go's `encoding/json` matching — exact name first, then case-insensitive — so a case variant such as `certfile` is read as `certFile` and is rewritten in the canonical spelling by the next save; only a key that matches no field at all (like `certificate`) is lost. A `tls` block written by a TLS-aware binary and then saved by an older one that has no `tls` field is lost with that save — keep the binary and the configuration contract in step.

## Storage migration

On first startup, GoAl automatically migrates `goal_repo.json` to the current schema (v10). Legacy files with schema ≤5 or 6 are migrated to v7 (profiles become models, physical models folded into args, `profile_id` renamed to `model_id`); v7 loads directly as v8 (the `pipelines` key is additive), v8 loads directly as v9 (the `commands` key is additive), and v9 loads directly as v10 (the `instructions` key is additive). Instance history is preserved and resolved-command semantics are maintained.

After migration, `goal_repo.json` contains `runtimes`, `models`, `instances`, `pipelines`, `commands`, and `instructions`.

**Saved commands (schema v9, ADR 028).** The `commands` array holds the persisted saved-command definitions (each `id`, `name`, `target_type`, `action`, `target_id`, `created_at`, `updated_at`). The target **name** is never stored — it is resolved live from the target's current state at read time. A fresh or migrated repository carries an empty `commands` array; nothing is seeded or rewritten by the upgrade. Saved commands reference their target by **stable ID** only: a target rename is reflected dynamically, a target delete leaves the command flagged `target_missing` (no cascade), and deleting a command never deletes its target.

**Instructions (schema v10, ADR 029).** The `instructions` array holds Instruction Definitions — declarative block-graph scenarios (each `id`, `name`, `title`, `description`, `format_version`, `revision`, `inputs`, `output`, `blocks`, `edges`, `execution`, `agent_visible`, `layout`, `created_at`, `updated_at`). The machine-readable `name` is unique case-sensitively; the stable `id` is the only reference other entities may use. A fresh or migrated repository carries an empty `instructions` array; nothing is seeded or rewritten by the upgrade. The v9→v10 upgrade is purely additive: an unmodified v9 file is **not** rewritten until the first instruction mutation. Definitions are persisted and readable/writable through the ADR 029 I-3 REST surface (`/api/v1/instructions`, `/api/v1/runs`, `/api/v1/blocks` — see the API reference); the single execution engine runs server-side in memory. The management UI and the **visual editor** (ADR 029 I-4/I-5A/I-5B) are available to users, while an MCP surface and scoped API tokens are **not** implemented and stay in later slices. **Execution history is in-memory only** (bounded: 50 completed runs / 24 h, active runs never evicted) and is lost on restart — only the identifier-only `instruction.run` / `instruction.run.cancel` audit events are durable.

**Downgrade limitation.** A GoAl binary older than v9 does not know the `commands` key, and a binary older than v10 does not know the `instructions` key, and the repository is rewritten by whichever binary saves it — so **downgrading** an already-upgraded repository to such a binary can cause that older binary to **drop the `commands` array (or the `instructions` array) on its next save**. This is a known, accepted limitation: there is no backward-compatibility guarantee for saved commands or instructions across a downgrade. **Recommend a full `goal_repo.json` backup before upgrading or downgrading** — the portable Bundle v1 does not carry saved commands or instructions (see the Portable export/import section above), so it cannot preserve them.

## Hot-reload (ADR 009)

Field classification is authoritative per [ADR 009](adr/009-hot-reload-wiring.md):

| Field | Class | Notes |
|-------|-------|-------|
| `logLevel` | **hot** | Applied immediately by reload. |
| `adminPasswordHash` | **hot via settings endpoint only** | `PUT /api/v1/settings` updates the live credential store immediately; a hand-edited hash in `goal.json` is applied only at the next restart. Reload never applies credential material. |
| `listenAddress` | **restart** | The HTTP listener is bound at startup; rebind is not supported. |
| `webPort` | **restart** | Same as `listenAddress`. |
| `dataDir` | **restart** | Repository and audit-log paths are fixed at startup. |
| `authEnabled` | **restart** | Baked into the route registry at startup. |
| `adminUser` | **restart** | Baked into the route registry at startup. |
| `tls` | **restart** | The HTTPS listener is bound at startup; reload never applies a TLS change, it only reports `tls` (ADR 019 §D4, §D23). |
| `runtimes`, `models`, `profiles` | **seed-only, never re-applied** | Seed once into `goal_repo.json` at startup; live editing happens via API. Reload never re-seeds (it would overwrite user data). |

Trigger: `POST /api/v1/admin/reload` (auth + CSRF protected). There is no file watching, no SIGHUP, and no polling — a reload happens only when explicitly requested. The endpoint re-reads and validates `goal.json`, applies hot fields, and responds with `{"status":"reloaded","applied":[...],"restart_required":[...]}` (field names only). A rejected reload (unreadable or invalid file) returns `400 {"status":"rejected",...}` and changes nothing: the file on disk is never modified by reload and live values are untouched. Every reload attempt emits a `config.reload` audit event (field names only).

The `PUT /api/v1/settings` hint contract is unchanged: password-only change → `hint=ok`; anything else → `hint=restart_required`.

## Runtime Name uniqueness

`Runtime.Name` must be unique across all runtimes (case-insensitive). The API returns `409 Conflict` when creating or renaming a runtime to an already-existing name. A runtime can be edited without changing its own name.

## Active Instances vs Launch History

| Page | States shown | Source | Actions |
|------|-------------|--------|---------|
| **Instances** (Экземпляры) | Active only: `starting`, `running`, `stopping` | In-memory supervisor | Logs, Stop, Restart |
| **Launch History** (История запусков) | Terminal only: `exited`, `failed`, `stale` | Persistent repository (`goal_repo.json`) | Logs, Cleanup |

Terminal instances move from Instances to History automatically when they reach a terminal state. History is repository-backed: records persist across GoAl restarts. The `GET /api/v1/history` endpoint reads terminal instances directly from the persistent store, ensuring they remain visible after process restart. History cleanup deletes terminal instances only; active instances are never affected.

## Web UI Sidebar

The sidebar footer contains compact Theme and Language selectors, a server status indicator with version, and (when authentication is enabled) the authenticated username with a Logout button. When authentication is disabled, no username or Logout is displayed.

The server status dot is live: the client polls `GET /api/v1/health` every 5 seconds (plus immediate checks on browser offline/online events and on live-log stream errors) and switches the dot between green (`online`) and red (`offline`). While the server is unreachable, a red connection banner is shown at the top of the page; on recovery the banner is hidden and a localized "connection restored" toast appears. Any HTTP response counts as reachable — only a fetch-level network failure marks the connection offline.

## Server settings in Web UI

Server parameters (`listenAddress`, `webPort`, `authEnabled`, `adminUser`, and the admin password) can be edited from **Settings → Server → Edit**. The edit modal is where the "Enable authentication" toggle and the admin username / password fields live.

Behavior:
- **Restart hint.** Server settings are written to `goal.json`. Password changes take effect immediately (the live credential store is updated); other changes (port, address, auth toggle) take effect after a GoAl restart (hot-reconfiguration of the HTTP listener is not supported). The response `hint` (`ok` / `restart_required`) and the UI message reflect this.
- **Credentials.** Enabling authentication requires a non-empty `adminUser` and a password (up to 72 bytes). The entered value is hashed with bcrypt (cost 12) and stored as `adminPasswordHash`; it is never persisted in plaintext. When a password is already configured, the password field may be left empty to **keep the current password** (an empty value never erases the stored one); entering a value replaces it. The stored hash is never returned by the API — `GET /api/v1/metrics` only reports `admin_user` and a boolean `admin_password_set`.
- **Validation.** The server rejects enabling auth without both credentials (`400 cannot enable auth: ...`), invalid bind addresses, and out-of-range ports.

To change server configuration without the UI:
1. Stop GoAl.
2. Edit `goal.json` (path via `GOAL_CONFIG` or default location).
3. Start GoAl again.

## Security implications

| Field | Security note |
|-------|--------------|
| `adminPasswordHash` | Persisted in `goal.json` as a bcrypt hash (cost 12) so authentication survives restart; plaintext is never persisted (legacy `adminPassword` auto-migrates on first startup). Protect the file with POSIX permissions or a Windows ACL. |
| `authEnabled` | Recommended `true` when `listenAddress` is non-loopback. If `false` on non-loopback, a prominent security warning is emitted but startup is not blocked. |
| `tls` | Enabling TLS adds a second, publicly reachable listener and never disables or redirects the HTTP one; check both ports. The key file must be readable only by the account running GoAl. Cookies emitted over HTTPS carry `Secure`, which under coexistence makes the plain-HTTP origin of the same host name unauthenticated (see [SECURITY.md](SECURITY.md#https-and-secure-origin-adr-019)). HTTPS authenticates nothing by itself — `authEnabled` stays independent. |
| `dataDir` | Contains `goal_repo.json` (secrets, paths). Default `./data` is gitignored. |
