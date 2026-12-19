<p align="center">
  <picture>
    <source media="(prefers-color-scheme: light)" srcset="assets/brand/goal-logo-light.svg">
    <img src="assets/brand/goal-logo-dark.svg" alt="GoAl" width="327" height="128">
  </picture>
</p>

<p align="center">
  <strong>Your local AI infrastructure control center.</strong>
</p>

<p align="center">
  Orchestrate. Manage. Monitor.
</p>

[![XERJ Corpus Hub contributor](https://hub.xerj.org/contributors/dsdred/badge.svg)](https://hub.xerj.org/contributors/dsdred)

Corpus entry: [dsdred--goal-starter](https://hub.xerj.org/corpus/dsdred--goal-starter)

GoAl is a lightweight, single-binary, cross-platform control center for local AI infrastructure. One executable for Windows amd64 and Linux amd64.

**Architecture:** Runtime ← Model → Instance. A Runtime is an execution engine (executable, working directory, environment). A Model is a configured launch definition (runtime + launch arguments + environment). An Instance is a concrete process launch (PID, state, logs). Physical GGUF/MMProj files are ordinary launch arguments, not separate entities.

**Releases:** [GitHub Releases](https://github.com/dsdred/goal-starter/releases)

## Key features

- **Runtime CRUD** — configure Ollama, llama.cpp, vLLM, or custom inference servers
- **Model CRUD** — configured launch definitions (runtime + args + environment); the user-facing name in the UI is **Services**
- **Instance lifecycle** — start, stop, restart; multi-instance supervisor
- **Pipelines** — ordered groups of models with group lifecycle and per-entry Args override; the same Model may appear multiple times
- **Saved Commands** (ADR 028) — persisted named control actions (service / pipeline × start, stop, restart) with one-click execute
- **Instructions** (ADR 029) — declarative versioned block graphs executed by an in-process engine, with a REST API and run history
- **Visual instruction editor** — full-screen graph editor: block catalog, connections, auto-layout, non-semantic layout metadata
- **Resource monitoring** (ADR 026) — CPU / RAM / multi-vendor GPU cards with extended NVIDIA telemetry, GPU-to-process association, and process-tree attribution
- **Bilingual UI** — Russian / English, light and dark themes
- **Launch command preview** — resolve and inspect the full command before starting
- **Multi-instance supervisor** — run several processes concurrently with configurable concurrency limits
- **Live logs** — SSE streaming with instance filtering and pagination
- **Historical logs** — paginated, searchable query with time-range and stream filters
- **Preview / Resolve** — see the resolved command before starting
- **Embedded Web UI** — single-file dashboard with authentication and CSRF protection
- **Atomic JSON persistence** — tmp + rename + backup recovery, no external database
- **Conservative recovery** — stale/orphan instance detection on restart

## Video

- [GoAl первый запуск](https://www.youtube.com/watch?v=FtXztKYLU0Y)
- [Запуск Yue2-3B на локальной видеокарте](https://youtu.be/dwHAaJy7dPw)
- [Running One Yue2 Model on Two Ports with Two Parallel Streams Using GoAl Pipelines](https://www.youtube.com/watch?v=SnbJbUcMPm4)

## Verified ASR configuration (Owner-reported)

- **Engine:** NeMo-Speech.cpp
- **Model:** `NVIDIA-Nemotron-3.5-Transcribe-30B-A4B-AD-Q2_0_M.gguf`
- **Execution:** launched through GoAl
- **Languages tested:** Russian and English
- **Owner observations:** successful speech recognition, very good subjective recognition quality, fast execution

This is an Owner-reported practical test, not a standardized benchmark. No hardware, throughput, latency, real-time factor, WER/CER or memory figures are claimed, and no compatibility guarantee is implied.

## Quick start

```powershell
.\scripts\bootstrap-windows.ps1
Copy-Item goal.example.json goal.json
$env:GOAL_CONFIG = (Resolve-Path .\goal.json)
go run .\cmd\goal
```

Then open **http://127.0.0.1:8088** in your browser.

## Minimal configuration

```json
{
  "version": 2,
  "listenAddress": "127.0.0.1",
  "webPort": 8088,
  "dataDir": "./data"
}
```

No runtimes or models are required to start. The Web UI lets you configure everything.

## Platforms

| Platform | Architecture | Status |
|----------|-------------|--------|
| Windows  | amd64       | Production |
| Linux    | amd64       | Production |
| Linux    | arm64       | Planned |

## Windows SmartScreen note

GoAl Windows releases are currently **not code-signed**. The publisher may appear as "Unknown Publisher", and Windows SmartScreen or Microsoft Defender may show a warning when you first run a downloaded release. This is expected for the current distribution method, not a GoAl bug. If you downloaded a release from the official [GitHub Releases](https://github.com/dsdred/goal-starter/releases) page and verify its SHA-256 against the `checksums.txt` in that release, you can choose to run the app (for example via "More info" → "Run anyway"). Code signing is a possible future improvement.

## Security

- HTTP-only session cookies, bcrypt password hashing
- CSRF protection for all unsafe methods
- Default bind: `127.0.0.1`
- `authEnabled=false` on non-loopback bind emits a prominent security warning (startup is not blocked)
- **Public mode warning:** if authentication is disabled and GoAl is bound to `0.0.0.0`, all API endpoints are accessible without credentials.
> Full reference: [SECURITY.md](docs/SECURITY.md)

## Known limitations

- No PID reattachment after GoAl restart (instances marked as `stale` or `orphan`)
- SSE is the authoritative live-log transport; WebSocket is implemented but not wired
- TCP HealthChecker results stored internally, not exposed as a separate public API
> Full reference: [LIMITATIONS.md](docs/LIMITATIONS.md)

## Build from source

```powershell
.\scripts\build-all.ps1
# Produces: bin/goal-windows-amd64.exe, bin/goal-linux-amd64, bin/checksums.txt
```

```powershell
go test ./...
go test -race ./...   # requires CGO_ENABLED=1 and gcc
go vet ./...
```

## Documentation

- [User Guide](docs/USER_GUIDE.md) — download, configure, run, Web UI walk-through
- [Configuration Reference](docs/CONFIGURATION.md) — all goal.json options
- [API Reference](docs/API.md) — every production endpoint
- [Architecture](docs/ARCHITECTURE.md) — process lifecycle, storage, design decisions
- [Development](docs/DEVELOPMENT.md) — build, test, release workflow
