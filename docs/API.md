# API Reference

All endpoints are under the `/api/v1` prefix. Base URL is `http://127.0.0.1:8088` (configurable via `webPort`).

## Authentication model

| Mode | `authEnabled` | Effect |
|------|--------------|--------|
| Private | `true` | Management endpoints require a valid session cookie. Login, session discovery, `/health`, `/version`, the UI shell, and static assets remain public. Unsafe authenticated methods additionally require a CSRF token. |
| Public | `false` | No authentication required. Non-loopback bind (`0.0.0.0`) emits a prominent security warning (startup is not blocked). |

Session cookie: `goal_session` (HTTP-only, SameSite=Lax).
CSRF cookie: `goal_csrf_token` (double-submit pattern). Send the same value in `X-CSRF-Token` for unsafe authenticated requests.

`Secure` on every cookie GoAl emits — session set, session **clear** and CSRF — is decided per response: `true` if and only if the connection that produced that response is TLS, `false` over plain HTTP. It is never derived from the `tls` configuration block, the port, the bind address, or a forwarded header ([ADR 019 §D18/§D20](adr/019-native-https-secure-origin.md)).

## Error responses

All errors return JSON with an `error` string. Two shapes occur:

```json
{ "error": "runtime not found: rt-1" }
```

```json
{ "error": "too many login attempts, please try again later", "code": "rate_limited" }
```

The second shape adds a stable `code` (and optional `details`, an array of strings) on the following endpoints: login rate limiting (`rate_limited`), runtime delete/replace/cascade-delete (404/409 mapping: `not_found`, `invalid_runtime`, `conflict`, `bad_request`), model 404 (`invalid_model`), the audit query endpoint (`bad_request`, `internal_server_error`), every process-lifecycle endpoint (see [Lifecycle error mapping](#lifecycle-error-mapping)), and the pipeline group lifecycle bodies, which carry the same two keys *inside* an otherwise complete per-entry payload.

Known error codes: `bad_request`, `unauthorized`, `forbidden`, `not_found`, `conflict`, `rate_limited`, `gone`, `service_unavailable`, `invalid_port`, `invalid_host`, `invalid_address`, `invalid_runtime`, `invalid_model`, `internal_server_error`.

The `error` strings are English by design; the Web UI maps them to localized messages on the client side.

## Health & version

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/health` | No | Basic health check. |
| `GET` | `/api/v1/version` | No | Returns version, git commit, build time. |

## Authentication

| Method | Path | Auth | CSRF | Description |
|--------|------|------|------|-------------|
| `POST` | `/api/v1/auth/login` | No | No | Login with credentials. Sets session cookie. |
| `POST` | `/api/v1/auth/logout` | Yes | Yes | Clears session cookie. |
| `GET` | `/api/v1/auth/session` | No | — | Reports whether the current browser session is authenticated. |

### Login rate limiting

`POST /api/v1/auth/login` is rate-limited per client address (TCP peer): at most **100 requests per minute**. Exceeding the limit returns `429 Too Many Requests`:

```json
{ "error": "too many login attempts, please try again later", "code": "rate_limited" }
```

`X-Forwarded-For` / `X-Real-IP` headers are **not** used for rate limiting (client-supplied, spoofable). Behind a reverse proxy, all clients share the proxy's 100/min bucket.

## Sessions & admin

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/session` | Yes | — | Current session info. |
| `GET` | `/api/v1/admin/users` | Yes | — | List configured users. |
| `GET` | `/api/v1/admin/sessions` | Yes | — | List active sessions. |
| `GET` | `/api/v1/admin/audit` | Yes | — | Query the security audit log ([details below](#get-apiv1adminaudit)). |
| `GET` | `/api/v1/metrics` | Yes | — | Instance counts plus server settings: `listen_address`, `web_port`, `auth_enabled`, `admin_user`, `admin_password_set` (boolean; the password itself is never returned). |
| `GET` | `/api/v1/system/gpu` | Yes | — | Read-only GPU/VRAM telemetry (ADR 025, RES-02A). Always `200` with a `state` body (`ok` / `gpu_unavailable` / `measurement_failed`); no CSRF ([details below](#get-apiv1systemgpu)). |
| `GET` | `/api/v1/system/resources` | Yes | — | Universal resource observation (ADR 026, RES-03A/RES-03B; R-1 adds optional NVIDIA `gpu_util` / `gpu_temperature` / `gpu_power`). Always `200` with a `state` body (`ok` / `partial` / `unavailable` / `measurement_failed`); no CSRF; additive — the legacy `/api/v1/system/gpu` is unchanged ([details below](#get-apiv1systemresources)). |
| `PUT` | `/api/v1/settings` | Yes | Yes | Save server settings (`listen_address`, `web_port`, `auth_enabled`, optional `admin_user`, `admin_password`). Empty `admin_password` preserves the stored hash. Password changes take effect immediately (no restart); other changes require restart (indicated by `hint` in response). Password >72 bytes → `400`. Enabling auth without credentials → `400`. |
| `POST` | `/api/v1/admin/reload` | Yes | Yes | Explicit hot-reload (ADR 009): re-reads and validates `goal.json`, applies hot fields (`logLevel`), responds `{"status":"reloaded","applied":[...],"restart_required":[...]}` (field names only). Never writes the file, never applies credential material, never re-seeds runtimes/models/profiles. Unreadable or invalid file → `400 {"status":"rejected","error":"...","code":"bad_request"}` with live values and the file untouched. Every attempt is audited as `config.reload`. |

### GET /api/v1/admin/audit

Query the durable security audit log (ADR 007). Requires auth; no CSRF (GET). The file is the source of truth and is read on every request; a missing file (fresh install) returns `200` with an empty list.

Query parameters:

| Parameter | Default | Notes |
|-----------|---------|-------|
| `limit` | `100` | Page size, max `1000`. |
| `offset` | `0` | Number of matching events to skip. |
| `event` | — | Exact event-name filter (e.g. `login.failure`). |

Response 200 (events **newest first**):

```json
{
  "events": [
    {
      "ts": "2026-08-24T12:00:00Z",
      "event": "instance.start",
      "user": "admin",
      "src_ip": "127.0.0.1",
      "detail": { "model_id": "model_1", "instance_id": "inst_abc" }
    }
  ],
  "total": 137
}
```

`total` is the count of **all** matching events, not just this page. `src_ip` is the TCP peer address only (`X-Forwarded-For`/`X-Real-IP` are not trusted). `detail` carries identifiers and booleans only — never secrets.

First-scope event taxonomy: `login.success`, `login.failure` (attempted user), `login.rate_limited`, `session.logout`, `settings.saved` (changed field *names*; `password_changed`), `instance.start` (success and failure), `instance.stop`, `instance.restart`, `instance.dismiss`, `instance.kill` (every kill attempt that passes the state precondition; detail `instance_id` + bounded `outcome` `terminated|reconciled|refused` + `reason`), `instance.cleanup` (`mode` + `deleted` count), `config.reload` (ADR 009; `status` `reloaded|rejected` + bounded field-name lists `applied` / `restart_required`; rejected events carry `error=invalid_config`, never file content), `pipeline.start` / `pipeline.stop` / `pipeline.restart` (ADR 010; bounded per-outcome counters).

Entity-CRUD extension (ADR 007 §2a): `model.create|update|delete|activate|deactivate`, `runtime.create|update|delete|replace|cascade_delete`, `pipeline.create|update|delete` — success-only, after the durable mutation, no event on 400/404/409. Detail: identifiers, bounded counts/booleans, and changed field *names* only (sentinel `"changed"`, never values) — `model.update`/`runtime.update`/`pipeline.update` record one `"<field>":"changed"` key per changed field; `runtime.replace` adds `new_runtime_id` + `models_moved`; `runtime.cascade_delete` adds `models_deleted`; `pipeline.create` adds `entries`; `model.activate`/`model.deactivate` add `active` `true`/`false`. Model-page and runtime-page process actions are not audited here (the `instance.*` trail is the sole process-lifecycle record).

The audit log never contains passwords or hashes, session/CSRF tokens, environment values, entity names, launch args, executable/working-directory paths, request bodies, or raw headers.

### GET /api/v1/system/gpu

Read-only GPU/VRAM telemetry (ADR 025, slice **RES-02A**). Requires auth; **no CSRF** (the request changes no state). The endpoint **always answers HTTP `200`** and carries the measurement outcome in the body's `state` field — `gpu_unavailable` and `measurement_failed` are normal telemetry states, **not** server errors, so they never produce a `5xx`. Unauthenticated ⇒ `401` (the standard `requireAuth` behavior). The endpoint is purely additive; no other route changes.

The source is `nvidia-smi`, sampled **on demand** (one GET ⇒ at most one shared sample). There is **no background polling, no timer, no automatic retry, and no cache**. Execution is bounded: a fixed **5 s** timeout kills a hung child, and **single-flight** means concurrent requests share one in-flight child rather than each spawning a process. A failed or timed-out read **never** returns a previously-successful value; every `ok` carries its own fresh `sampled_at`.

States (`state` enum):

| `state` | Meaning | `gpus` | `error` | `sampled_at` |
|---------|---------|--------|---------|--------------|
| `ok` | `nvidia-smi` ran and every device row parsed. | populated | absent | present (fresh) |
| `gpu_unavailable` | No NVIDIA hardware / no driver / no usable device, or `nvidia-smi` not found. **Normal healthy state** (e.g. headless CI). | `[]` | bounded reason | absent |
| `measurement_failed` | The binary/driver was reachable but the measurement broke: non-zero exit not classified as unavailable, timeout (child killed), or an unparseable required field. | `[]` | bounded reason | absent |

`error` is a **bounded token** (e.g. `nvidia_smi_not_found`, `nvidia_driver_unavailable`, `no_devices`, `measurement_timeout`, `nvidia_smi_exit_error`, `malformed_csv`, `invalid_numeric_field`, `missing_gpu_identity`), never raw process text or a stack trace. Measurements are **never** written to the security audit log.

Response `200` (`state=ok`, two GPUs):

```json
{
  "state": "ok",
  "gpus": [
    {
      "uuid": "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      "index": 0,
      "name": "NVIDIA GeForce RTX 4090",
      "driver": "555.99",
      "total_bytes": 25769803776,
      "used_bytes": 1073741824,
      "free_bytes": 24696061952
    },
    {
      "uuid": "GPU-ffffffff-1111-2222-3333-444444444444",
      "index": 1,
      "name": "NVIDIA GeForce RTX 3080",
      "driver": "555.99",
      "total_bytes": 10737418240,
      "used_bytes": 536870912,
      "free_bytes": 10200547328
    }
  ],
  "sampled_at": "2026-11-19T12:00:00.123456789Z"
}
```

Response `200` (`state=gpu_unavailable`, no NVIDIA driver):

```json
{
  "state": "gpu_unavailable",
  "gpus": [],
  "error": "nvidia_smi_not_found"
}
```

Per-device fields:

| Field | Type | Note |
|-------|------|------|
| `uuid` | string | **Stable identity** — survives reboot / re-indexing. |
| `index` | int | **Current enumeration position** — may change on hotplug; not a stable identity. |
| `name` | string | GPU product name. |
| `driver` | string | NVIDIA driver version. |
| `total_bytes` | int64 | Whole-GPU VRAM total, in **bytes** (`nvidia-smi` MiB × 1024 × 1024). |
| `used_bytes` | int64 | Whole-GPU VRAM used, in bytes. |
| `free_bytes` | int64 | Whole-GPU VRAM free, in bytes. |

`sampled_at` (top level) is an RFC3339Nano timestamp taken **after** the query completes, present **only** with `state=ok`.

**The R-1 extended NVIDIA metrics are not part of this endpoint.** The shared provider also collects compute utilization, temperature and power draw (R-1), but those values are **exclusively in-memory** on the device struct (`json:"-"`) and are **never serialized** here. This endpoint's wire contract — the exact per-device key set above — is **byte-for-byte unchanged** by R-1; the extended metrics are exposed only by [`/api/v1/system/resources`](#get-apiv1systemresources).

**Semantics — GPU-wide only, no per-component attribution.** Every value is a **whole-GPU total**. Under Windows **WDDM**, `used_bytes` includes desktop/compositor/display allocations, so it is **not** a per-context figure. Nothing in this API states that a VRAM delta equals a specific component's exact consumption; any before/after delta is an **estimate/bound** with caveats (asynchronous CUDA caching-allocator release after process exit, other GPU clients in the window, WDDM desktop memory). The Stop / VRAM-delta measurement that would use these snapshots is a **separate future task (RES-02B)**, not part of this endpoint. All visible GPUs are returned (one row per device); there is **no GPU→component attribution** in this slice.

### GET /api/v1/system/resources

Universal, vendor-neutral resource observation (ADR 026, slices **RES-03A** + **RES-03B** + **RES-05A**). Requires auth; **no CSRF** (read-only). The endpoint **always answers HTTP `200`** with the outcome in the body's `state` field — `unavailable` and `measurement_failed` are normal telemetry states, **not** server errors. Unauthenticated ⇒ `401`. Measurements are **never** written to the security audit log. The endpoint is purely **additive**: the legacy [`GET /api/v1/system/gpu`](#get-apiv1systemgpu) keeps its byte-for-byte contract and execution path (it never samples the system or process providers).

RES-03A wraps the existing NVIDIA `nvidia-smi` provider (RES-02A) as the **first** source through an adapter; the provider's bounded **5 s** timeout, child kill, **single-flight** and **no-cache** behavior are unchanged. **R-1 (RES-06)** extends that same provider's `nvidia-smi` query with three **optional** per-device metrics — compute utilization (`gpu_util`, percent), core temperature (`gpu_temperature`, `millicelsius` — integer milli-celsius, celsius × 1000) and power draw (`gpu_power`, milliwatts) — exposed **only** on this endpoint. They are strictly additive: an unsupported or malformed optional metric is an `unavailable` reading (never a measured zero) that does not discard the VRAM reading and does not downgrade the report state, and they add **no subprocess** (the same bounded single-flight sample covers them). An older driver that rejects the extended fields is handled by a bounded one-shot fallback to the legacy query so VRAM monitoring never regresses. RES-03B adds the **system provider** (machine RAM/CPU, id `system`) as the second source, with the same bounds: one **5 s** per-sample deadline, **single-flight**, **no cache**, no polling. RES-05A (Amendment A-026-1) adds the **process provider** (id `process`, vendor `system`): read-only RAM **RSS attribution for processes GoAl itself launched** (Windows/Linux), with the same bounds. One universal request takes **one** sample from **each** provider (no extra child is spawned to determine capabilities). There is **no background polling, no TTL, no last-good cache, and no shared snapshot** between independent requests — a legacy request and a universal request sample independently.

The system provider works **without NVIDIA and without any GPU** (Windows / Linux / macOS). Its core measurement is **RAM total**; RAM available, logical core count and CPU utilization are **optional** — their absence never downgrades the report. CPU utilization is a rate between **two counter reads inside the request** (fixed **250 ms** window on Windows/Linux; on macOS the bounded `top -l 2 -n 0` child takes its own interval) — one bounded measurement per sample, not background polling.

The **process provider** attributes `process_rss` (working set / resident set size in bytes) **only to processes recorded in GoAl's own launch ledger** — instances in a non-terminal state (`starting` / `running` / `stopping`) plus store-detected `orphan` rows. It is **attribution, not ownership**: the report never claims the memory of processes GoAl did not launch, and it makes no foreign-attribution guarantee beyond the documented residual risk below. Identity is confirmed at sample time against the durable launch triple (PID + executable path + start time) using the same kill-tier composition as process control (path equal **and** start-time anchors present on both sides **and** within ±5 s): an exe-only or PID-only match **refuses** attribution. Windows opens **one** `PROCESS_QUERY_INFORMATION | PROCESS_VM_READ` handle per PID and runs the identity queries **and** the counter read through that same handle (an open handle blocks PID reissue); Linux runs **verify → read `/proc/<pid>/status` VmRSS → re-verify start time** and discards a sample whose identity changed mid-window as `identity_mismatch`. macOS and other OSes: provider `unavailable` with reason `platform_not_supported` (`supported=false` is a static per-OS fact).

States (`state` enum, derived only from provider outcomes):

| `state` | Meaning | `devices` | `sampled_at` |
|---------|---------|-----------|--------------|
| `ok` | At least one provider obtained fresh data and none failed. A **CPU-only machine is `ok`** with `system` data and `devices=[]` (ADR 026 D-8.3). | populated (GPU present) or `[]` (CPU-only) | present (fresh) |
| `partial` | ≥1 provider `ok` **and** ≥1 provider `measurement_failed` (three providers are wired: GPU + system + process). | populated or `[]` | present |
| `unavailable` | **No** measurement source present at all (no GPU/driver/binary **and** no system measurement source, e.g. an unsupported OS), or zero providers. On Windows/Linux/macOS the system provider normally succeeds, so absence of NVIDIA alone is `ok`, not `unavailable`. | `[]` | absent |
| `measurement_failed` | Every provider with a present source broke (timeout, non-zero exit, unparseable output, failed OS call). | `[]` | absent |

`unavailable` (no source) and `measurement_failed` (source broke) are **different facts**, never interchangeable; neither is an HTTP error. An absent **optional** metric is a `Reading` with `provenance=unavailable` and never downgrades the state.

Response `200` (`state=ok`, one NVIDIA GPU + system RAM/CPU; Windows sources shown):

```json
{
  "state": "ok",
  "devices": [
    {
      "device_id": "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      "index": 0,
      "vendor": "nvidia",
      "name": "NVIDIA GeForce RTX 4090",
      "driver": "555.99",
      "memory_class": "dedicated",
      "resources": {
        "vram_total": { "value": 25769803776, "unit": "bytes", "provenance": "measured", "source": "nvidia-smi memory.total" },
        "vram_used":  { "value": 1073741824,  "unit": "bytes", "provenance": "measured", "source": "nvidia-smi memory.used" },
        "vram_free":  { "value": 24696061952, "unit": "bytes", "provenance": "measured", "source": "nvidia-smi memory.free" },
        "gpu_util":        { "value": 87, "unit": "percent", "provenance": "measured", "source": "nvidia-smi utilization.gpu" },
        "gpu_temperature": { "value": 63000, "unit": "millicelsius", "provenance": "measured", "source": "nvidia-smi temperature.gpu" },
        "gpu_power":       { "value": 350500, "unit": "milliwatts", "provenance": "measured", "source": "nvidia-smi power.draw" }
      }
    }
  ],
  "system": {
    "ram": {
      "total":     { "value": 17179869184, "unit": "bytes", "provenance": "measured", "source": "GlobalMemoryStatusEx.ullTotalPhys" },
      "available": { "value": 8589934592,  "unit": "bytes", "provenance": "measured", "source": "GlobalMemoryStatusEx.ullAvailPhys" },
      "used":      { "value": 8589934592,  "unit": "bytes", "provenance": "estimated", "source": "system_ram_total - system_ram_available", "reason": "estimated: total - available" }
    },
    "cpu": {
      "logical_cores": { "value": 8,  "unit": "count",   "provenance": "measured", "source": "GetActiveProcessorCount(ALL_PROCESSOR_GROUPS)" },
      "utilization":   { "value": 25, "unit": "percent", "provenance": "measured", "source": "GetSystemTimes" }
    }
  },
  "processes": [
    {
      "instance_id": "inst-0007",
      "model_id": "model-llama",
      "runtime_id": "rt-llamacpp",
      "pipeline_id": "pipe-rag",
      "pipeline_entry_id": "pe-1",
      "pid": 4242,
      "resources": {
        "process_rss": { "value": 872415232, "unit": "bytes", "provenance": "measured", "source": "K32GetProcessMemoryInfo.WorkingSetSize" }
      },
      "owned": [
        { "pid": 4242, "role": "root", "executable": "C:\runtimes\llama-server.exe", "memory": { "value": 872415232, "unit": "bytes", "provenance": "measured", "source": "K32GetProcessMemoryInfo.WorkingSetSize" } },
        { "pid": 4343, "role": "descendant", "executable": "C:\engines\basalt-engine.exe", "memory": { "value": 2147483648, "unit": "bytes", "provenance": "measured", "source": "K32GetProcessMemoryInfo.WorkingSetSize" } }
      ]
    }
  ],
  "association": {
    "status": "observed",
    "rows": [
      {
        "instance_id": "inst-0007",
        "model_id": "model-llama",
        "runtime_id": "rt-llamacpp",
        "pipeline_id": "pipe-rag",
        "pipeline_entry_id": "pe-1",
        "pid": 4242,
        "process_name": "llama-server.exe",
        "gpus": [
          {
            "device_id": "GPU-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "gpu_index": 0,
            "gpu_name": "NVIDIA GeForce RTX 4090",
            "memory": { "value": null, "unit": "bytes", "provenance": "unavailable", "source": "nvidia-smi used_gpu_memory", "reason": "nvidia_compute_apps_memory_unavailable" }
          }
        ]
      }
    ]
  },
  "capabilities": {
    "nvidia-smi": {
      "vendor": "nvidia",
      "metrics": {
        "vram_total":        { "supported": true, "available": true, "sampled": true },
        "vram_used":         { "supported": true, "available": true, "sampled": true },
        "vram_free":         { "supported": true, "available": true, "sampled": true },
        "gpu_util":          { "supported": true, "available": true, "sampled": true },
        "gpu_temperature":   { "supported": true, "available": true, "sampled": true },
        "gpu_power":         { "supported": true, "available": true, "sampled": true }
      }
    },
    "gpu-association": {
      "vendor": "nvidia",
      "metrics": {}
    },
    "system": {
      "vendor": "system",
      "metrics": {
        "system_ram_total":     { "supported": true, "available": true, "sampled": true },
        "system_ram_available": { "supported": true, "available": true, "sampled": true },
        "system_ram_used":      { "supported": true, "available": true, "sampled": true },
        "cpu_logical_cores":    { "supported": true, "available": true, "sampled": true },
        "cpu_util":             { "supported": true, "available": true, "sampled": true }
      }
    },
    "process": {
      "vendor": "system",
      "metrics": {
        "process_rss": { "supported": true, "available": true, "sampled": true }
      }
    }
  },
  "sampled_at": "2026-11-19T12:00:00.123456789Z",
  "errors": []
}
```

Response `200` (`state=ok`, **CPU-only / no NVIDIA** — healthy, D-8.3; Linux sources shown):

```json
{
  "state": "ok",
  "devices": [],
  "system": {
    "ram": {
      "total":     { "value": 16777216000, "unit": "bytes", "provenance": "measured", "source": "/proc/meminfo MemTotal" },
      "available": { "value": 8388608000,  "unit": "bytes", "provenance": "measured", "source": "/proc/meminfo MemAvailable" },
      "used":      { "value": 8388608000,  "unit": "bytes", "provenance": "estimated", "source": "system_ram_total - system_ram_available", "reason": "estimated: total - available" }
    },
    "cpu": {
      "logical_cores": { "value": 8,  "unit": "count",   "provenance": "measured", "source": "/sys/devices/system/cpu/online" },
      "utilization":   { "value": 12, "unit": "percent", "provenance": "measured", "source": "/proc/stat cpu" }
    }
  },
  "processes": [
    {
      "instance_id": "inst-0011",
      "model_id": "m-audio",
      "runtime_id": "rt-audio-cpp",
      "pid": 98765,
      "resources": {
        "process_rss": { "value": 65953792, "unit": "bytes", "provenance": "measured", "source": "/proc/<pid>/status VmRSS" }
      }
    },
    {
      "instance_id": "inst-0012",
      "model_id": "m-llama",
      "runtime_id": "rt-llamacpp",
      "pid": 98770,
      "resources": {
        "process_rss": { "value": null, "unit": "bytes", "provenance": "unavailable", "source": "/proc/<pid>/status VmRSS", "reason": "counter_unavailable" }
      }
    }
  ],
  "capabilities": {
    "nvidia-smi": {
      "vendor": "nvidia",
      "metrics": {
        "vram_total":        { "supported": true, "available": false, "sampled": false },
        "vram_used":         { "supported": true, "available": false, "sampled": false },
        "vram_free":         { "supported": true, "available": false, "sampled": false },
        "gpu_util":          { "supported": true, "available": false, "sampled": false },
        "gpu_temperature":   { "supported": true, "available": false, "sampled": false },
        "gpu_power":         { "supported": true, "available": false, "sampled": false }
      }
    },
    "system": {
      "vendor": "system",
      "metrics": {
        "system_ram_total":     { "supported": true, "available": true, "sampled": true },
        "system_ram_available": { "supported": true, "available": true, "sampled": true },
        "system_ram_used":      { "supported": true, "available": true, "sampled": true },
        "cpu_logical_cores":    { "supported": true, "available": true, "sampled": true },
        "cpu_util":             { "supported": true, "available": true, "sampled": true }
      }
    },
    "process": {
      "vendor": "system",
      "metrics": {
        "process_rss": { "supported": true, "available": true, "sampled": true }
      }
    }
  },
  "sampled_at": "2026-11-19T12:00:00.123456789Z",
  "errors": [ { "provider": "nvidia-smi", "state": "unavailable", "reason": "nvidia_smi_not_found" } ]
}
```

Top-level fields:

| Field | Type | Note |
|-------|------|------|
| `state` | string | `ok` / `partial` / `unavailable` / `measurement_failed`. |
| `devices` | array | **Empty array, never `null`** (CPU-only ⇒ `[]`). One entry per device. |
| `system` | object\|null | Machine RAM/CPU observation (shape below). **`null` only when the system provider did not succeed** (unsupported OS, or its core measurement broke/absent). |
| `processes` | array | **Empty array, never `null`**. One entry per tracked non-terminal launch (RES-05A, shape below). A successful sample with zero tracked launches is `[]` — an honest value, not "unknown". |
| `association` | object\|null | **R-3.1 observed GPU↔process association** (shape below). **`null` only when no association-capable provider is wired**; otherwise always present and self-describing via `status`. An observed association is a **measured fact, never an ownership or placement claim** (D-9) — it does not say which model's layers live on or are computed by an associated GPU. |
| `capabilities` | object | Per provider, per metric: `supported` / `available` / `sampled` (see below). The R-3.1 association provider reports under `capabilities["gpu-association"]` with an **empty `metrics` map** — it contributes the relational `association` block, not a scalar metric (D-5 extensibility is not exercised for a relation). |
| `sampled_at` | string | RFC3339Nano sweep-completion time; present **only** with `state` `ok`/`partial`. |
| `errors` | array | Bounded `{provider, state, reason}` entries for non-`ok` providers; `[]` when all `ok`. Never raw process text. |
| `owned_support` | string | **R-3.1B additive availability fact**: `supported` when the platform offers a confirmed process-ownership mechanism (Windows Job Object membership; Linux process group), `unavailable` when it does not (macOS). An availability fact, never a failure of an existing mechanism. |

Per-device fields:

| Field | Type | Note |
|-------|------|------|
| `device_id` | string | **Stable vendor-namespaced identity** (NVIDIA UUID); survives reboot / re-indexing. |
| `index` | int | Current enumeration position; may change on hotplug (not identity). |
| `vendor` | string | `nvidia` (devices); `amd` / `intel` / `apple` reserved. The system provider reports under `capabilities.system` with vendor `system` (it has no device entries). |
| `name` | string | Device product name. |
| `driver` | string | Driver version. |
| `memory_class` | string | `dedicated` / `shared` / `unified`. NVIDIA discrete VRAM is `dedicated`. Memory kinds are **never summed** across devices or classes. |
| `resources` | object | Map of resource type → `Reading`. GPU devices: `vram_total` / `vram_used` / `vram_free` (always, on an `ok` sample) plus the R-1 optional `gpu_util` / `gpu_temperature` / `gpu_power`. |

**NVIDIA extended metrics (R-1, RES-06).** The three optional per-device metrics, all read from the same single `nvidia-smi` sample:

| Metric | Unit | `nvidia-smi` field | Semantics |
|--------|------|--------------------|-----------|
| `gpu_util` | `percent` | `utilization.gpu` | GPU **compute-core** occupancy (0–100). Distinct from VRAM usage, memory bandwidth, or throughput. |
| `gpu_temperature` | `millicelsius` | `temperature.gpu` | GPU **core** temperature in integer **milli-celsius** (celsius × 1000). `nvidia-smi` reports celsius possibly as a fraction (e.g. `77.25`); the value is stored as an exact integer milli-celsius (rounded, celsius × 1000) so no fractional reading is silently truncated (77.25 °C ⇒ `77250`). Not the CPU, memory junction, or hotspot sensor. |
| `gpu_power` | `milliwatts` | `power.draw` | Whole-device power draw. Not system power, the power limit, or a per-model figure. `nvidia-smi` reports watts (possibly fractional, e.g. `350.50`); the value is stored as an exact integer **milliwatt** (rounded, watts × 1000) so no fractional draw is silently truncated. |

Each is **optional and per-device**. A value the source does not supply is a `Reading` with `provenance=unavailable` and **`value: null`** (never a fabricated `0`), and that absence **never** discards the device's valid VRAM/identity readings nor downgrades the report `state`. The bounded `reason` distinguishes **two** causes (ADR 025 Amendment R-1.3):
- **`nvidia_metric_unsupported`** — this **source's response** does **not provide** the metric: a "not a value" marker (`N/A`, `[N/A]`, `Not Supported`, `[Not Supported]`), an empty cell, or a **missing** column (the legacy 7-field query returns no extended column). A fact about **this source's response**, not a measurement error, and **not** a proven hardware capability limitation — a driver may omit a field for reasons beyond the absence of the sensor, so the UI presents it as "unavailable", never as "hardware not supported".
- **`nvidia_metric_invalid`** — the source returned a **present but unusable** value (non-numeric, negative, or outside the value's representable range). This is **not** "unsupported hardware" — the driver answered, but the answer could not be trusted.

A **measured zero** (e.g. `gpu_util: 0`) is a real value, not `null`. The metric's `sampled` capability is `true` only when at least one device actually obtained a **valid** value for it (an invalid one is not sampled). **No subprocess is added** for these fields, and the mandatory VRAM field validation is unchanged. **Older-driver compatibility:** if the extended query is rejected by an older `nvidia-smi` (recognized unrecognized-field signature, marker-gated, not a blind retry), the provider re-runs the legacy 7-field query **once** under the same shared deadline so the VRAM-only sample is preserved and the extended metrics report as `unavailable` with `nvidia_metric_unsupported`.

A `Reading`:

| Field | Type | Note |
|-------|------|------|
| `value` | int64\|null | A real number when `measured`/`estimated` (a **measured zero IS a value**); **`null` when `unavailable`** — never `0` or `-1` as a placeholder. |
| `unit` | string | `bytes` (memory, MiB × 1024 × 1024) / `percent` (utilization) / `count` (logical cores) / `millicelsius` (GPU temperature, integer milli-celsius = celsius × 1000) / `milliwatts` (GPU power draw, an exact integer unit so a fractional watt source is preserved without truncation). |
| `provenance` | string | `measured` (driver/OS counter) / `estimated` (named formula) / `unavailable`. |
| `source` | string | Counter/source, e.g. `nvidia-smi memory.used`. |
| `reason` | string | Bounded; why unavailable / how estimated (omitted when empty). |

**The `system` object** (RES-03B; present only when the system provider succeeded):

| Field | Type | Semantics |
|-------|------|-----------|
| `ram.total` | `Reading` (`bytes`) | Total physical RAM. **Core measurement** — the provider is `ok` only when this was obtained. Measured on all three OSes. |
| `ram.available` | `Reading` (`bytes`) | Allocatable RAM. Measured on Windows (`ullAvailPhys`) and Linux (`MemAvailable`; kernels < 3.14 without it ⇒ `unavailable`, reason `memavailable_not_present`). **Estimated** on macOS: `(free+inactive+speculative)*page_size` from `vm_stat`. |
| `ram.used` | `Reading` (`bytes`) | **Always `estimated`**: the named formula `system_ram_total - system_ram_available`. When either dependency was not sampled, `used` is `unavailable` (reason `ram_dependency_unavailable`) — never computed against a fabricated zero. |
| `cpu.logical_cores` | `Reading` (`count`) | Online logical CPU count. Measured (Windows `GetActiveProcessorCount`, Linux sysfs `online` with `/proc/cpuinfo` fallback, macOS `hw.logicalcpu`). |
| `cpu.utilization` | `Reading` (`percent`) | Integer busy percent (0–100, nearest) between two counter reads **inside the request**: Windows `GetSystemTimes` / Linux `/proc/stat` with a fixed **250 ms** window; macOS `top -l 2 -n 0` (second-sample rate, `100 − idle`). A zero/regressing counter delta ⇒ `unavailable` (`counter_delta_invalid`), never a fabricated number. |

System RAM is a **distinct memory kind** and is never summed with any GPU memory (ADR 026 D-4). Per-OS sources and bounds:

| OS | RAM total / available | Cores | CPU utilization | Children |
|----|----------------------|-------|-----------------|----------|
| Windows | `GlobalMemoryStatusEx` (measured) | `GetActiveProcessorCount(ALL_PROCESSOR_GROUPS)` | `GetSystemTimes` ×2, 250 ms window | none |
| Linux | `/proc/meminfo` `MemTotal` / `MemAvailable` (measured) | `/sys/devices/system/cpu/online`, fallback `/proc/cpuinfo` | `/proc/stat` aggregate `cpu` ×2, 250 ms window (idle = idle+iowait) | none |
| macOS | `sysctl hw.memsize` (measured) / `vm_stat` (**estimated**) | `sysctl hw.logicalcpu` | `top -l 2 -n 0` (bounded read-only child) | `vm_stat`, `top` |
| other | `unavailable`, reason `platform_not_supported` | — | — | — |

All system failure reasons are **bounded tokens** (e.g. `proc_meminfo_not_found`, `meminfo_malformed`, `globalmemorystatusex_failed`, `getsystemtimes_failed`, `sysctl_hw_memsize_failed`, `vm_stat_not_found`, `vm_stat_malformed`, `top_not_found`, `top_output_malformed`, `measurement_timeout`, `counter_delta_invalid`) — never raw file or process text. macOS children run directly with `[]string` args (no shell) under the same **5 s** sample deadline with kill + bounded I/O closure.

**The `processes` entries** (RES-05A, Amendment A-026-1; one per tracked launch in an emitted state):

| Field | Type | Note |
|-------|------|------|
| `instance_id` / `model_id` / `runtime_id` | string | **Always present** — launch join keys, the same IDs as the Instances API. |
| `pipeline_id` / `pipeline_entry_id` | string | Present only for pipeline-launched instances (`omitempty`); absent otherwise. |
| `pid` | int | A **fact of the launch record**, not a claim that the PID is currently this instance's process — aliveness/identity is decided per sample by the OS check above. |
| `resources` | object | Always contains exactly `process_rss` (bytes). `measured` + real value when identity confirmed and the counter read; otherwise `unavailable` + **`null` value, never `0`** + bounded reason. |

Bounded per-entry `reason` vocabulary (`provenance=unavailable`): `pid_not_assigned` · `process_exited` · `identity_mismatch` · `identity_unconfirmed` · `counter_unavailable`; provider-wide absence on an unsupported OS is the `unavailable` state with `platform_not_supported` (no entries). Per-entry failures **never** abort the pass or downgrade the report: a completed enumeration with all entries unavailable is still `state=ok` with `process_rss sampled=false`.

Per-OS RSS sources: Windows `K32GetProcessMemoryInfo.WorkingSetSize` (kernel32) through the same identity handle; Linux `/proc/<pid>/status VmRSS` × 1024 after verify → read → re-verify; macOS/other: not supported in this slice. **Residual risk (documented):** the Windows and Linux compositions are *high-confidence*, not absolute — a PID reuse can theoretically coincide on all of PID, image path, and start time (and Linux quantizes the start-time anchor to whole seconds); the API makes **no absolute foreign-attribution guarantee**. The attribution is **accounting, not ownership**: RSS is memory-kind data and is **never summed** with system RAM or GPU memory figures.

**The `association` object** (R-3.1 — observed GPU↔process mapping; present whenever an association-capable provider is wired):

| Field | Type | Note |
|-------|------|------|
| `status` | string | **`observed`** (≥1 verified association), **`none_observed`** (the association source sampled OK but reported no GoAl process holding a GPU — a healthy empty, **NOT an error**), or **`unavailable`** (no source / the source broke / a vendor without a compute-apps source). A healthy empty (`none_observed`) is **never conflated** with a source error (`unavailable`) (D-8). |
| `rows` | array | **Empty array, never `null`** when `none_observed` / `unavailable`. One entry per verified GoAl instance → GPUs association. |
| `reason` | string | Bounded; present only when `status=unavailable` (e.g. `nvidia_compute_apps_unavailable`), never raw process text. |

`rows[]` entry — one **verified** GoAl instance → GPUs association (many-to-many: one process may list several GPUs, and one GPU may appear under several processes; no 1:1 collapse):

| Field | Type | Note |
|-------|------|------|
| `instance_id` / `model_id` / `runtime_id` | string | Always present — the same IDs as the Instances / `processes[]` APIs; **duplicate instances of one model are distinct rows**, never merged. |
| `pipeline_id` / `pipeline_entry_id` | string | Present only for pipeline-launched instances (`omitempty`). |
| `owned` | array | **R-3.1B additive, always present**: the instance's confirmed process tree — the root PID first (`role: "root"`), then every confirmed owned descendant (`role: "descendant"`) with its OWN observed `executable` path and its own per-process `memory` RSS reading (never summed into the model's RAM figure). A platform without a confirmed ownership mechanism lists the root only. |
| `pid` | int | The PID the compute-apps source reported **and** that passed the identity check. |
| `matched_pids` | array | **R-3.1B additive**: the OS PIDs the compute-apps source actually observed holding a GPU for this instance — the root PID and/or confirmed owned descendants. `pid` stays the instance root PID for compatibility with existing clients. |
| `process_name` | string | The source-reported executable name, a **display hint only** — identity was decided by the kill-tier composition (executable path + start-time present both sides, bounded tolerance), **never by a bare PID or a process name**. |
| `gpus` | array | **Non-empty** (≥1 GPU). One edge per (instance, GPU). |

`gpus[]` edge — one (GPU ↔ process) association:

| Field | Type | Note |
|-------|------|------|
| `device_id` | string | The GPU's **stable vendor-namespaced identity** (NVIDIA UUID) — matches a `devices[].device_id`; survives reboot / re-indexing. |
| `gpu_index` / `gpu_name` | int / string | Current enumeration position + product name, **resolved from `devices[]` by `device_id`** for display. An edge whose UUID is not among the enumerated devices (a transient the two samples saw differently) keeps an **empty** index/name — the association is still shown, keyed by its stable `device_id`, never dropped and never attributed to a different GPU. |
| `memory` | `Reading` (`bytes`) | Per-(GPU,process) used VRAM **when the source reports it**. On Windows WDDM `nvidia-smi … used_gpu_memory` commonly returns `[N/A]` ⇒ `provenance=unavailable` + **`value: null`** + reason `nvidia_compute_apps_memory_unavailable` — **never a fabricated `0`**, and the association itself is preserved (the missing VRAM does not drop the edge). A **measured zero IS a value**. Per-process VRAM is never derived from a whole-device delta (D-9). |

**Association semantic limits (recorded, ADR 025 D-9 / BACKLOG R-3.1):**

- An observed association is a **measured fact, never an ownership or placement claim** — it does not say the instance's model layers live on or are computed by an associated GPU, and it is **not** conflated with configured GPU affinity or with per-device utilization.
- The association source is a **separate provider**: its `unavailable` outcome is decoupled from the aggregate report state (it never pushes the report to `partial` / `measurement_failed`), so a compute-apps failure can **never break the main GPU telemetry** (R-3.1). An **absent** association does **not** prove absence of GPU use.
- Process identity uses the same kill-tier composition as the RSS path; a PID reuse / exit / restart that races the sample drops the edge (never re-maps a stale process). **Unrelated OS processes are excluded** — only GoAl-launched, identity-verified instance processes appear.
- **Vendor-neutral by model**: today the only compute-apps source is `nvidia-smi`; a vendor without one reports `unavailable` (the UI falls back to the per-device view). The join + identity logic is source-agnostic and would serve any future vendor's compute-apps source without an ADR change.
- **Windows WDDM hosts — the PDH per-process GPU counter family is NOT a source** (physical diagnostic 2026-12-05, Owner host, 2× RTX 5060 Ti, full record in the ROADMAP dated layer): the PDH `GPU Process Memory` counters (the same family Task Manager's per-process GPU columns derive from) did not reflect actual per-process GPU consumption — every `llama-server` instance reported an identical 270 336 B for Dedicated / Local / Total Committed while adapter-level Dedicated Usage reached ≈ 23.81 GiB, and the host's own cross-check flagged per-process Dedicated Usage as unreliable on this driver/OS. Per-edge VRAM therefore comes **only** from the compute-apps source (`used_gpu_memory`; `[N/A]` ⇒ unavailable, never `0`), and **no Windows PDH provider is introduced into production** on the strength of these data.

**Three-level capabilities** (per provider, per metric, determined within the current request from the same single sample):

- `supported` — static design fact: can this provider type measure the metric in principle? Changes only when the provider implementation changes.
- `available` — is the measurement source present and addressable (the provider's existing source discovery)? A source reported absent (`unavailable`) ⇒ `available=false`; a source present but whose measurement transiently broke ⇒ `available=true`.
- `sampled` — did this sample actually obtain a value?

A **transient measurement failure never changes `supported` or `available`** — it only makes the metric not `sampled` and drives the report state. **Binary discovery is not a driver-health guarantee**: a found-but-failing source is `available=true`, `sampled=false`, state `measurement_failed`.

**Current scope (RES-03A + RES-03B + RES-05A + R-3.1).** The NVIDIA GPU provider, the system RAM/CPU provider, the **process RSS attribution provider** (Windows/Linux; read-only, request-scoped) and the **R-3.1 GPU↔process association provider** (observed, many-to-many, `nvidia-smi` compute-apps source) are wired. AMD / Intel / Apple GPU providers and per-process CPU are **future / out-of-scope slices** (Amendment A-9). As on the legacy endpoint, every **device** value is a **whole-GPU total** with no per-component **ownership** (ADR 025 D-9 preserved); the R-3.1 association adds an **observed** process↔GPU edge (with a per-edge VRAM reading only where the source reports one), which is a measured fact — **not** per-instance VRAM ownership, and never conflated with affinity, utilization, or model placement. Monitoring stays separate from process management, model launch and scheduling (ADR 026 D-1): this endpoint never starts, stops or signals anything; the process and association providers read OS counters / the `nvidia-smi` source through read-only handles/files and never manage `exec.Cmd`.

## Instances (processes)

Instances are running processes created from models.

| Method | Path | Auth | CSRF | Description |
|--------|------|------|------|-------------|
| `GET` | `/api/v1/instances` | Yes | — | List all instances. |
| `GET` | `/api/v1/instances/{id}` | Yes | — | Instance detail. |
| `GET` | `/api/v1/history` | Yes | — | List terminal instances (repository-backed, persists across restart). |
| `POST` | `/api/v1/instances/start` | Yes | Yes | Start a new instance from a model. |
| `POST` | `/api/v1/instances/{id}/stop` | Yes | Yes | Stop an instance. Returns `409` with `code=conflict`, `error=launch_in_flight` if the instance is in `pending` state (launch not yet complete), `404` with `error=instance_not_found` if this process has no controller for the id. See [Lifecycle error mapping](#lifecycle-error-mapping). |
| `POST` | `/api/v1/instances/{id}/restart` | Yes | Yes | Restart an instance: the old process is stopped and a new one is started under the **same InstanceID** (pipeline attribution preserved). Restart re-resolves the **current** launch configuration: `Model.Args` + `Model.Environment`, the runtime (executable/working directory/environment) of the current `Model.RuntimeID`, and, for pipeline-owned instances, the owning entry's `Args` override (all-or-nothing). Two independent causes refuse a restart with `409` `code=conflict`, `error=not_restartable`, and the frozen launch snapshot is never relaunched: **(a) attribution cannot be re-resolved** — a pipeline-owned instance whose persisted record carries no pipeline entry id (legacy attribution); both layers that derive the restart owner from the target refuse it (the application service, and `instanceOwner` inside the Supervisor's restart entry), and the model/runtime restart preflight (`PreflightRestart`) applies the same rule, so whichever layer catches it first the caller sees this one bounded class; **(b) the target's state is not restartable** — restart accepts only `running`, `stopping`, `exited` and `failed`, so `stale`, `orphan` and `unknown` are refused by the state gate however well the configuration resolves ([ADR 017](adr/017-unified-launch-arbitration.md) D1, `checkRestartTarget`). A model, runtime or owning pipeline/entry that is simply absent is **not** one of these causes: it is outside the classified lifecycle vocabulary, so the endpoint keeps its bounded `500`. In ordinary operation a `stale` id does not even reach the state gate — the `stale`-producing paths register no controller, so the lookup fails earlier as `404` `instance_not_found`; `409` `not_restartable` for `stale` is reachable only while this process still holds a `stale` controller. Returns `409` with `code=conflict`, `error=launch_in_flight` if the instance is in `pending` state. |
| `POST` | `/api/v1/instances/{id}/dismiss` | Yes | Yes | Dismiss an orphan instance (transitions `orphan` → `stale`). No process is touched. |
| `POST` | `/api/v1/instances/{id}/kill` | Yes | Yes | Terminate an orphan process (destructive, ADR 008). Strict identity re-verification before every signal; `orphan`-only. |

### The `state` field is a live projection, not the durable record

`GET /api/v1/instances` and `GET /api/v1/instances/{id}` project the supervisor's **published immutable lifecycle view** for each controller ([ADR 021](adr/021-lifecycle-state-observability-view.md)), so the transitional `stopping` state is readable — with the same `pid` and `executable` the instance had while running — **while the managed OS process is still alive**, and the collection and the item route cannot disagree mid-stop. Consequences that belong to the observable contract:

- **Live and durable states legitimately differ.** While a stop is in progress the API reports `stopping` and the persisted record — and therefore `GET /api/v1/history` — still reports `running`; the terminal state is written when the process is observed to have exited. ADR 021 moved no persist call and reordered none.
- **`Stop` stays synchronous.** `POST /api/v1/instances/{id}/stop` still answers `200 {"status":"stopped"}` only after the process is gone: no `202`, and ADR 021 adds no field to any request or response. The transitional state is visible on the *read* routes during a stop; it is never implied by the stop response.
- **`stopping` is read, not inferred.** The Web UI badge comes from these routes; nothing about the transitional state is fabricated or guessed in the browser.
- **`GET /api/v1/pipelines/{id}` is not an instance-state source.** Its `models[].state` is a projection gated on "running or starting", so it reports `stopped` for an instance that is `stopping` — both before and after ADR 021. Use the two instance routes above.

### POST /api/v1/instances/{id}/kill

Terminate an orphaned process. Requires auth + CSRF. Per [ADR 008](adr/008-recovery-kill-orphan.md), the process identity (executable path + start time) is **strictly re-verified immediately before every destructive syscall** — a missing or mismatched start-time anchor refuses the kill (no PID-only kill exists). Unix: `SIGTERM` → 5 s grace → re-verify → `SIGKILL` only if still alive and still identity-matching. Windows: immediate `TerminateProcess` (no graceful phase).

A successful transition to `stale` requires a **confirmed** process state; an unconfirmable termination never reports success (the `orphan` state is preserved and the attempt is retriable).

Response 200 (process terminated, exit confirmed):
```json
{ "status": "killed", "method": "sigterm" }
```
`method` is `sigterm`, `sigkill` (Unix) or `terminateprocess` (Windows). The instance transitions to `stale` with `recovery_reason=killed-by-user`, `exit_class=killed`.

Response 200 (PID already gone before any signal; nothing was killed):
```json
{ "status": "reconciled", "reason": "pid-gone" }
```
The instance transitions to `stale` with `recovery_reason=pid-gone` and unset `exit_class`.

Refusals (the `orphan` state is preserved with a persisted `last_error` diagnostic; audited `instance.kill` with `outcome=refused`):

| Status | `code` | `reason` | Meaning |
|--------|--------|----------|---------|
| `409` | `conflict` | `identity-unconfirmed` | Identity re-verification failed (path/start-time mismatch or start time unavailable). |
| `403` | `forbidden` | `insufficient-privilege` | The OS denied the terminate right (EPERM / access denied). |
| `500` | `internal_server_error` | `unconfirmed` | The termination outcome could not be confirmed (process still visible). |

Case G (no audit event): `409` if the instance is not in `orphan` state, `404` if not found, `400` if the ID is missing.

### Launch-in-flight guard

Two related rules use the `launch_in_flight` error:

1. **Pending-state protection:** When an instance is in `pending` state (slot acquisition or spawn not yet complete), lifecycle operations that would race the in-flight launch are refused.
2. **Single-in-flight-per-model contract:** A model may have at most one instance in an in-flight state (`pending`, `starting`, `running`, or `stopping`) at any time. Attempting to start a model that already has any in-flight instance is refused.

Both return:

```json
{ "error": "launch_in_flight", "code": "conflict" }
```

Affected endpoints:
- `POST /api/v1/instances/{id}/stop` — refuses to stop a pending instance (rule 1).
- `POST /api/v1/instances/{id}/restart` — refuses to restart a pending instance (rule 1).
- `POST /api/v1/models/{id}/start` — refuses if the model already has any instance in `pending|starting|running|stopping` state (rule 2).
- `POST /api/v1/models/{id}/stop` — refuses if a pending instance of the model exists (rule 1).
- `POST /api/v1/models/{id}/restart` — refuses if a pending instance of the model exists (rule 1).

The `pending` state is never terminal. A pending instance transitions to `starting` once the concurrency slot is acquired and the process spawn begins. Multi-instance/replica-per-model semantics are a future product decision and are not supported by the current contract.

### Lifecycle error mapping

Every single-target lifecycle endpoint (`instances/start`, `instances/{id}/stop|restart`,
`models/{id}/start|stop|restart`, `runtimes/{id}/action/stop|restart`) classifies the process layer's
failure by **sentinel identity** — never by message text — into one bounded `error` token. The tokens
are the client-visible vocabulary; raw Go error text never appears in a classified response.

| Status | `code` | `error` | Meaning |
|--------|--------|---------|---------|
| `503` | `service_unavailable` | `launch_aborted` | Shutdown won after the launch was admitted (RB-015b); nothing was spawned and no record persists. Retry after restart. |
| `503` | `service_unavailable` | `shutting_down` | Shutdown won before admission; the launch was rejected. |
| `500` | `internal_server_error` | `launch_persist_failed` | The process started but its record could not be persisted (ADR 016). |
| `500` | `internal_server_error` | `termination_unconfirmed` | Termination could not be confirmed; no success is reported. |
| `500` | `internal_server_error` | `rollback_failed` | A failed launch could not be rolled back completely. |
| `404` | `not_found` | `instance_not_found` | This process has no controller registered for the requested instance id. |
| `409` | `conflict` | `not_restartable` | Restart refused for one of two independent causes: pipeline-entry attribution cannot be reconstructed (a legacy-attributed pipeline instance), or the target's state is outside the restartable set — `running`, `stopping`, `exited`, `failed` are accepted, `stale`, `orphan` and `unknown` are refused by the state gate regardless of re-resolution (ADR 017 D1). An absent model, runtime, pipeline or entry is not classified here; the endpoint keeps its bounded `500`. See `POST /api/v1/instances/{id}/restart`. |
| `409` | `conflict` | `already_running` | `instance.start` (ADR 024 D-12) refused: the target is `running` or `stopping`. A start never stops a live generation; the refusal is decided inside the ADR 017 start gate under the arbitration lock, so no mutation of the running instance can occur. |
| `409` | `conflict` | `orphan` | An orphan record holds this model's identity. |
| `409` | `conflict` | `launch_in_flight` | See the launch-in-flight guard above. |

Precedence inside a multi-cause error (a restart can join several causes): the `500` server class wins
over `503` and `409`; `503` wins over `409`; inside the `500` class `launch_persist_failed` is reported
first, because persisting the launch is the cause the operator acts on. This canonical order
(`500 > 503 > 409`) is the same for the pipeline group classification below: an internal
persistence/termination/rollback cause in a group aggregate is never demoted to a retry-later `503`.
An error of a class outside this table keeps the endpoint's previous plain `500` with the error text.

The `ErrGroupCleanupUnconfirmed` sentinel (an unconfirmed process-group cleanup after a stop — MMRR-004 / Cycle C Q1) is **not** one of the classified classes: a single-target stop that ends with it answers the plain `500` carrying the sentinel text (`process group cleanup unconfirmed: …`). It is recorded on the instance's `LastError` warning channel WITHOUT reclassifying the leader's exit class, and it is never presented as a successful cleanup. A pipeline-group request whose aggregate carries it is classified by the group rules below (`pipeline_stop_incomplete` / `pipeline_restart_incomplete`).

`503` responses carry no `Retry-After`; the client learns completion from `GET /api/v1/instances`.

### Pipeline group lifecycle results

A pipeline start/stop/restart is best-effort and sequential, so a request that could not complete every
entry is **not** a bare success:

- The body keeps its full per-entry payload and gains the flat error keys: `code` plus `error`, where
  `error` is the aggregate class token — `shutting_down` when a shutdown class caused the aggregate,
  otherwise `pipeline_stop_incomplete` / `pipeline_restart_incomplete` for the phase that failed.
- Per-entry `error` (and, for stop, a new `failures:[{instance_id, reason}]` array) carries a frozen
  reason class: `launch-in-flight`, `instance-gone`, `persistence-failed`, `termination-unconfirmed`,
  `shutting-down`, `resolve-failed`, `start-failed`, `stop-failed`.
- HTTP status follows the aggregate classification: `500` for the persistence/termination/rollback
  class, `503` when a shutdown class is the cause, `409` for other failures, `200` when nothing failed.
- `start` promotes the request only for the shutdown class: an entry that simply failed to launch
  (`no-runtime`, `model-missing`, `start-failed`) or was skipped as `already-running` /
  `orphan-skipped` stays a `200` with the outcome in `results`, per ADR 010 acceptance. Every `stop`
  entry failure is promoted, because a pipeline that is not fully stopped is not the state the caller
  asked for; a `restart` is promoted by a stop-phase failure, while its start-phase outcomes follow the
  `start` rule above — which is why a promoted group `start` always carries
  `code=service_unavailable`, `error=shutting_down`.
- Nothing is rewound: instances that did stop (or start) stay reported as stopped/started, and
  `stopped_instance_ids` lists only genuinely stopped instances.
- `restart` runs its forward start phase even when the stop phase failed, so `start_results` always
  covers every entry while the status and flat keys describe the stop-phase failure.

### Instance logs

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/instances/{id}/logs` | Yes | — | Historical logs for instance (query with filters). |
| `GET` | `/api/v1/instances/{id}/logs/stream` | Yes | — | SSE log stream for instance. |

### POST /api/v1/instances/cleanup

Mass-delete terminal (non-active) instances. Requires auth + CSRF.

Request body:
```json
{ "mode": "all_terminal" }
```

Modes: `all_terminal`, `older_than_7d`, `older_than_30d`, `selected` (requires `ids` array).

Response 200:
```json
{ "status": "cleaned", "deleted": 5 }
```

A successful cleanup has two effects:

- the matching terminal history records are removed from the repository, and
- the corresponding **safe terminal** controllers are reconciled out of the current Supervisor registry.

After a successful cleanup a cleaned `InstanceID` is no longer Supervisor-addressable:
`GET /api/v1/instances/{id}` reports `404`, and the lifecycle operations follow the existing
unknown-instance contract — see [Lifecycle error mapping](#lifecycle-error-mapping): Stop and Restart,
including the restart preflight, return `404` with `code=not_found`, `error=instance_not_found`.

Only safe terminal controllers are affected. Cleanup never removes an active instance's process
ownership, and active records are never deleted. Cleanup is **explicit**: no terminal record or
controller is evicted automatically, so controllers of instances that were not cleaned stay registered
until a cleanup that selects them or until the GoAl process ends.

### Historical terminal restart is process-scoped

Restarting a **terminal** `InstanceID` (`POST /api/v1/instances/{id}/restart`) is a **process-scoped**
capability:

- it may remain available while the terminal controller is still registered in the current GoAl process
  **and** its history record has not been explicitly cleaned;
- it is **not** guaranteed across a GoAl process restart — history records persist in the repository
  (`GET /api/v1/history`), but GoAl does not reconstruct restart-capable controllers from them;
- explicit cleanup removes that historical `InstanceID`'s restart capability together with its record.

### POST /api/v1/runtimes/{id}/replace

Rebind all models from the given runtime to a new runtime, then delete the old one. Requires auth + CSRF.

Request body:
```json
{ "new_runtime_id": "rt-new-id" }
```

Response 200:
```json
{ "status": "replaced", "models_moved": 3 }
```

### POST /api/v1/runtimes/{id}/cascade-delete

Delete the runtime and all models referencing it. Instance history is preserved. Requires auth + CSRF.

No request body.

Response 200:
```json
{ "status": "deleted", "models_deleted": 2 }
```

## Runtimes

Runtime `environment` values are write-only. Runtime read and mutation
responses never return the values; they return sorted `environment_keys`
instead. On `PUT`, the legacy `environment` field is rejected (400); environment
changes use `environment_patch` — an array of `{key, action, value?}` operations
(`action` ∈ `"set"|"delete"`). Omitting `environment_patch` preserves all existing
keys (KEEP). `set` on an existing key replaces the value; `set` on a new key adds
it; `set` with `value:""` stores an empty string; `delete` removes the key.
Runtime environment values remain available internally for process launch.

| Method | Path | Auth | CSRF | Description |
|--------|------|------|------|-------------|
| `GET` | `/api/v1/runtimes` | Yes | — | List runtimes. |
| `GET` | `/api/v1/runtimes/{id}` | Yes | — | Get runtime. |
| `POST` | `/api/v1/runtimes` | Yes | Yes | Create runtime. |
| `PUT` | `/api/v1/runtimes/{id}` | Yes | Yes | Update runtime. |
| `DELETE` | `/api/v1/runtimes/{id}` | Yes | Yes | Delete runtime. |
| `POST` | `/api/v1/runtimes/{id}/action/{action}` | Yes | Yes | Legacy action endpoint. `start` is **retired** — it returns `410 Gone` (callers must use `POST /api/v1/models/{id}/start`). `stop` and `restart` remain supported. |
| `GET` | `/api/v1/runtimes/health` | Yes | — | Health of all runtimes (instance-based). |
| `GET` | `/api/v1/runtimes/health/{id}` | Yes | — | Health of specific runtime. |

## Models

Models are configured launch definitions combining a runtime with launch arguments and environment.

| Method | Path | Description |
|--------|------|-------------|
| GET | /api/v1/models | List all models |
| GET | /api/v1/models/{id} | Get a model |
| POST | /api/v1/models | Create a model |
| PUT | /api/v1/models/{id} | Update a model |
| DELETE | /api/v1/models/{id} | Delete a model |
| POST | /api/v1/models/{id}/start | Start an instance. Returns `409` with `code=conflict`, `error=launch_in_flight` if an in-flight instance of this model already exists; other lifecycle failures follow [Lifecycle error mapping](#lifecycle-error-mapping). |
| POST | /api/v1/models/{id}/stop | Stop active instances. Returns `409` with `code=conflict`, `error=launch_in_flight` if a pending instance of this model exists; other lifecycle failures follow [Lifecycle error mapping](#lifecycle-error-mapping). |
| POST | /api/v1/models/{id}/restart | Restart. Returns `409` with `code=conflict`, `error=launch_in_flight` if a pending instance of this model exists; other lifecycle failures follow [Lifecycle error mapping](#lifecycle-error-mapping). |
| GET | /api/v1/models/{id}/status | Get instance status |
| POST | /api/v1/models/{id}/activate | Enable autostart |
| POST | /api/v1/models/{id}/deactivate | Disable autostart |
| POST | /api/v1/models/{id}/resolve | Preview resolved command |

Model environment values are write-only: they are accepted on create (full map)
and update (`environment_patch` per-key ops) but never returned in API responses.
Only `environment_keys` (the list of variable names) is exposed. Omitting
`environment_patch` on update preserves existing keys.

**Resolve endpoint and variable resolution (ADR 014).** `POST /api/v1/models/{id}/resolve`
resolves `${VAR}` references in the model's launch-consumed fields before returning
the command. On success (200), `executable`, `args`, and `workingDirectory` are fully
resolved. On variable-resolution failure, the endpoint returns **400** with a bounded
diagnostic:

- `{"error":"model.args[1]: undefined variable MY_PATH"}` — valid reference, no value
- `{"error":"runtime.executable: invalid variable reference \"${1BAD}\""}` — malformed syntax

These are client/configuration errors (400), not server errors (500).

## Commands (ADR 024, Stage 1)

A thin command-dispatch point that **names** an action and **delegates** it to the service that already performs it. It holds no lifecycle logic of its own: the entire lifecycle (start, stop, restart; model- and pipeline-owned) is reached only by delegating to `InstanceService` / `PipelineService`, which in turn reach the single ADR 017 arbitration boundary (`Supervisor.AdmitAndStart` / `Stop` / `RestartWithLaunch` / `StartInstance`). There is no second supervisor and no lifecycle duplication. `instance.start` (ADR 024 D-12) is the one command **without** a per-object route twin: it starts an existing terminal instance on its **same InstanceID** through the ADR 017 start gate (`Supervisor.StartInstance`) and never through `AdmitAndStart` (no second instance record is created).

| Method | Path | Auth | CSRF | Description |
|--------|------|------|------|-------------|
| `POST` | `/api/v1/commands/execute` | Yes | Yes | Dispatch one Stage 1 command. The closed Stage 1 vocabulary is exactly `{ model.start, model.stop, model.restart, instance.start, instance.stop, instance.restart, pipeline.start, pipeline.stop, pipeline.restart }`. |

**Request body** (`application/json`):

```json
{ "command": "model.start", "targetId": "<model-id>" }
```

- `command` — the command name (exact, case-sensitive match against the Stage 1 vocabulary).
- `targetId` — the **object ID**: the **model ID** for `model.*` commands (the same identifier the existing `POST /api/v1/models/{id}/…` route carries in its path), the **instance ID** for `instance.*` commands (the same identifier the existing `POST /api/v1/instances/{id}/…` route carries in its path, and the one `pipeline.start` exposes per component), and the **pipeline ID** for `pipeline.*` commands (the same identifier the existing `POST /api/v1/pipelines/{id}/…` route carries in its path).

**Result — per command.** Every command returns the **same** success body and the **same** status + `code` as its per-object route, because it is the same delegated service call with the same classifier applied (ADR 024 D-10):

| Command | Success body (HTTP 200) | Lifecycle / group failures |
|---------|-------------------------|----------------------------|
| `model.start` | The started **instance-entry** body (environment nulled) — identical to `POST /api/v1/models/{id}/start`. | Shared [Lifecycle error mapping](#lifecycle-error-mapping): `409 launch_in_flight`, `503 shutting_down` / `launch_aborted`, `500 launch_persist_failed` / `termination_unconfirmed` / `rollback_failed`. |
| `model.stop` | `{ "status": "stopped" }` — identical to `POST /api/v1/models/{id}/stop`. A `pending` launch of the model returns `409 launch_in_flight`; every live instance is stopped. | Same shared [Lifecycle error mapping](#lifecycle-error-mapping). |
| `model.restart` | `{ "status": "restarted" }` — identical to `POST /api/v1/models/{id}/restart`. The whole in-flight target set is preflighted first (ADR 017 D1) then each target restarted. | Same shared [Lifecycle error mapping](#lifecycle-error-mapping). |
| `instance.start` | The started **instance-entry** body (environment nulled). Starts **exactly** the named instance **only when it is terminal** (`exited` / `failed`): the same **InstanceID** (same identity, no new record), a new PID, and the preserved `PipelineID`/`PipelineEntryID` attribution; the launch configuration is re-resolved from the current model/runtime (entry Args rule, as `instance.restart`). A **running** or **stopping** target is refused `409 already_running` — a start never stops a live generation (the gate is enforced atomically inside the ADR 017 arbitration boundary, ADR 024 D-12). | `409 already_running` (running/stopping target), `409 launch_in_flight` (`pending`/`starting`, or a start/restart already in flight), `409 not_restartable` (stale/orphan target, legacy attribution), `404 instance_not_found`, `503 shutting_down` / `launch_aborted` — the shared [Lifecycle error mapping](#lifecycle-error-mapping). |
| `instance.stop` | `{ "status": "stopped" }` — identical to `POST /api/v1/instances/{id}/stop`. Stops **exactly** the named instance (one component), never its siblings. | Same shared [Lifecycle error mapping](#lifecycle-error-mapping). |
| `instance.restart` | The restarted **instance-entry** body (environment nulled) — identical to `POST /api/v1/instances/{id}/restart`. The restarted instance preserves its **InstanceID** (same identity) with a new PID, through the ADR 017 boundary. | Same shared [Lifecycle error mapping](#lifecycle-error-mapping). |
| `pipeline.start` | The **same** `PipelineStartResult` aggregate body as `POST /api/v1/pipelines/{id}/start` (per-entry `status`: `started`, `already-running`, `orphan-skipped`, …). | Same group-failure status + `code` as the route (the `pipeline_*` tokens; 500/503/409 by precedence), with the aggregate body + shadowing `code`/`error` on an incomplete group. |
| `pipeline.stop` | The **same** `PipelineStopResult` aggregate body as `POST /api/v1/pipelines/{id}/stop` (reverse-order). | Same group-failure status + `code` as the route. |
| `pipeline.restart` | The **same** `PipelineRestartResult` aggregate body (stop phase then start phase) as `POST /api/v1/pipelines/{id}/restart`. | Same group-failure status + `code` as the route. |

**Command-surface errors** (inherent to this endpoint, no per-object-route analogue):

| Status | `code` | `error` | When |
|--------|--------|---------|------|
| `400` | `bad_request` | — | Malformed JSON body, or an empty `command` or `targetId`. |
| `400` | `unknown_command` | the rejected value | A `command` outside the Stage 1 vocabulary (e.g. `model.frobnicate`). The message names the rejected value; no stack trace. |
| `404` | `not_found` | `model not found` / `instance not found` / `pipeline not found` | The `targetId` does not resolve to a model (for `model.*`), an instance (for `instance.*`), or a pipeline (for `pipeline.*`). |

The `404 not_found` reclassification is the **one** deliberate place this surface differs from the existing per-object routes: the command layer re-runs the resolution and reports an unresolvable target as a bounded `404` before delegating, whereas the existing routes (unchanged) fall through to their previous behavior. The existing model/pipeline routes and their services are **not** modified (ADR 024 C-6).

**Audit (ADR 024 D-7/D-12, command-by-command parity).** No command emits a `command.execute` record. A command carries exactly the same audit behavior as its per-object route: `model.*` commands emit **no** audit event (the model routes are unaudited), `instance.stop` / `instance.restart` emit the **same** ADR 007 control-action event (same bounded detail — `instance_id`, identifier-only, no model-name or sibling identity) that the corresponding `POST /api/v1/instances/{id}/…` route emits, `pipeline.*` commands emit the **same** ADR 007 `pipeline.start` / `pipeline.stop` / `pipeline.restart` control-action event (same bounded counters, same user attribution, identifier-only) that the corresponding `POST /api/v1/pipelines/{id}/…` route emits — on success and on an incomplete group. `instance.start` has **no per-object route twin** (ADR 024 D-12): it is a command-surface-only action and emits the ADR 007 `instance.start` event **identifier-only** (`instance_id`; on failure the bounded lifecycle `error` token is added, never raw error text). The existing model-scoped `POST /api/v1/instances/start` route (which mints a **new** instance and records `model_id` + `instance_id`) is a different action, shares only the event name, and is **unchanged**. No existing `instance.*` / `pipeline.*` audit is disabled or bypassed. A unified, entry-point-independent control-action audit is a separate non-blocking follow-up (BACKLOG `G3-AUDIT-01`).

## Saved Commands (ADR 028, Stage 2)

A **saved command** is a named, persisted definition of one control action — one of the six `model` / `pipeline` × `start` / `stop` / `restart` combinations — that can be listed, edited, executed, and deleted through a dedicated CRUD surface. It is the Stage 2 of the ADR 024 command surface: where the [Commands (Stage 1)](#commands-adr-024-stage-1) endpoint names an action inline in the request, a saved command stores the `{name, target_type, action, target_id}` definition in the repository (schema v10) and dispatches it through the **same** transport-independent core, so an executed saved command is byte-identical to the equivalent direct command and reuses the same lifecycle protections and audit. The closed vocabulary is exactly `{ model.start, model.stop, model.restart, pipeline.start, pipeline.stop, pipeline.restart }` — `instance.*` commands remain available through the Stage 1 endpoint but are **not** savable (a saved `instance.*` definition is rejected `400` before dispatch).

| Method | Path | Auth | CSRF | Description |
|--------|------|------|------|-------------|
| `GET` | `/api/v1/commands` | Yes | — | List all saved commands as a bare JSON array (empty store → `[]`), each a `CommandResponse` (below). |
| `GET` | `/api/v1/commands/{id}` | Yes | — | One saved command, or `404 not_found`. |
| `POST` | `/api/v1/commands` | Yes | Yes | Create a saved command → `201 CommandResponse` + `command.create` audit. The target **must exist** of the selected type (`400` otherwise). |
| `PUT` | `/api/v1/commands/{id}` | Yes | Yes | Full replacement of the editable fields → `200 CommandResponse` + `command.update` audit (changed-field names). A missing command is `404 not_found`. |
| `DELETE` | `/api/v1/commands/{id}` | Yes | Yes | Delete one saved command → `200 {"status":"deleted"}` + `command.delete` audit. Allowed even on a missing-target command; a missing command is `404 not_found`. |
| `POST` | `/api/v1/commands/{id}/execute` | Yes | Yes | Execute a saved command. The response is **byte-identical** to the delegated Stage 1 control action (see the [Stage 1 result table](#commands-adr-024-stage-1)) and carries the same lifecycle error codes. A missing command or a missing target is `404 not_found`. |

The existing direct endpoint `POST /api/v1/commands/execute` (Stage 1) is **unchanged** and remains fully supported.

**`CommandResponse`** — the object returned by list / get / create / update:

```json
{
  "id": "cmd_…",
  "name": "Stop ComfyUI",
  "target_type": "model",
  "action": "stop",
  "target_id": "ent_…",
  "target_name": "ComfyUI",
  "target_missing": false,
  "created_at": "2026-12-01T10:00:00Z",
  "updated_at": "2026-12-01T10:00:00Z"
}
```

- `id` — the stable saved-command identifier (server-generated).
- `name` — the user-facing display name.
- `target_type` — `model` or `pipeline`.
- `action` — `start`, `stop`, or `restart`.
- `target_id` — the **stable** target identifier (the model or pipeline `id`). Never re-bound by name.
- `target_name` — the target's **current** display name, resolved live from repository state at read time and **never persisted** (empty when missing).
- `target_missing` — `true` when `target_id` no longer resolves to a target of `target_type` (the target was deleted, or the type is outside the closed set). A target **rename** never sets this: `target_name` simply tracks the new name.
- `created_at` / `updated_at` — RFC3339 timestamps.

**Write body** (`POST` / `PUT`), `application/json` — the four editable fields:

```json
{ "name": "Stop ComfyUI", "target_type": "model", "action": "stop", "target_id": "ent_…" }
```

**Validation (D-6).** `target_type`, `action`, and the `target_type` × `action` combination are a **closed set**: anything outside the six saved combinations is `400 bad_request`. On **create**, the `target_id` must resolve to an existing target of the selected type — a missing target is `400`. On **update**, the target is re-validated **only when `target_id` or `target_type` actually changes**; a name-only edit never requires repairing a missing target (so a command whose target was later deleted can still be renamed or have its action changed without touching the now-missing reference).

**Missing-target semantics (D-7).** A saved command whose target has since been deleted is preserved (no cascade) and reported with `target_missing: true` + empty `target_name` while keeping its stable `target_id` (no name-based re-binding). It remains listable, editable, and deletable; **executing** it returns `404 not_found`.

**Execute is accepted, not completed (D-10).** `POST /api/v1/commands/{id}/execute` dispatches the action and returns the delegated action's own acceptance body and status — it does **not** wait for, or assert, the target's lifecycle reaching a terminal state. The response and error contract are exactly the delegated Stage 1 action's (see the [Stage 1 result table](#commands-adr-024-stage-1)): e.g. `model.start` returns the started instance-entry body, a `pending` target returns `409 launch_in_flight`, a `pipeline.*` action returns the pipeline aggregate body, and so on.

**Audit (D-11).** The CRUD surface emits exactly one success-only, identifier-only event per mutation: `command.create` (on create), `command.update` (on update — detail carries the changed field names), and `command.delete` (on delete). There is **no** `command.execute` event: executing a saved command reuses the delegated Stage 1 action's audit (`model.*` emits none; `pipeline.*` emits the same ADR 007 lifecycle event a direct pipeline command emits, request-bound to the same actor/IP), so a saved execute is audited exactly like its direct counterpart. The attribution is resolved from the request's authenticated actor + TCP source IP and is operation-scoped on the context (no per-request state in the shared service).

## Instructions & Runs (ADR 029, backend I-3)

An **Instruction** is a declarative, versioned block-graph Definition (schema v10 `instructions` collection) executed server-side by the single ADR 029 Engine on demand. The **I-3** slice that introduced this API delivered the **backend only**; the management / run / result **UI** landed afterwards in **I-4** (see the [User Guide](USER_GUIDE.md#instructions)) and leaves the contract below **unchanged** — no endpoint, field or semantic was added or altered for it. Still absent: any MCP endpoint and any scoped API token. The **Visual Editor** shipped in the later ADR 029 slices (I-5A/I-5B) and adds **no endpoint of its own** — it writes the same Definition and layout surfaces documented below, so this contract is complete as published. Lifecycle side effects happen **only** through the existing Commands surface (`CommandService` delegation — accepted ≠ completed; there is no second lifecycle path).

| Method | Path | Auth | CSRF | Description |
|--------|------|------|------|-------------|
| `GET` | `/api/v1/instructions` | Yes | — | List all Definitions (`InstructionResponse`, empty store → `[]`). |
| `POST` | `/api/v1/instructions` | Yes | Yes | Create → `201 InstructionResponse` + `instruction.create` audit. `409` on a duplicate `name`, `400` on any definition/registry violation. |
| `GET` | `/api/v1/instructions/{id}` | Yes | — | One Definition (the administrative fetch — the full graph). `404 not_found`. |
| `PUT` | `/api/v1/instructions/{id}` | Yes | Yes | Full semantic replacement → `200` (re-read from the store) + `instruction.update` audit (changed field **names**). Revision +1 on a semantic change. `404 not_found`. Layout is **never** part of this body. |
| `DELETE` | `/api/v1/instructions/{id}` | Yes | Yes | → `200 {"status":"deleted"}` + `instruction.delete` audit. Hard delete, no cascade; recorded runs keep their snapshot. |
| `PUT` | `/api/v1/instructions/{id}/layout` | Yes | Yes | Body `{"layout":{…}}`; `{"layout":null}` (or absent) **clears** it. Layout-only changes **never** bump the revision + `instruction.layout` audit. Invalid bounds (zoom > 16, non-finite/huge coordinates, > 512 entries) → `400`. |
| `POST` | `/api/v1/instructions/{id}/runs` | Yes | Yes | Admit and start one run (body optional: absent / `{}` / `{"args":{…}}`). `200 {"run_id","instruction_id","state":"running"}` — the **admission receipt**: accepted ≠ completed. |
| `GET` | `/api/v1/runs` | Yes | — | All **active** (not yet settled) runs, sorted by run id. |
| `GET` | `/api/v1/runs/recent` | Yes | — | The bounded completed-run **history**, newest first. |
| `GET` | `/api/v1/runs/{id}` | Yes | — | One run record — live or archived. Unknown/expired → `404` with `run_not_found`. |
| `POST` | `/api/v1/runs/{id}/cancel` | Yes | Yes | Request cancellation → `200 {"run_id","state"}` + `instruction.run.cancel` audit. Idempotent while the run is active (a repeat cancel of an already-terminal run is a no-op); once the run left the active set (archived) or when unknown → `404 run_not_found`, even though `GET /runs/{id}` may still answer `200` with the archived record. |
| `GET` | `/api/v1/blocks` | Yes | — | The closed Block Registry vocabulary (8 MVP types), `type_id`-ascending. |
| `GET` | `/api/v1/blocks/{type_id}` | Yes | — | One block type contract. Unknown → `404`. |
| `GET` | `/api/v1/instructions/discovery` | Yes | — | Compact agent-facing discovery (see below). Optional `?q=` case-sensitive substring filter on name/title. |
| `GET` | `/api/v1/instructions/discovery/{name}` | Yes | — | Compact describe by machine name. A hidden (`agent_visible:false`) Definition answers **identically** to a missing one (`404 instruction not found: <name>`). |

**Definition write body** (`POST` / `PUT`), `application/json`:

```json
{
  "name": "stop-comfy", "title": "Stop ComfyUI", "description": "…",
  "inputs":  [{"name": "threshold", "type": "number", "required": true, "default": 10}],
  "output":  [{"name": "value", "type": "boolean"}],
  "blocks":  [
    {"id": "cond", "type": "goalm.logic.condition",
     "config": {"op": "ge", "left": "{{inputs.threshold}}", "right": 10}},
    {"id": "out1", "type": "goalm.output",
     "config": {"fields": [{"name": "value", "source": "{{blocks.cond.output.value}}"}]}}
  ],
  "edges":   [{"from": "cond", "from_port": "true", "to": "out1"}],
  "execution": {"timeout_seconds": 30, "max_steps": 128},
  "agent_visible": false
}
```

- `name` — machine handle, `^[a-z0-9][a-z0-9_-]{2,63}$`, unique case-sensitively (`409` on collision).
- `blocks[].config` — a JSON object validated per type by the Block Registry; exactly the ratified key set, `{{inputs.<name>}}` / `{{blocks.<id>.output.<field>}}` / `{{vars.<name>}}` references only (no expression language, no eval, no shell).
- `edges[].from_port` — mandatory `true`/`false` on edges leaving a condition block, forbidden elsewhere.
- `execution` — `timeout_seconds` 1–3600 (default 30), `max_steps` 1–256 (default 128); `0` means unset and is normalized on store.
- Definition transport bound: the request body is capped at 512 KiB (`413` beyond); the ratified serialized-Definition bound (256 KiB) is enforced by the service (`400 definition_too_large`).

**Run record** (`GET /api/v1/runs/{id}`, live or archived):

```json
{
  "run_id": "run_…_…", "instruction_id": "ent_…", "instruction_name": "stop-comfy",
  "revision": 1, "state": "succeeded",
  "inputs": {"threshold": 25},
  "steps": [{"block_id": "cond", "type": "goalm.logic.condition", "state": "succeeded",
             "started_at": "…", "finished_at": "…", "output": {"value": true}}],
  "result": {"value": true},
  "started_at": "…", "finished_at": "…"
}
```

- `state` ∈ `running | succeeded | failed | cancelled | timeout` — terminal decisions are first-wins and never rewritten.
- `steps[].state` ∈ `succeeded | failed | skipped` — a skipped block is a recorded non-execution (no fictitious output); every block executes at most once per run.
- `error` — the bounded failure reason token of a failed/timed-out/cancelled run (`run_cancelled`, `run_timeout`, `step_output_too_large: …`, `output_contract_unmet: …`, …).
- `result` — the structured output of the `goalm.output` block, checked against the declared output contract; absent when no output block ran and no contract is declared.

**Execution semantics (bounded).**

- **Admission**: at most one active run per instruction (`409 run_in_flight`) and at most 8 active runs globally (`409 run_limit_reached`). Admission failures are bounded `*APIError` codes: `403 permission_denied`, `404 not_found`, `400 bad_request` (definition/input violations — details sorted by input name), `409 conflict`.
- **Snapshot**: a run executes the admission-time Definition snapshot; later edits never affect it. The snapshot is **not** an infrastructure snapshot either — a delegated target may change mid-run and the delegate's own semantics decide the outcome (a saved Command is resolved **live** at block invocation).
- **Cancellation**: cooperative and immediate in state, bounded in effect. `cancel` marks the run `cancelled` at once, but a COMMAND block that already dispatched **cannot be recalled** — no completion guarantee is made for a delegated lifecycle action. Cancellation is addressable only while the run is in the active set: after archival (or for an unknown id) it answers `404 run_not_found`, even while `GET /runs/{id}` may still serve the archived record. The admission slot is released only when the run goroutine has actually exited (never while a delegated call still drains).
- **Timeout**: `execution.timeout_seconds` marks the run `timeout` at the deadline; the slot likewise waits for the goroutine.
- **History**: completed runs are kept **in memory only** (bounded: 50 runs / 24 h; active runs never evicted). There is no durable execution history and no new schema collection; after a restart the recent list is empty again.
- **Bounds**: step output 16 KiB, cumulative variables 64 KiB, structured result 64 KiB — each violation fails the run with its bounded token. Run args: ≤ 4096-char strings, ≤ 16 KiB per value; the run request body is capped at 1 MiB (`413`).
- Run request bodies: absent/`{}`/`{"args":{…}}`; unknown input keys, missing required inputs and type violations are `400 bad_request` with the bounded `details` list.

**Compact discovery (agent-facing).** `GET /api/v1/instructions/discovery[/{name}]` returns **only** `agent_visible:true` Definitions and **only** the compact representation: `id`, `name`, `title`, `description`, `inputs[]` (`name`/`type`/`required`), `outputs[]` (`field`/`type`), `agent_visible`. The full graph (blocks, edges, execution, layout) is **never** transmitted by ordinary discovery — it requires the administrative `GET /api/v1/instructions/{id}`. `agent_visible` gates discovery only; it is **not** a permission and never grants execution rights.

**Block Registry API.** `GET /api/v1/blocks` serializes the registry's own declarative metadata per type: `type_id`, `category`, `display` (i18n keys), `config_fields` (`name`, `type`, `required`, `binding_allowed`, `allowed_values`, `pattern`, `description_key`), `config_exactly_one_of`, `output_fields`, `ports`, `permissions`. An empty `config_fields` array means the type accepts only an empty config. The response is a pure metadata mapping — executable handlers, validation closures and any implementation internals are **never** disclosed, and no schema is duplicated in the handlers. The closed MVP vocabulary is exactly: `goalm.input`, `goalm.command.run_saved`, `goalm.command.dispatch`, `goalm.query.instances`, `goalm.query.resources`, `goalm.logic.condition`, `goalm.logic.set_variable`, `goalm.output`.

**Audit.** Definition mutations emit exactly one success-only, identifier-only event each: `instruction.create` (`id`, `name`), `instruction.update` (changed field names + `revision`), `instruction.layout` (`id`), `instruction.delete` (`id`). Runs emit `instruction.run` (`run_id`, `instruction_id`, `revision`) at admission and `instruction.run.cancel` (`run_id`, `instruction_id`) on cancellation. Inputs, results, steps and secrets are **never** recorded; delegated lifecycle actions are audited by the existing Commands surface only (no duplicated events). Engine shutdown emits **no** audit event.

**Downgrade limitation (schema v10).** The `instructions` collection is additive: a v9 file loads as v10 with an empty `instructions` collection and the load itself does not rewrite it — but ANY subsequent repository save writes `"schema_version": 10` (the unified writer is unconditional), so a v9 file materializes as v10 at the first save of any kind, not only at the first instruction mutation. A repository already carrying definitions, however, is **not downgrade-safe**: a pre-v10 binary silently ignores the unknown `instructions` key and drops the collection on its next save. Back up `goal_repo.json` before running an older build on a v10 repository.

## Pipelines

A **Pipeline** (ADR 010) is an ordered group of existing Models with a group lifecycle.
Instances it launches carry `pipeline_id`; stop/restart act only on those owned instances.
Per-model Args are all-or-nothing: a non-empty `args` array replaces the referenced model's
args entirely at launch; an empty/absent `args` uses the model's own args.

| Method | Path | Auth | CSRF | Description |
|--------|------|------|------|-------------|
| GET | /api/v1/pipelines | Yes | — | List pipelines: `id`, `name`, `active`, `created_at`, `updated_at`, ordered `models:[{id, model_id, model_name, args?, auto_start}]` (each entry has its own `id`; a Model may repeat across entries). |
| GET | /api/v1/pipelines/{id} | Yes | — | Pipeline detail + per-entry live status: `models:[{id, model_id, model_name, args?, auto_start}]` and `statuses:[{model_id, entry_id?, index, state, instance_id?, pid?, started_at?, auto_start, has_args_override}]`, resolved by `(pipeline_id, pipeline_entry_id)` with a legacy per-model fallback (ADR 013 D4). |
| POST | /api/v1/pipelines | Yes | Yes | Create `{name, active?, models:[{model_id, args?, auto_start?}]}` → `201`. A `model_id` **may repeat** (each becomes a distinct entry with a server-generated `id`); the client sends no entry `id`s. `400` on empty name, empty model list, empty or unknown `model_id`. `active`/`auto_start` default `false`. Note: `auto_start` is a legacy field — it round-trips for backward compatibility but is **ignored** for launch decisions (an `active` pipeline launches all entries). |
| PUT | /api/v1/pipelines/{id} | Yes | Yes | Update. `name`/`args`/`active`/`auto_start` always allowed; structural change = a different **entry-`id` sequence** (add/remove/reorder) → `409` while the pipeline has active owned instances. New entries use `id: ""` (server-generated). `auto_start` round-trips but is not a launch gate. |
| DELETE | /api/v1/pipelines/{id} | Yes | Yes | Delete. `409` while it has active owned instances; `404` on unknown id. Terminal instances keep their historical `pipeline_id`. |
| POST | /api/v1/pipelines/{id}/start | Yes | Yes | Start all entries sequentially in order (best-effort, per-entry launch gate + model-owner rule — ADR 013 D3). `200 {pipeline_id, results:[{model_id, entry_id?, index, status, instance_id?, error?}]}`. `status` ∈ `started|already-running|orphan-skipped|no-runtime|model-missing|failed`. Non-`200` only for the shutdown class; see [Pipeline group lifecycle results](#pipeline-group-lifecycle-results). |
| POST | /api/v1/pipelines/{id}/stop | Yes | Yes | Stop the entry's own active instances in REVERSE order (best-effort; per-entry attribution with legacy per-model fallback — ADR 013 D4). `{pipeline_id, results:[{model_id, entry_id?, index, instance_id?, stopped_instance_ids?, failures?:[{instance_id, reason}], status, error?}]}`. `status` ∈ `stopped|failed`; `failed` never claims an instance in `stopped_instance_ids`. A partial stop returns the same body with `code`/`error` at a non-`200` status. |
| POST | /api/v1/pipelines/{id}/restart | Yes | Yes | Reverse stop then ALWAYS forward start. `{pipeline_id, stop_results:[…], start_results:[…]}`; a stop-phase failure is reported with the same additive `code`/`error` keys and the start phase still runs. |

Lifecycle requests emit one `pipeline.start` / `pipeline.stop` / `pipeline.restart` audit
event each (bounded counters only; an incomplete group request additionally records the bounded
`error` token of its aggregate class, never an instance id or raw error text). Pipeline CRUD
emits `pipeline.create|update|delete` (success-only; detail: `id`, `entries` count on create,
changed field *names* on update — ADR 007 §2a).

## Logs (aggregated)

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/api/v1/logs` | Yes | — | Query aggregated logs (filters: `stream`, `search`, `instance_id`, `page`, `page_size`). |
| `GET` | `/api/v1/logs/stream` | Yes | — | SSE log stream (multi-instance LogBroker). |

## Portable Configuration (ADR 014)

Export and import a self-contained portable configuration bundle (runtimes, models, pipelines).
Environment **values** are never exported; only `environment_keys` (key names) are included.
Model `args` are exported unchanged and may contain sensitive user-supplied values.

### GET /api/v1/export

| Auth | CSRF | Description |
|------|------|-------------|
| Yes | — | Export a portable configuration bundle as JSON. |

Query parameters (at most one; none = export all):

| Parameter | Effect |
|-----------|--------|
| (none) | Export all runtimes, models, and pipelines. |
| `runtime_id` | Export that runtime only. |
| `model_id` | Export that model and its runtime (closure). |
| `pipeline_id` | Export that pipeline, its models, and their runtimes (closure). |

Response `200`:

- `Content-Type: application/json`
- `Content-Disposition: attachment; filename="goal-portable-config.json"`
- Body: raw Bundle v1 JSON (`{"format":"goal-portable-config","version":1,"runtimes":[…],"models":[…],"pipelines":[…]}`).

Errors:

| Status | Meaning |
|--------|---------|
| `400` | More than one root selector, repeated selector, or empty selector value. |
| `404` | Root entity not found. |
| `500` | Internal error. |

### POST /api/v1/import

| Auth | CSRF | Description |
|------|------|-------------|
| Yes | Yes | Import a portable configuration bundle. Atomic all-or-nothing. |

Request body: raw Bundle v1 JSON (the exact file downloaded from export). No wrapper object.

Query parameters:

| Parameter | Default | Accepted values |
|-----------|---------|-----------------|
| `dry_run` | `false` | `true`, `false` |

`dry_run=true` builds the full import plan (validation plus classification against current repository state) and performs zero mutation and zero durable writes.
A dry-run result is **advisory**: the real import rebuilds the plan under the repository write lock, so a file that validated earlier can still be rejected (or classify differently) if the repository changed in between.

Maximum body size: **10 MiB** (10,485,760 bytes). Exceeding the limit returns `413`.

Import behavior:

- Conflict policy: **RESTORE** (ADR 018; supersedes the 2026-09-25 SKIP EXISTING amendment of ADR 014). An entity whose ID already exists in the repository is matched by identity: if the stored record already carries the bundled values it is **unchanged**, otherwise it is **updated** — the restorable projection the bundle describes is written onto the stored record. No entity is ever overwritten wholesale, merged, copied, or ID-remapped.
- Every bundle entity is classified exactly once: **new** (will be created), **update** (will be restored), **unchanged** (already matches, nothing to write), or **blocked** (can be neither created nor safely restored).
- Any blocked entity stops the whole import — no partial write and no dangling reference. Blocking reasons: `runtime_name_taken_other_id` (the runtime name is already owned by a different ID), `runtime_ref_unresolved`, `model_ref_unresolved`, `dependency_blocked` (a dependency of this entity is itself blocked), `pipeline_entries_empty` (the Pipeline carries no model entries, and an empty Pipeline cannot exist in the repository).
- Runtime names are contested once, over the **intended final** state: the repository's current names plus the final name of every bundled runtime that would write. Two different runtimes claiming one case-insensitive name block **every** claimant that would write it — a pending restore beside a NEW entry (in either bundle order), two NEW entries, and a rename swap between two pending restores all block. There is no first-wins, no precedence for either class, and no dependence on bundle order. A runtime that keeps its own name does not conflict with itself, and a non-writing (**unchanged**) runtime reserves its name without ever being blocked by the contest.
- Identity is per entity type. Runtime: ID is identity, and the name is additionally unique case-insensitively, so same-name/different-ID is ambiguous and blocks. Model and Pipeline: ID only — a same-name/different-ID model or pipeline is a distinct, new entity.
- Dependency closure requirement (unchanged from v1): every `models[].runtime_id` and every `pipelines[].models[].model_id` must reference an entity present **in the bundle** — a reference to something absent from the bundle is a `400` file-validity failure, not a plan verdict.
- Within that closure, dependencies resolve in Runtime → Model → Pipeline order against both repository state and the entities this same import creates: a new entity may reference one the same plan creates (new) or one already in the repository (its bundled entry is then classified unchanged or update). A reference that resolves to neither — only possible when the plan is built directly, not through the bundle validator — is `runtime_ref_unresolved` / `model_ref_unresolved`.
- Pipeline entries are matched by **entry ID**, never by position: a bundled entry updates the stored entry with the same ID, a bundled entry with an unknown ID is added, and a stored entry the bundle does not carry is dropped. A bundled entry with an empty ID is allocated at write time.
- Atomic: everything the plan creates or updates is written in a single durable save and rolled back in memory if that save fails. A plan with nothing to create or update leaves the repository file byte-identical.
- `can_import` is one predicate: at least one entity is new or updatable (`WillMutate()`) **and** none is blocked. It is the same predicate the apply path and the UI enablement use.
- Before the durable write, the repository re-checks the final runtime-name graph as defense-in-depth. A collision that escaped planning surfaces as an ordinary blocked `409`: the collided runtimes are reported blocked, `can_import` is `false`, and nothing is written. It never re-classifies any other entity and is not a second classification path.
- Does **not** launch models or pipelines. `Active`/`AutoStart` flags are preserved and apply on next normal server startup.
- Does **not** restore `environment_keys` as Environment entries. They are advisory metadata only; a stored Environment map is never taken from or cleared by the bundle.
- Variable references (`${VAR}`) are validated for grammar only. Undefined variables are accepted; malformed references are rejected.

Response `200` — the import plan. `dry_run=true` and a real import return the same shape:

```json
{
  "dry_run": true,
  "can_import": true,
  "summary": {
    "runtimes":  { "total": 3, "new": 1, "update": 1, "unchanged": 1, "blocked": 0 },
    "models":    { "total": 2, "new": 1, "update": 0, "unchanged": 1, "blocked": 0 },
    "pipelines": { "total": 0, "new": 0, "update": 0, "unchanged": 0, "blocked": 0 }
  },
  "created":   { "runtimes": 1, "models": 1, "pipelines": 0 },
  "updated":   { "runtimes": 1, "models": 0, "pipelines": 0 },
  "unchanged": { "runtimes": 1, "models": 1, "pipelines": 0 },
  "blocked": []
}
```

- On a `200` real import, `created`, `updated` and `unchanged` are what actually happened. On a dry-run they are the plan's expected counts. On a `409` nothing was written, so any counts in that body are plan-only.
- `summary` is the authoritative per-type breakdown and the only place per-type counts live: `{total, new, update, unchanged, blocked}` for each entity type. The legacy flat top-level `runtimes` / `models` / `pipelines` mirrors and the Slice 1 `existing` / `skipped` vocabulary are retired, with no compatibility shim. `total` counts the entities the bundle carries for that type.
- For an ordinary bundle plan the four statuses partition that type's `total`: `new + update + unchanged + blocked == total`.
- One exception: the pre-write runtime-name invariant (defense-in-depth) can report **repository-held runtimes that the bundle does not carry** as additional blocked entries, with `can_import: false` and zero writes. They appear in `blocked[]` and are counted in `summary.runtimes.blocked` without adding to `total`, so on that body `blocked` can exceed the bundle's count and the partition does not hold. No other path manufactures blocked entries — the planner stays the only classification mechanism.
- `created` and `updated` both zero with `blocked` empty means the repository already matches the file: there is nothing to import and `can_import` is `false`.
- `blocked[]` lists each blocked entity as `{type, id, name, reason, related_id}`. `related_id` names the counterpart claimant and never depends on bundle order: for a contested name larger than two it is the lexicographically smallest **other** claimant ID.

Response `409` — the plan is blocked and **nothing was written**. The body is the same plan object plus the error envelope (`error`, `code: "conflict"`, `details[]`). Each `details` entry is the neutral technical line for one blocked entity; the counterpart is presented as `(related: <id>)`, never as `(existing: <id>)`.

Errors:

| Status | Meaning |
|--------|---------|
| `400` | Malformed JSON, wrong format, unsupported version, structural validation failure, malformed variable reference, empty body, malformed `dry_run` value. |
| `409` | Import plan is blocked (see above). Nothing written. |
| `413` | Request body exceeds 10 MiB. |
| `500` | Persistence or internal failure. |

## Not part of the public contract

| Path | Status |
|------|--------|
| `/ws` | WebSocket implemented in `internal/webui/websocket/` but not wired to routes. |
| `/api/v1/migration/status` | Migration runs automatically; no status endpoint. |

## Web dashboard

| Method | Path | Auth | Description |
|--------|------|------|-------------|
| `GET` | `/` | Conditional | Embedded Web UI dashboard. |
| `GET` | `/static/*` | No | Static assets from embedded FS. |
