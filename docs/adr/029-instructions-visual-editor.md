# ADR 029: Instructions — visual user scenarios, a unified Execution Engine, and future MCP Code Mode compatibility

**Status:** **Accepted** — ratified by the Owner 2026-12-06 with the Q-1…Q-6 decisions and the ratification clarifications (A–F) recorded below.
**Date:** 2026-12-06
**Related:** [ADR 001](0001-product-and-architecture.md) (product and architecture), [ADR 010](010-pipeline.md) (pipelines), [ADR 017](017-unified-launch-arbitration.md) (unified launch arbitration), [ADR 024](024-commands-control-command-dispatch.md) (command dispatch), [ADR 026](026-universal-resource-monitoring.md) (resource monitoring), [ADR 028](028-commands-saved-command-definitions.md) (saved command definitions); ROADMAP «#### 3 — Instructions + Visual Editor»; BACKLOG **G3-INST-01**.

## Context

### Product concept (Owner-approved direction, 2026-12-06)

The Owner approved a hybrid concept: **Visual Instructions + Execution Engine + MCP Code Mode**. The governing principle:

- the user **visually programs the capabilities of the AI**;
- the AI **programmatically uses those capabilities**;
- **GoAl controls execution and permissions**.

GoAl evolves from a manager of local AI infrastructure into a programmable platform for AI control and automation. **Instructions are executable user scenarios, not text prompts.** The user creates them in a visual editor without programming; external AI agents will later discover, study, execute and combine them through one universal MCP Code Mode tool.

This is an agreed architectural **direction**, not an approved technical implementation: concrete libraries, storage format, JSON structure, Code Mode language, sandbox and the final MVP composition require justification and Owner decisions (see «Risks and unresolved decisions» below).

### Present bytes (measured at `d524ba6`, not recalled)

- **No instruction concept exists**: no Go entity, route, field, collection or UI named `instruction` (verified by repository search 2026-12-06).
- **Commands domain** ([ADR 024](024-commands-control-command-dispatch.md) / [ADR 028](028-commands-saved-command-definitions.md)): `CommandEntry{ID, Name, TargetType, Action, TargetID}` in the unified repository collection `commands` (schema v9); `CommandService.Dispatch` with a closed token set (`model.*`, `instance.*`, `pipeline.*` start/stop/restart); saved commands may execute only the six model/pipeline tokens; **dispatch is synchronous delegation but "accepted, not completed"** (`docs/API.md`: Execute does not wait for or assert a terminal state); everything reaches the single ADR 017 arbitration boundary; no new locks, no supervisor access.
- **Lifecycle**: instance states `pending, starting, running, stopping, exited, failed, unknown, stale, orphan`; **`running` = process spawned and supervised — there is NO model-readiness concept anywhere** (the runtime `HealthChecker` only TCP-probes endpoints on a timer and never gates instance state; ADR 015 is FROZEN).
- **Pipelines** ([ADR 010](010-pipeline.md)): ordered sequential best-effort start in list order, stop in reverse; per-entry outcomes vocabulary; references models by ID.
- **Persistence**: one atomic JSON repository `goal_repo.json` (collections `runtimes, models, instances, pipelines, commands`), schema version **9**; every durable write preserves the previous file as `.bak`; IDs `ent_<unixnano>_<seq>`; audit = `goal_audit.jsonl`, one JSON line per event, identifier-only details, fail-open.
- **Portable configuration** ([ADR 014](014-portable-config-variables.md) / [ADR 018](018-portable-configuration-restore-semantics.md)): bundle `goal-portable-config` v1 carries `runtimes, models, pipelines` — **commands, instances and env values are excluded**; import plans NEW / UPDATE / UNCHANGED / BLOCKED under one durable graph write.
- **Auth**: cookie-session + per-session CSRF + bcrypt password (`internal/webui/security`); **no scoped/API tokens exist** (BACKLOG G3-TOKENS-01).
- **Frontend**: vanilla JS, no framework, no third-party libraries (`internal/webui/static/app.js`, 4030 lines; static `view-*` sections in `index.html`; `navigate(view)`; `api()` with CSRF; `t(key)` i18n with EN/RU parity 475/475 enforced by `TestI18nDictionariesParity`); the pipeline builder is a **linear** step list (HTML5 drag index-swap), not a graph editor; no `<canvas>` and no graph/visualization library anywhere.
- **Registry precedent**: `internal/resource` — `ResourceProvider{ID, Vendor, Capabilities, Sample}` + `Capabilities`/`ProviderReport`/`Reading` (measured value `*int64`, `nil` = unavailable, never fabricated 0; bounded reason tokens) is the existing in-repo contract pattern for an extensible component registry.
- **Browser tests**: maintained Playwright suite, 20 suites, `PASS | / FAIL | / SKIP |` + per-suite `TOTAL` convention; `TestEmbeddedJavaScriptDOMIDsExistInTemplate` forbids fixed ids on dynamically rendered nodes.

### Why this is ADR-first

Instructions are a **new domain entity + persistence + a new execution surface + a new public API + a future auth/MCP contract** — a cross-cutting architecture task. Per the repository governance process this follows `ROADMAP → Architecture/Design task (ADR) → contract agreement → implementation → tests → acceptance → documentation reconciliation`. No independent executor system may exist for the UI, the REST API and the future MCP: one engine, one business logic, one permission check.

### Conflict check against existing decisions

- **No conflict with ADR 015 (FROZEN)**: this ADR introduces no scheduling, no idle/auto-unload and **no readiness/wait semantics** — the absent model-readiness concept is respected, not silently invented (a future «wait until ready» block would be a new contract touching frozen territory and is deferred, D-8).
- **No conflict with ADR 017/024/028**: the Execution Engine reuses `CommandService.Dispatch` and the existing services; it adds no second arbitration boundary, no supervisor access, no new spawn path, and the saved-command closed token set is preserved (D-9).
- **No conflict with ADR 025/026**: QUERY blocks consume the published `GET /api/v1/system/resources` and its `Reading` semantics (unavailable ≠ 0; observed ≠ ownership) unchanged (D-10).
- **No conflict with ADR 018**: instructions are **excluded from the portable bundle in the MVP** by the same pattern as commands; the bundle format is untouched (D-5, Q-1).
- **Supersedes (direction only)** the ROADMAP «#### 3» framing of an instruction as "a runtime semantic for how an instruction is used by a model / runtime" (a prompt-like launch semantic). The Owner-approved 2026-12-06 direction defines an instruction as an **executable user scenario run by the GoAl Execution Engine**. The ROADMAP/BACKLOG dated layers record this supersession.

## Decision

### D-1 — Instructions are executable user scenarios

An **Instruction** is a declarative, versioned, user-authored **scenario**: a directed acyclic graph of typed blocks with parameters, bindings and conditions, executed server-side by the GoAl Execution Engine on demand. It is **not** a text prompt, **not** arbitrary JavaScript or shell code (storing ordinary Instructions as code is forbidden), and **not** a launch-time annotation on a model or runtime. A saved Command (ADR 028) remains a single closed action; an Instruction may **reference** saved Commands and combine them with queries, logic and output assembly.

### D-2 — One Execution Engine, transport-independent

A single server-side **Execution Engine** executes Instructions. It is independent of the browser, the visual editor and the transport: Web UI, REST API, a future MCP server, a future mobile client or WebSocket all reach the **same** engine through the **same** service layer, business logic and permission checks. **Independent executor systems for UI / REST / MCP are forbidden.** The engine never touches `exec.Cmd`, the Supervisor or arbitration directly: lifecycle effects happen only through the existing services (`CommandService.Dispatch`, `InstanceService`, `PipelineService`), which reach the single ADR 017 boundary.

### D-3 — Canonical declarative model, four separated concerns

One canonical model serves the editor, the API and the engine. It separates:

1. **Instruction Definition** — the authored scenario (versioned, persisted).
2. **Instruction Execution** — one run of a definition snapshot (stateful, server-side).
3. **Instruction Execution Result** — the structured outcome of one run.
4. **Editor Layout Metadata** — block coordinates and view state (non-semantic).

**Instruction Definition** (JSON, persisted):

| Field | Meaning |
|---|---|
| `id` | stable ID, `ent_…` via the existing `generateID` convention |
| `name` | machine-readable unique name (`[a-z0-9_-]`, bounded length), the future Code Mode handle |
| `title` | displayed name |
| `description` | purpose text (what the scenario is for; consumed by future dynamic discovery) |
| `format_version` | schema version of the definition format (currently `1`) |
| `revision` | definition revision, incremented on every semantic change (D-15) |
| `inputs[]` | `{name, type (string\|number\|boolean\|json), required, default, description}` — typed parameters |
| `output` | declared output contract: named fields + types the structured result carries |
| `blocks[]` | `{id, type, config{…}}` — typed nodes; `config` validated against the block type schema (D-7) |
| `edges[]` | `{from, from_port, to}` — connections; block references use `{{blocks.<id>.output.<field>}}` bindings resolved against earlier results |
| `execution` | `{timeout_seconds, max_steps}` — bounded run settings (D-6) |
| `agent_visible` | availability flag for future external-agent discovery (default `false`; inert until Code Mode exists) |
| `created_at`, `updated_at` | RFC3339 timestamps |

**Editor Layout Metadata** (ratification clarification 2026-12-06: stored as a **separate `layout` field on the instruction record**, never inside the semantic fields): `{blocks: {<block_id>: {x, y}}, viewport: {…}}`. Coordinates, colors and view state **never affect execution semantics** (D-4); layout edits never increment `revision` and travel only through the dedicated non-semantic layout-update path (D-15), audited separately (`instruction.layout`). Validation and the engine never read `layout`.

### D-4 — Layout is non-semantic

The Execution Engine and the validation contract read **only** the Definition (blocks, edges, configs, inputs, execution settings). Removing, moving or re-styling blocks changes nothing about what a run does. The editor is a projection; the definition is the truth. This keeps the wire format, the engine and a future MCP Code Mode consistent no matter how the graph was arranged.

### D-5 — Persistence: new collection, schema v10, snapshot semantics

- A new unified-repository collection **`instructions`** in `goal_repo.json`; repository schema **9 → 10** via the existing in-file migration mechanism. Ratification 2026-12-06: the migration is authorized and implemented in slice I-1; it is purely additive — a v9 file loads as v10 with an empty `instructions` collection and is **not rewritten until the first mutation** (the ADR 028 D-4 precedent); fresh repositories emit `instructions: []`.
- IDs use the existing `generateID` (`ent_…`) convention; entity timestamps follow the existing RFC3339 patterns.
- **Snapshot semantics at run start**: an Execution pins the exact Definition (`instruction_id` + `revision` + a detached copy of blocks/edges/configs) at admission; later edits to the Definition never mutate a running or already-recorded run (the detached-snapshot precedent is `ExecuteSavedCommand`).
- **Audit** (ADR 007 pattern, additive taxonomy): `instruction.create / instruction.update / instruction.delete / instruction.run / instruction.run.cancel` — identifier-only details, fail-open, same JSONL store. Delegated lifecycle actions keep producing their **existing** `instance.* / pipeline.* / command` audit events — an Instruction run is not a separate lifecycle actor.
- **Portable configuration (MVP): instructions are EXCLUDED** from `goal-portable-config` bundles, mirroring the commands exclusion; the bundle format stays untouched. Inclusion (with ID remapping like models) is a later decision — **Q-1**.
- **Execution history (MVP): not durable — ratified Q-2, 2026-12-06.** Three separated layers: (1) **active runs** — engine memory, **never evicted by the history limit**; (2) **completed runs + results** — engine memory, bounded retention (bounded count **and** bounded age, values in clarification A); the structured result is returned to the caller at completion; (3) **durable audit** — the existing identifier-only JSONL audit trail (ADR 007 pattern), unaffected by the memory bounds. **Loss of completed-run history after a restart is accepted for the MVP and is documented as such** (USER_GUIDE/CONFIGURATION carry the note). A durable execution-history collection is explicitly **not** implemented.

### D-6 — Execution semantics: accepted, bounded, never falsely ready

- **Run states**: `running → succeeded | failed | cancelled | timeout` (single admitted run per instruction at a time in the MVP; a second concurrent run of the same instruction is rejected with a bounded reason `run_in_flight` — the admission precedent of the commands surface).
- **Accepted ≠ completed** (ADR 024 D-10 semantics preserved): a COMMAND block that dispatches `model.start` records the **acceptance** of that action; the engine **never waits for or asserts** a terminal lifecycle state and **never claims model readiness** — `running` is not readiness (the absent readiness concept stays absent; R-3.1A-ACC stays OPEN and unrelated to this contract). No «wait until ready» block exists in the MVP (D-8).
- **No automatic rollback**: a failed or cancelled run **does not** implicitly undo already-executed operations (a stopped model stays stopped; a started model stays started). External side effects are never silently reversed; the result records exactly which blocks completed and what each returned/accepted.
- **Cancellation**: `cancel(run)` stops scheduling of not-yet-started blocks and marks the run `cancelled`; blocks already dispatched keep their acceptance semantics (cancellation never implies rollback); cancel is best-effort and itself audited.
- **Bounds against infinite execution**: per-run `timeout_seconds` (bounded, defaulted in `execution`), `max_steps` cap on executed blocks, and **acyclic definitions only** (validation, D-15) guarantee termination without loops; nested instruction calls are out of the MVP (no recursion is possible by construction).
- **Structured result**: every run ends in an `ExecutionResult` — `{run_id, instruction_id, instruction_revision, state, inputs (validated, as accepted), steps[] (per block: id, type, state, started/finished, output summary, bounded error reason), result (the OUTPUT-contract payload), error (bounded reason, never raw internals), started_at, finished_at}`.
- **Per-block errors**: a block failure fails the run by default (MVP) with a bounded reason token; conditions (LOGIC) may branch around a failing path, but an error inside a taken path is not swallowed.
- **Per-operation authorization**: every block that performs an action executes **through the existing authorized service paths with the run subject's identity**; the engine adds no privilege — an Instruction never gets more rights than the subject that runs it (D-13).

### D-7 — Block Registry: an extensible type contract

A **Block Registry** holds block *types*. Adding a new block type must not require rewriting the engine. Each type implements one contract (the in-repo precedent is `ResourceProvider`/`Capabilities` from ADR 026):

| Contract element | Meaning |
|---|---|
| `type_id` | stable identifier, `goalm.<category>.<name>` (e.g. `goalm.command.run_saved`) |
| display metadata | i18n keys for category / name / description (RU/EN parity enforced as today) |
| input schema | accepted parameters: literals and `{{blocks.<id>.output.<field>}}` references |
| output schema | declared output fields (what later blocks may reference) |
| config schema + validation | per-type structural validation of `blocks[].config` |
| execution handler | `Execute(ctx, BlockContext) (BlockOutcome, error)` — pure Go; **no shell, no eval, no dynamic code** |
| permission requirements | declared action class, enforced by the engine via the existing service authorization |
| error semantics | bounded reason vocabulary; fail-run-by-default policy |

The engine iterates blocks in topological order, resolves bindings, invokes handlers, collects structured outcomes, enforces bounds and authorization, and writes the `ExecutionResult`. Handlers are the only extension point.

### D-8 — Initial categories and the minimal useful MVP set

Considered categories (per the Owner task): **INPUT, COMMAND, QUERY, LOGIC, CONTROL, OUTPUT**. Not all are mandatory for the first implementation. **Proposed minimal useful set (MVP):**

| Type | Category | Scope |
|---|---|---|
| `goalm.input` | INPUT | the instruction's declared input parameters as the starting context |
| `goalm.command.run_saved` | COMMAND | execute one saved Command by ID (existing `ExecuteSavedCommand` path; `target_missing` handling mirrors the commands UI pattern) |
| `goalm.command.dispatch` | COMMAND | one closed lifecycle token (`model.* / pipeline.*` start/stop/restart) against a referenced target ID — through `CommandService.Dispatch`, never a new path |
| `goalm.query.instances` | QUERY | live instance states for a referenced model/pipeline (existing read surface) |
| `goalm.query.resources` | QUERY | the published `GET /api/v1/system/resources` summary (existing `Reading` semantics: unavailable ≠ 0, observed ≠ ownership) |
| `goalm.logic.condition` | LOGIC | boolean expression over inputs / earlier block outputs → branch |
| `goalm.logic.set_variable` | LOGIC | bind a value into the run context for later references |
| `goalm.output` | OUTPUT | assemble the declared structured result from context |

**Deferred, deliberately:** CONTROL «wait for state» blocks (would require readiness/state-transition semantics that do not exist — frozen ADR 015 territory; the only MVP CONTROL element is the run-level `timeout_seconds` from `execution`), loops, parallel branches, nested instructions, HTTP blocks, LLM blocks. The minimal set already yields the early end-to-end vertical slice (D-14).

### D-9 — COMMAND blocks reuse Commands business logic (no duplication)

COMMAND blocks delegate exclusively through `CommandService` (`ExecuteSavedCommand` / `Dispatch`) — the same validation, the same closed token set, the same ADR 017 arbitration, the same audit events, the same "accepted, not completed" semantics. The engine holds no lifecycle knowledge of its own: no supervisor access, no spawn claims, no second dispatch path. A saved Command referenced by an Instruction is resolved at run start against live existence (a deleted target ⇒ bounded `target_missing` block error, never a silent skip).

### D-10 — QUERY blocks reuse the existing read surfaces

QUERY blocks read what is already published and truthful: instance/pipeline state via the existing instance/pipeline read services and the resource aggregator (`internal/resource`) for the resources summary. No new telemetry, no polling loops inside the engine, no fabricated readiness or availability claims; unavailable readings surface as unavailable (the `Reading` contract), never as zero.

### D-11 — Visual Editor: Approach A recommended (current stack, custom compact graph canvas)

Two approaches were evaluated:

**A. Current frontend stack** — vanilla JS + DOM nodes for blocks + one SVG overlay for edges, inside a new `view-instructions` section and a full-screen editor overlay; existing theme tokens, `t()` i18n, modal/`navigate` patterns; Playwright-testable with the existing harness.

**B. A graph-editor library** — e.g. Vue Flow / React Flow (both require adopting Vue or React — a **new frontend framework**), or a framework-free canvas library (LiteGraph.js and similar: third-party bundle, its own rendering/theme model, external license and maintenance surface).

| Criterion | A (current stack) | B (library) |
|---|---|---|
| Integration complexity | medium (custom compact editor; bounded block set, DAG-only, auto-layout) | medium-high (framework adoption or canvas/theme adaptation to GoAl tokens) |
| Dependency size | **zero** (single-binary constraint, ADR 001/003) | library bundle + (for flow frameworks) an entire UI framework |
| License | none added | per-library (several are commercial/dual-licensed or require review) |
| Performance | sufficient (bounded graphs: dozens of blocks) | equivalent at this scale |
| Support / maintenance | in-repo, follows existing conventions | external lifecycle, upgrade churn |
| Security | no third-party code in the served bundle | new third-party code surface (CSP, supply chain) |
| Testability | existing Playwright harness + DOM-id test conventions apply directly | library internals complicate assertions; route stubbing patterns change |
| Compatibility with GoAl | native theme tokens, RU/EN `t()`, existing view/modal/refresh patterns | requires bridging theme/i18n/responsive contracts |

**Decision: Approach A.** A compact, specialized editor for GoAl's bounded block vocabulary does not justify a new framework or third-party runtime code; the repository's hard constraints (single binary, no new dependencies without justification, vanilla stack, maintained browser suite) all point the same way. Auto-layout (layered topological placement) renders the initial graph; manual drag adjustments persist as Editor Layout Metadata (D-4). If the editor later outgrows the custom canvas, Approach B can be revisited behind the same Definition contract — the wire format and engine are approach-agnostic.

**Wireframes (main screens):**

```
Instructions list (view-instructions)
┌──────────────────────────────────────────────────────────────┐
│ Instructions                                   [+ New]  (RU/EN)│
├──────────────────────────────────────────────────────────────┤
│ ┌──────────────────────────────────────────────────────────┐ │
│ │ check_resources            run_if_resources_ok      v3   │ │
│ │ GPU/RAM summary before start   [Run] [Edit] [Copy] [Del] │ │
│ └──────────────────────────────────────────────────────────┘ │
│ …                                                             │
└──────────────────────────────────────────────────────────────┘

Editor (full-screen overlay; unsaved-changes guard)
┌──────────────────────────────────────────────────────────────┐
│ name [check_resources]  title [..]        [Save] [Run] [Back]●│
├────────────┬──────────────────────────────────┬──────────────┤
│ BLOCKS 🔍  │        CANVAS (SVG edges + nodes)│ PROPERTIES   │
│ ▸ Input    │   ┌────────┐      ┌────────────┐ │ block: query │
│ ▸ Command  │   │ INPUT  │─────▶│ CONDITION  │ │ ref {{…}}    │
│   run_saved│   └────────┘      └─────┬──────┘ │ config …     │
│ ▸ Query    │                        ▼         │ validation ⚠ │
│ ▸ Logic    │                 ┌────────────┐   │              │
│ ▸ Output   │                 │ OUTPUT     │   │              │
└────────────┴──────────────────┴────────────┴──────────────┘
Run progress: steps light up in topological order; result panel at completion.
```

Requirements carried into the editor design: RU/EN; light/dark via existing theme tokens; existing GoAl visual style; accessibility (keyboard-reachable catalog/properties, `role`/labels per current conventions, no emoji); responsive layout; unsaved-changes protection; clear inline validation errors; live run-progress display; result view. Dynamic nodes use classes, never fixed ids (the DOM-id test convention).

### D-12 — MCP Code Mode compatibility (future contract; NOT implemented now)

MCP is a mandatory product direction but **out of scope for implementation** here. Architectural compatibility is designed in, cost-free:

- **One universal MCP tool** (working title `execute`) — not a catalog of dozens of specialized tools. Inside the restricted runtime the agent uses an SDK with conceptual methods `goal.search / goal.list / goal.describe / goal.run / goal.status / goal.cancel` (illustrative, not an approved SDK).
- The engine already exposes exactly the transport-neutral primitives a Code Mode adapter needs: **search/describe** (Definition by name/id/description, permission-filtered), **run** (admission + snapshot), **status** (run state + steps), **cancel** (bounded cancellation) — a future MCP server is a thin adapter over the same service layer, never a second executor (D-2).
- **Dynamic discovery only**: descriptions are fetched on demand; the full catalog is never loaded into a model's context at connect time. `agent_visible` (D-3) + permission filtering decide what a subject may discover.
- **Zero-touch extensibility**: creating a new Instruction requires no MCP server change, no new MCP tool registration, no MCP restart and no agent reconnect.
- **Sandbox principle (documented, not implemented)**: Code Mode must never expose the filesystem, system commands, environment variables, secrets, network or GoAl internals; **no unrestricted `eval`/shell** — in the MVP this holds by construction because Instructions are declarative data and handlers are compiled Go.
- Suitability notes for future evaluation (not decisions now): small local models need short, explicit `description`/`output` contracts; SDK clarity matters more than richness; structured results and bounded error tokens keep failures legible; long-running operations map to `status`/`cancel`; a single universal tool trades discoverability for context economy.

### D-13 — Security model

- **Server-side authorization on every operation**: runs and every action-bearing block execute through existing authorized service paths with the run subject's identity; the UI path keeps session + CSRF; a future MCP path will use scoped tokens (G3-TOKENS-01) — the engine consumes whatever subject context the transport establishes and checks per operation.
- **No privilege elevation by composition**: an Instruction inherits the subject's rights and never more; discovery/execution surfaces are permission-filtered so composition cannot bypass a restriction the subject lacks.
- **Validation at boundaries**: Definition validation (D-15) before persistence; input arguments validated against the declared `inputs` schema (types, required, bounded sizes) before admission; block configs validated against per-type schemas.
- **Bounded resources**: instruction size limits (max blocks / edges / name-input lengths / byte size — bounded tokens on rejection); run `timeout_seconds` + `max_steps`; acyclic-only graphs; single in-flight run per instruction ⇒ termination guaranteed without loops (D-6).
- **No secrets**: Definitions carry no credentials; results and audit details are identifier-only (ADR 007 pattern); bounded error reasons never embed raw internals.
- **Import safety (future)**: importing an Instruction never auto-executes it and never grants new rights; `agent_visible` defaults to `false` on import.
- **No new authorization system** is introduced by this ADR (scoped tokens remain G3-TOKENS-01).

### D-14 — MVP boundary (GoAl v2.4.0) and the early vertical slice

**MVP (as proposed by the Owner, assessed realistic with the cuts below):** Instruction Registry + CRUD; the declarative model (D-3); the Execution Engine (D-2/D-6); the Block Registry (D-7) with the minimal block set (D-8); the visual graph editor (D-11 Approach A); typed inputs; variables and bindings; COMMAND blocks over existing saved Commands and closed tokens; QUERY blocks over existing state/resources reads; conditions and branching; structured results; per-block error handling; timeout; cancellation; manual run; run-progress display.

**Outside the MVP by default:** MCP Code Mode; scoped API tokens; nested Instructions; loops; parallel execution; arbitrary HTTP integrations; LLM inference blocks; user plugins; marketplace; WebSocket; mobile; rebranding. The architecture admits all of them later without contract churn; nothing is implemented prematurely.

**Realism assessment and the minimal vertical slice:** the full MVP is large (six slices, D-16); the first **end-to-end** verification is deliberately early and small — **I-0**: create a simple Instruction (`goalm.input` → `goalm.command.run_saved` → `goalm.output`) → save → run an existing saved Command → obtain a structured result. This proves registry + persistence + engine + one COMMAND/OUTPUT round-trip **before** the editor exists; the first end-to-end check is never deferred until all components are done.

### D-15 — Validation, modification and deletion rules

- **Validation contract (Definition)**: unique `name` (`[a-z0-9_-]`, bounded 3–64) across the registry; every block type known to the Block Registry; edges reference existing blocks; the graph is **acyclic** and every block is reachable from the entry; every `{{blocks.<id>.output.<field>}}` reference resolves to a **strictly earlier** block's declared output field and to a declared input when it references inputs; block configs pass per-type schema validation; `execution` bounds present and within limits; total size within limits. Rejection carries bounded reason tokens (never raw internals).
- **Modification**: any semantic change (blocks/edges/configs/inputs/output/execution/name/description) increments `revision` and audits `instruction.update`; layout-only changes never increment it; a running Execution is unaffected (snapshot, D-5).
- **Deletion**: hard delete of the Definition, audited `instruction.delete`; **no cascade to referenced targets** (the commands precedent); a run already recorded keeps its snapshot; a later run of a deleted instruction is impossible (404); the UI warns about references when deleting a Command referenced by Instructions (a deleted target surfaces as `target_missing` at run time — the definition is kept, mirroring `target_missing`).

## Ratification clarifications (Owner requirements, 2026-12-06)

These clarifications answer the Owner's pre-ratification requirements A–E (plus the Q-5 name rules as F). **Conflict check performed at ratification: no material contradiction with any existing ADR was found** — ADR 015 stays FROZEN (no readiness/wait semantics are introduced; the only run-level bound is `timeout_seconds`), ADR 017/024/028 are untouched (COMMAND blocks delegate exclusively through `CommandService`; no second arbitration, no supervisor access), ADR 018's bundle format is untouched (instructions excluded, Q-1), the audit stays ADR 007 identifier-only fail-open, and ADR 001's single-binary/no-third-party-dependency constraints hold (Approach A adds no library). Ratification therefore proceeded without a blocker.

### A — Execution bounds (ratified concrete values)

| Bound | Value | Justification |
|---|---|---|
| Global active-run limit | **8** concurrent runs; over the limit is rejected with bounded reason `run_limit_reached` | MVP runs are light: sequential, no loops, ≤64 blocks, mostly instant QUERY/LOGIC plus fire-and-accept COMMAND delegation. 8 leaves headroom for manual multi-instruction use while keeping goroutines and memory bounded. A plain engine-internal counter — **no new resource-scheduling system** is created. |
| Active runs per Instruction | **1** (reason `run_in_flight`, D-6) | admission precedent of the commands surface |
| Definition size limit | **256 KiB** serialized (reason `definition_too_large`) | far beyond any realistic dozens-of-blocks graph; bounds parse/validate/memory cost at the persistence boundary |
| Blocks per Definition | **1–64** (reason `too_many_blocks`) | bounded canvas per D-11; bounds validation cost and max_steps meaning |
| Edges per Definition | **0–128** (reason `too_many_edges`) | ≤ 64·64 potential edges; 128 bounds the graph well below the dense limit |
| `execution.timeout_seconds` | default **30**, allowed **1–3600** | MVP blocks are bounded (queries instant; COMMAND delegation returns on acceptance, never waits for a terminal state), so 30 s is generous; 1 h is the absolute ceiling |
| `execution.max_steps` | default **128**, allowed **1–256** | each block executes at most once (≤64), so the cap is a belt-and-braces bound that also survives future block-set growth |
| Result size limit | **64 KiB** serialized (reason `result_too_large`; per-step output summaries truncated with a bounded token) | results are summaries for legibility and small local models (D), not payloads |
| Completed-run history | **50 runs / 24 h**, whichever evicts first (Q-2) | **active runs are never evicted by this limit**; completed-run loss on restart is accepted and documented |

### B — Graph semantics (unambiguous rules, ratified)

1. **Entry point**: a block with **no incoming edges**. A valid Definition has ≥1 block.
2. **Reachability**: in a validated finite DAG every block is reachable from at least one entry block (a graph property guaranteed by the acyclicity rule below); no Definition passes validation with an unreachable or orphaned block.
3. **Acyclicity**: edges must form a **DAG**; a cycle is rejected at create/update with reason `cycle_detected` (never discovered at run time).
4. **Execution order**: a **deterministic topological order**; ties are broken by the block's position in `blocks[]` (list order is part of the Definition contract). MVP execution is **sequential** — one block at a time, no parallelism.
5. **Conditional branching**: `goalm.logic.condition` declares exactly two output ports, `true` and `false`. **Every edge leaving a condition block must specify `from_port` ∈ {`true`, `false`}** (reason `invalid_port` otherwise); at run time the condition activates **exactly one** port and edges from the non-taken port are inactive. **All other block types have a single default port**: their edges must leave `from_port` empty (reason `invalid_port` otherwise).
6. **Merge (join) in MVP: allowed, as OR-activation.** A non-entry block **executes iff at least one incoming edge is active** (source executed, and for a condition source the edge's port is the taken one). Edges from skipped or non-taken sources are inactive and **never block** execution. Each block executes **at most once** per run (single topological pass) — no re-entry, no loops by construction.
7. **Skipped blocks**: a block with no active incoming edge is `skipped`; it is recorded as a step with state `skipped` and **produces no output**.
8. **References to non-executed results**: a binding `{{blocks.<id>.output.<field>}}` that resolves to a skipped/not-yet-executed block, an unknown block, or an undeclared field **fails the referencing block** with bounded reason `unresolved_reference`; a block failure fails the run (D-6 fail-run-by-default). A reference is **never silently null**.
9. **Blocks without a mandatory result**: every block type declares its output contract; a block that produces no meaningful value yields its declared typed empty/null value, recorded in its step output. The run does not require any particular block to produce a value.
10. **Completion through output**: a Definition may contain **at most one `goalm.output` block** (reason `duplicate_output_block`), and it **must be a sink** — no outgoing edges (reason `output_block_not_sink`). The run's `result` payload is that block's output. With **no output block, or a skipped one**, the run completes `succeeded` with `result: null`, recorded as such — a missing result is explicit, never fabricated.
11. **Graph validation errors** are definition-time, bounded-token rejections (never run-time discoveries): `invalid_name`, `duplicate_block_id`, `duplicate_edge`, `unknown_edge_endpoint`, `unknown_block_type`, `cycle_detected`, `invalid_port`, `duplicate_output_block`, `output_block_not_sink`, `too_many_blocks`, `too_many_edges`, `definition_too_large`, `invalid_execution_bounds`, `invalid_input`, `duplicate_output_field`, `unsupported_format_version`.

### C — Execution semantics (preserved, plus delegation clarification)

Preserved unchanged from D-6: **accepted ≠ completed**; **`running` ≠ readiness** (the absent readiness concept stays absent; R-3.1A-ACC unaffected); **no automatic rollback**; **cancellation does not undo already-performed external side effects**; **the run pins a Definition snapshot at admission** (later edits never mutate a running or recorded run).

**Delegation clarification (ratified):** the engine's `timeout_seconds` and cancellation apply **only to its own scheduling loop and to the instantaneous block classes** (INPUT/LOGIC/QUERY/OUTPUT — pure in-process computation and reads). A COMMAND block that has **already delegated** to `CommandService` **cannot be recalled**: the delegated operation proceeds to its existing outcome regardless of the run state. The engine **never promises that a delegated operation will stop** — none of the delegated services offers a recall primitive, and inventing one would duplicate ADR 017 arbitration. On timeout/cancel, a dispatched COMMAND step is recorded with its acceptance state (`dispatched, accepted`) and the run ends `timeout`/`cancelled`; the step's truthfulness survives the run state.

### D — Agent discovery contract (future Code Mode; designed now, implemented later)

A **compact representation** exists for discovery: `{id, name, title, description, inputs[] (name, type, required), outputs[] (field, type), agent_visible}`. `goal.search / goal.list / goal.describe` return **only** this compact form — **the full graph (blocks, edges, configs, layout) is never transmitted for ordinary discovery or run admission**; running requires the stable `id` (or unique `name`) plus the declared input arguments. Sizing notes for **small local models**: `description` is bounded to **2048 characters**, the compact form is small by construction (bounded inputs ≤32, outputs ≤64), ordering is **locale-independent** (name ascending, exact bytes — no case folding, no alias normalization), and error/bounded-token surfaces stay legible. `agent_visible` gates discoverability **only** and never grants execution rights (E).

### E — Security refinements (ratified; all map onto D-13, none widens it)

- `agent_visible` is **not a permission** — it filters discovery only; execution rights come solely from the subject's per-operation authorization (D-13).
- **Per-operation authorization** on every run and every action-bearing block, through existing authorized service paths with the run subject's identity.
- **No privilege escalation**: composition cannot exceed the subject's rights; permission-filtered discovery prevents enumeration of what the subject may not run.
- **Bounded execution**: A's limits (size, blocks, edges, timeout, max_steps, result size, global/per-instruction run caps) are enforced at admission and at validation.
- **Declarative expressions without eval/shell**: bindings are the fixed `{{blocks.<id>.output.<field>}}` form and typed inputs only; there is no expression language, no eval, no shell, no dynamic code — handlers are compiled Go (D-7).
- **Strict typing**: input arguments are validated against the declared `inputs` schema (type, required, bounded sizes: string ≤4096 chars, number/boolean as declared, json ≤16 KiB per argument) **before admission**; mismatches are bounded rejections.
- **Audit identifier-only**: ADR 007 pattern; instruction events carry ids/names/changed-field names/reasons — never argument values, never secrets.
- **No secrets in results and logs**: Definitions carry no credentials; results contain only values produced by QUERY/LOGIC/INPUT blocks from existing read surfaces; bounded error reasons never embed raw internals.

### F — Name, uniqueness and rename rules (Q-5, ratified)

- **Stable internal ID** (`ent_…`, existing `generateID` convention): immutable for the record's lifetime; **all internal references (layout keys, bindings, future imports) use IDs, never names**.
- **Machine-readable `name`**: pattern `^[a-z0-9][a-z0-9_-]{2,63}$` — length **3–64**, lowercase letters, digits, `_`, `-`, **must start with a letter or digit** (no leading `-`/`_`). **Unique across the registry, exact and case-sensitive** — no case folding, no Unicode normalization, no alias matching.
- **`title`**: display name, required, ≤128 characters. **`description`**: optional, ≤2048 characters (the discovery bound, D).
- **Rename**: allowed at any time; increments `revision` (a name is a semantic field — it is the future Code Mode handle); the **old name is not reserved and no alias is created**; external references by name break on rename (documented), which is why `id` — not `name` — is the stable handle.
- **`agent_visible`**: default `false`; governs discovery visibility only (D/E).
- **`format_version`**: the Definition-format version, currently `1`; create/update require exactly `1` (reason `unsupported_format_version` otherwise). It is **independent of the repository `schema_version`** (10).
- **`revision`**: starts at **1** on create (the service enforces it; a caller-supplied revision is ignored); every semantic change increments it by exactly **+1**, computed by the service from the stored revision (a caller can never set it arbitrarily); layout-only changes never increment it; a run's snapshot records the revision it executed.

## Out of scope

- MCP server / SDK / sandbox implementation; scoped API tokens; WebSocket / mobile clients.
- Durable execution history; instruction scheduling/triggers (autostart-style); readiness/wait semantics; loops; parallelism; nested instructions.
- Instructions import/export (format anticipated per Q-1; not implemented).
- LLM inference blocks, HTTP integrations, plugins, marketplace.
- GPU research, branding changes.
- *Ratification 2026-12-06 supersedes the former "no schema migration / production code now" boundary: slices I-1… are authorized to proceed through the normal gates after ratification; dependencies, MCP, tokens and branding changes remain excluded.*

## Security analysis (no bypass)

Every execution path (UI button, REST call, future MCP adapter) funnels into the same engine admission → per-block service delegation → existing authorized paths. There is no engine-local shortcut around `CommandService`/`InstanceService`/`PipelineService`, hence none around ADR 017 arbitration, session/CSRF checks, or the audit trail. Composition cannot escalate: block handlers receive only the subject's context and the run's bounded inputs; permission-filtered discovery prevents a subject from even enumerating what it may not run. Import never executes. The declarative-only storage rule removes the eval/shell class of bypasses entirely for the MVP.

## Acceptance (obligations for the implementation slices, NOT run here)

When slices are authorized, acceptance must cover: Definition validation (acyclicity, references, size, uniqueness) incl. negative cases; run admission and snapshot isolation (edit-during-run); accepted-≠-completed semantics for COMMAND blocks (a started model is never claimed ready); timeout / max_steps / cancel behaviour incl. no-implicit-rollback; structured result shape; per-block bounded errors and `target_missing`; audit events for create/update/delete/run/cancel; authorization denied paths; the I-0 vertical slice end-to-end; editor wireframe conformance (list/CRUD/run/progress/result, RU/EN, light/dark, responsive, unsaved-changes guard); i18n parity; the maintained browser suite extended with an `instructions` suite; `docs/API.md` + user guides updated per DEVELOPMENT.md.

## Risks and unresolved decisions

**Risks:** (1) scope creep toward a general workflow engine — mitigated by the closed block set, DAG-only, no loops, D-8 deferrals; (2) the readiness trap — a future «wait» block would collide with frozen ADR 015 and the R-3.1A-ACC open question; explicitly deferred; (3) editor complexity in vanilla JS — mitigated by compact scope, auto-layout and the D-11 contract-agnostic wire format; (4) portable-config coupling — excluded in the MVP (D-5); (5) MCP authorization depends on G3-TOKENS-01 — design-only compatibility declared now, implementation gated there.

**Owner decisions (ratified 2026-12-06; these ANSWER Q-1…Q-6 and close them):**

- **Q-1 — Portable configuration: ACCEPTED, exclude.** Instructions are excluded from the Portable Configuration bundle in MVP v2.4.0 (mirroring commands). A **versioned format for a future separate Instructions import/export must be anticipated** (the Definition already carries `format_version`; a future Instructions bundle carries its own version). That future import **must account for ID remapping and matching of related entities** (the ADR 018 patterns). Import/export is **not implemented now**.
- **Q-2 — Execution history: ACCEPTED, bounded in-memory.** Active runs, completed runs+results, and the durable identifier-only audit are **separated layers**; **active runs are never evicted** by the history limit; **loss of completed-run history after restart is acceptable in the MVP and must be documented**. A durable execution history is **not implemented**.
- **Q-3 — MVP Block Registry: ACCEPTED.** The eight proposed types (`input`, `command.run_saved`, `command.dispatch`, `query.instances`, `query.resources`, `logic.condition`, `logic.set_variable`, `output`) are the MVP set. Wait-for-state, loops, parallel execution and nested Instructions are **deferred**.
- **Q-4 — Visual Editor: ACCEPTED, Approach A** (current vanilla stack, compact node-based canvas, SVG edges). **Before the full I-5 implementation, a small technical prototype** must be built and evaluated: block creation, moving, connecting, deleting, zoom/pan, and layout save/restore. If the prototype reveals a material limitation, the agent must present the **concrete blocker and an alternative** instead of proceeding. **No general-purpose graphics framework is to be built.**
- **Q-5 — Machine-readable name: ACCEPTED.** Stable internal ID; unique machine-readable `name`; `title`; `description`; `agent_visible` default `false`. The **exact name/uniqueness/rename rules** are fixed in clarification F below. Internal references use **stable IDs**; `agent_visible` governs **discoverability only, never the right to execute**.
- **Q-6 — COMMAND blocks: ACCEPTED, both forms.** `command.run_saved` and `command.dispatch` are both supported; direct dispatch is **restricted to the existing six lifecycle tokens** and goes through the **existing `CommandService`** — lifecycle arbitration is **not duplicated**.

## Implementation plan (proposed slices; each needs separate authorization)

| Slice | Functional result | Depends on | Components | Acceptance focus | Test strategy | Effort | Risks |
|---|---|---|---|---|---|---|---|
| **I-1** Domain + Persistence | `instructions` collection, schema v10, Definition model, CRUD service + audit | I-1 only | `internal/domain`, `internal/storage`, `internal/application`, repository tests | validation contract; revision/snapshot semantics; delete rules | Go unit tests (repository + service), audit assertions | S–M | migration regressions |
| **I-2** Block Registry + Engine core | registry contract; INPUT/OUTPUT/LOGIC/COMMAND/QUERY handlers; engine loop; timeout/max_steps/cancel; structured results | I-1 | new `internal/instructions` (or `internal/execution`), Block Registry | D-6 semantics incl. no-rollback; bounded errors; admission `run_in_flight` | Go unit tests with fake service seams; race-safe engine tests | M | engine/service boundary creep |
| **I-3** Instruction Service + REST API + **I-0 vertical slice** | registry API (CRUD, run, status, cancel), `docs/API.md`, **end-to-end: create → save → run existing Command → structured result** | I-2 | `internal/webui/handlers`, routes (`requireAuthCSRF`), API.md | API contract; auth/CSRF; I-0 slice green | handler tests + API doc review; I-0 as a Go integration test | M | contract drift vs ADR |
| **I-4** Instructions UI | list view: create/edit/copy/delete/manual run/result view | I-3 | `index.html`, `app.js`, i18n EN/RU, `style.css` | RU/EN, themes, responsive, unsaved-changes guard | browser suite `instructions.cjs` (new suite, TOTAL convention) | M | view integration regressions |
| **I-5** Visual Editor | graph canvas (Approach A): catalog / canvas / properties / top bar; layout persistence; validation display | I-4 | `app.js`, `style.css`, SVG overlay, editor suite | wireframe conformance; layout non-semantic; dynamic nodes use classes | browser suite (geometry + interaction), DOM-id test discipline | L | vanilla-canvas complexity |
| **I-6** Execution UX + Integration + Acceptance | run-progress display, result panel, full integration pass, Owner acceptance, release reconciliation into v2.4.0 | I-5 | all of the above + docs reconciliation | D-6 UX legibility; progress + result; acceptance record | full chain (go test / vet / builds / browser suite) + manual acceptance | M | scope at acceptance time |

No separate long governance cycle per internal slice: slices I-1…I-6 follow one ratified ADR contract; each slice still lands through the normal gates (implementation → tests → commit → publication → CI).

## Consequences

- A new domain entity, persistence collection (schema v10), public API surface, and a new UI view/editor enter the product — all additive; existing contracts (commands, pipelines, resources, portable bundle) are untouched in the MVP.
- The Execution Engine becomes the single future integration point for MCP / mobile / WebSocket (D-2/D-12), which retires the risk of parallel executor systems.
- The absent model-readiness concept stays honestly absent: no instruction, badge or result may imply model readiness (D-6; R-3.1A-ACC remains a separate OPEN row).
- Documentation obligations on implementation: `docs/API.md` (new endpoints), user guides EN/RU (mirrored), CONFIGURATION.md only if config fields are added, ROADMAP/BACKLOG reconciliation per slice.
- **Downgrade limitation (schema v10, ratified):** a binary older than v10 does not know the `instructions` key and rewrites the repository on save — **downgrading an already-migrated repository to a pre-v10 binary silently drops the `instructions` collection on that binary's next save** (the documented commands precedent, extended). There is no backward-compatibility guarantee for instructions across a downgrade; recommend a full `goal_repo.json` backup before downgrading.

## Ratification

**Accepted 2026-12-06.** The Owner approved the architecture direction (Instructions + Visual Editor + future MCP Code Mode), answered Q-1…Q-6 (all ACCEPTED, recorded under «Owner decisions»), required the pre-ratification clarifications A–E plus the Q-5 name rules (recorded under «Ratification clarifications»), and authorized the first implementation slice **I-1 — Instruction Domain + Persistence** in the same decision. The agent applied the Owner's decisions verbatim; the conflict check against existing ADRs found **no material contradiction** (see the clarifications preamble), so ratification proceeded without a blocker. This ADR's ratification does **not** authorize commits, publication, dependencies, MCP, sandbox or tokens; slice I-1 lands through the normal gates (implementation → tests → commit → publication → CI) and remains uncommitted until the Owner's commit gate.

## I-2 implementation reconciliation addendum (2026-12-06)

Implementation-level refinements made while building I-2 (Block Registry + Execution Engine). Each is consistent with the ratified contract; items stricter than, or refining, the ADR wording are disclosed explicitly.

1. **Binding grammar fixed (three namespaces).** Clarification E's «fixed `{{blocks.<id>.output.<field>}}` form and typed inputs only» is implemented as exactly three reference namespaces: `{{inputs.<name>}}`, `{{blocks.<id>.output.<field>}}`, `{{vars.<name>}}`. Any other string is a literal; a grammar-shaped string that does not resolve fails with `unresolved_reference` (B-8) and is never silently null. The `{{vars.<name>}}` namespace is the run-context binding of `goalm.logic.set_variable` (D-7 table: «bind a value into the run context for later references»). No expression language, no eval, no shell.
2. **Output-contract completion rule (refines B-10).** B-10's «no output block ⇒ `succeeded` with `result: null`» applies when the Definition declares **no output contract** (`outputs[]` empty). When a contract **is** declared and the `goalm.output` block did not execute, the run fails with `missing_output_contract`. When the output block executes, its result must match the declared contract **exactly** — same key set (no missing, no extra fields) with declared types honored — else `output_contract_unmet`. A no-contract, no-output-block run still completes `succeeded` with `result: null` as B-10 states.
3. **Intermediate caps (refines the A-table result row; disclosed).** The A table's parenthetical «per-step output summaries truncated with a bounded token» is implemented as **fail-at-cap instead of truncation**: a step output over **16 KiB** fails its block (`step_output_too_large`); cumulative variables over **64 KiB** fail the run (`variables_too_large`). Rationale: truncation would silently falsify a value that later bindings resolve, colliding with the never-silent-null / no-fabricated-results rules. The ratified **64 KiB** final-result cap (`result_too_large`) is kept unchanged; because the 16 KiB per-step cap fires first for a single output block, it stands as defense-in-depth.
4. **Layout bounds (bounded I-1 review C).** The persisted layout is bounded at save time: at most **512** entries (`layout_too_many_blocks`); finite coordinates with |x|, |y| ≤ **10 000 000** (`invalid_layout_coordinates`); zoom finite and within **0–16** (`invalid_layout_zoom`; zero means «view state not set»). A nil layout is valid («cleared»). Layout never affects semantic validation and the engine never reads it (D-3/D-4).
5. **Timeout / cancellation slot semantics.** On timeout the run is marked `timeout` immediately (first-wins terminal decision), but the admission slot is held until the executor goroutine settles: an already-delegated COMMAND cannot be recalled (clarification C) and the engine never releases the slot while work continues. Cancel marks `cancelled` immediately; a repeat cancel is a no-op; after settle the run is no longer addressable (`run_not_found`). A dispatched step survives the terminal state with its acceptance state recorded, per the C clarification.
6. **Permission enforcement.** `instructions.run` is required at run admission and at cancel; every COMMAND block requires `commands.execute` from the run subject (`permission_denied`). Grants are exact and case-sensitive; `agent_visible` is never a permission (E). Granular per-token authorization arrives with G3-TOKENS-01 and is not faked here.
7. **Engine placement and delegation bridge.** The engine lives in `internal/instructions` (the I-2 plan row allowed `internal/instructions` or `internal/execution`). It depends only on `internal/domain`, `internal/resource` and locally declared seam interfaces; the single bridge to lifecycle effects is `internal/application/command_delegate.go`, which maps `CommandService` outcomes onto bounded engine reasons (`target_missing`, `launch_in_flight`, `unknown_command`, `command_missing`, `dispatch_failed`). No second arbitration, no readiness claim (accepted ≠ completed; running ≠ readiness).
8. **Query-block output contracts.** `query.instances` returns the closed projection `{count, instances[{id, model_id, state}]}` — never environment values, executables, args or sensitive configuration. `query.resources` returns the published resource-report projection; an unavailable reading stays unavailable (`value: null` plus its reason), never a fabricated 0.

## I-3 implementation reconciliation addendum (2026-12-06)

Implementation-level refinements made while building I-3 (REST API + application wiring + I-0 vertical slice). Each is consistent with the ratified contract; items stricter than, or refining, the ADR wording are disclosed explicitly.

1. **Composition-root wiring.** Exactly ONE Block Registry, ONE InstructionService and ONE Engine are built per application in `RouteRegistry` (the composition root); the transport adapter (`InstructionsHandler`) is thin — no business logic, no execution state, no registry schema copies. The engine reaches lifecycle effects only through the existing `CommandService` bridge (D-9) and the published read surfaces (QUERY reuses D-10 projections; `unavailable ≠ 0`). Test seams (`WithInstructionCommands`, provider options) are wiring-time only and install before the first request.
2. **D-9 resolution timing clarified (refines the snapshot wording).** The admission-time snapshot is a snapshot of the **Definition**, not of the infrastructure: a saved Command is resolved **live at block invocation** (`CommandService.ExecuteSavedCommand` re-reads the stored command per call), and a delegated target may change mid-run with the delegate's own semantics deciding the outcome. A command edited mid-run therefore takes effect at the next invocation deterministically; a deleted command yields the bounded `command_missing` reason while the outcome identity (command id) is still echoed. This is pinned by a changed-mid-run regression test.
3. **Clarification C refinement (delegation).** A dispatched COMMAND **cannot be recalled**: cancel and timeout apply to the scheduling loop and to instantaneous blocks only; a run holding an in-flight delegation keeps that delegation's acceptance record and makes **no completion promise** for it. The engine never waits for the executor on the cancellation path (the terminal state is immediate, first-wins).
4. **Bounded engine shutdown.** `Engine.Shutdown(ctx)` is installed at application exit (after the listeners are down, before the Supervisor shutdown): it marks every non-terminal run `cancelled` / `run_cancelled` (first-wins vocabulary), cancels the run contexts and waits only until the ctx deadline (5 s at the server layer). It is bounded, never unbounded; draining runs hold their admission slot until they actually settle; Shutdown emits **no audit event** (application exit is a lifecycle action, not a user cancellation) and repeats are idempotent.
5. **REST contract as built (15 endpoints, see `docs/API.md`).** Run admission answers `200 {run_id, instruction_id, state:"running"}` — an **admission receipt** (accepted ≠ completed); the terminal result is read through `GET /api/v1/runs/{id}` (live or archived) or `/runs/recent`. Browsers get the run id from the receipt and poll; WebSocket/SSE are **not** part of I-3. Transport body guards (512 KiB definition writes → `413`; 1 MiB run args → `413`) sit **before** parsing and do not replace the ratified 256 KiB service-side Definition bound. Literal routes win over the wildcard `{id}` routes (Go 1.22 precedence), so `/instructions/discovery…` never collides with `/instructions/{id}`.
6. **Discovery as built (clarification D).** The compact representation is exactly `{id, name, title, description?, inputs[{name,type,required}], outputs[{field,type}], agent_visible}`; the full graph requires the administrative Definition fetch. Hidden Definitions answer the describe leg **identically** to missing ones (`404 instruction not found: <name>` — the echo is the caller's own input; no distinct hidden/forbidden token exists). The `?q=` filter is a case-sensitive substring on name/title; the list is name-ascending (byte order, locale-independent). `agent_visible` gates discovery only and is never a permission.
7. **Registry metadata is declarative, never enforcement.** `GET /api/v1/blocks` serializes the registry's own `config_fields` / `config_exactly_one_of` / `ports` declarations (with `allowed_values`, `pattern`, `binding_allowed`); the `ValidateConfig` closures remain the **single enforcement** and the metadata tests pin the mirror. Executable handlers, closures and implementation internals are never disclosed. An empty `config_fields` array means the type accepts only an empty config; fields checked against closed sets at **definition** time (`dispatch.command`, `condition.op`, `set_variable.name`) declare `binding_allowed:false`.
8. **Authorization subject.** GoAl's current authorization has exactly one subject class — the authenticated session — so a run subject carries the two ratified permissions (`instructions.run` at admission/cancel, `commands.execute` for every COMMAND block) and the session user as id. No granular or per-token authorization is faked here (G3-TOKENS-01 remains the owner of that model); existing auth/CSRF contracts are unchanged: reads require a session, mutations and run admission require session + CSRF.
9. **Audit and history as built.** The taxonomy is exactly `instruction.create|update|layout|delete` (identifier-only; update records changed field **names** + revision) plus engine `instruction.run` (`run_id`, `instruction_id`, `revision`) and `instruction.run.cancel` (`run_id`, `instruction_id`). Inputs, results, steps, titles and secrets are never recorded; delegated lifecycle actions keep their existing Commands-surface audit only (no duplicated events). Completed-run history is in-memory and bounded (50 runs / 24 h, actives never evicted) with **no** durable execution collection and no new migration — a restart empties `/runs/recent` (disclosed in `docs/API.md` and CONFIGURATION.md).

## I-6 reconciliation addendum (2026-12-15)

Documentation reconciliation produced by the I-6 Stage 0 gap probe. **No production code, no persisted contract and no execution semantics changed**: this addendum records what was already built and published. ADR 029 stays **Accepted**; ADR 015 stays **FROZEN**.

1. **`ExecutionResult` field names as built (refines D-6).** D-6's structured-result list names the snapshot revision `instruction_revision` and its per-block entries by `id`. The published wire fields are **`revision`** (`ExecutionResult.Revision`) and **`block_id`** (`StepResult.BlockID`), and the record additionally carries **`instruction_name`**, which the D-6 list does not mention. The as-built field set is exactly `{run_id, instruction_id, instruction_name, revision, state, inputs?, steps?, result?, error?, started_at, finished_at?}` with each step `{block_id, type, state, started_at?, finished_at?, output?, error?}`; `docs/API.md` already documents it. The divergence is **naming only** — `revision` means precisely what D-6 means by `instruction_revision` (the Definition revision the run executed) and `block_id` is the block's own id — and no field was added, removed, re-typed or re-ordered on the wire. **Backward compatibility is preserved by keeping the published names:** renaming `revision` to `instruction_revision` (or `block_id` to `id`) would break every published consumer of `GET /api/v1/runs/{id}`, `/runs` and `/runs/recent` for no semantic gain, so the wire contract stands as published and this addendum supersedes the D-6 wording where the two disagree.
2. **Execution semantics are unchanged.** Admission and `run_in_flight`, admission-time Definition snapshot isolation, accepted ≠ completed, timeout / `max_steps` / cancel, no implicit rollback, the bounded per-block reason vocabulary (including `target_missing`), the authorization boundary and the audit taxonomy are exactly as ratified in D-6, clarifications A/B/C and the I-2/I-3 addenda. Nothing here widens, narrows or reinterprets them.
3. **`agent_visible` is a discovery filter, never a permission (confirms clarification E).** The engine does not read `AgentVisible` at all. A visible Definition grants no execution right to a subject without `instructions.run`, and a hidden Definition withholds no execution right from a subject that holds it; both discovery legs keep answering a hidden Definition identically to a missing one, and the administrative fetch still serves it in full.
4. **Step states stay terminal-only.** A block is recorded `succeeded`, `failed` or `skipped`; there is no `running` step state, no per-block "currently executing" marker and no percentage progress, and the result panel never simulates them. Per-step `started_at` / `finished_at` are exposed on the wire but are not rendered. Introducing a live step state would be a D-6 contract change and is **not** part of I-6.
5. **Shipped status and the limitations that stay.** The management UI (I-4) and the visual editor (I-5A/I-5B) are implemented, published and closed, so `docs/API.md` and `docs/CONFIGURATION.md` no longer describe the visual editor as absent; the editor adds no endpoint of its own and rides the Definition and layout writes above. Still absent and still out of scope, unchanged by I-6: MCP, scoped API tokens, durable execution history and portable-config inclusion.

## Cycle H layout-contract unification addendum (Owner-approved 2026-12-20)

Cycle H — Editor Layout Contract Unification — is the last planned functional change before v2.4.0. It is **STRICTLY client-side** (`internal/webui/static/editor.js` + its browser legs + documentation): no Go production, REST API, storage schema or save-channel-order change; the D-3/D-4 wire shape, the two-channel write order (Layout then Definition) and the layout bounds are untouched. ADR 029 stays **Accepted**. The addendum records the unified editor contract the Owner ratified on 2026-12-20 (10 decisions); the design record lives at `E:\tmp\mmrr-v2.4.0\cycle-h\CYCLE-H-DESIGN.md`.

1. **One contract for every Layout channel (supersedes the FIX-23/24 coordinate carve-out).** A block move, an **unsaved Auto-layout** arrangement, a comment and a connection color all behave alike: they mark the editor unsaved (decision 1 — schema/metadata changes need an explicit **Save**); **Save** / **Save-and-exit** commit the current coordinates (decision 2 — unchanged); «Остаться» keeps the whole draft (decision 5 — unchanged); and «Выйти без сохранения» reverts EVERY channel — coordinates, comments, colors — to the **last server-confirmed** state (decision 3). The old split where coordinates/viewport "stay saved on close" while only metadata reverted, and the AUTO-LAYOUT-DISCARD-01 pre-click baseline revert (contract 3.1/3.3/3.5, including «manual moves made before the click survive»), are SUPERSEDED: manual moves made before AND after an auto-layout click are reverted like every other draft change (decision 4).
2. **The confirmed snapshot is the single geometry source (decision 9).** `confirmedLayout` — the open-time server snapshot, refreshed only by committed writes — is the revert source on discard; the auto-layout baseline machinery stays in place for the commit-side RECON logic (no over-refactor), it is simply no longer the discard revert target. The Cycle A/F/G protections are PRESERVED verbatim: RECON-01 (a committed save keeps its captured baseline), RECON-02 (an unverifiable Layout outcome REFUSES the destructive discard), ARB-01 (a rejected write never promotes), ARB-06 (the close-path Layout write is mandatory on every action) and G1/G2/G3.
3. **The camera always auto-saves (decisions 6/7).** The close-path write sends the CURRENT viewport on every action — also when «Выйти без сохранения» reverts everything else — and a camera-only change (zoom buttons, pan, reset, touch-zoom) never marks the editor unsaved and never raises the unsaved-changes dialog. The pre-auto-layout VIEWPORT revert is removed with the baseline geometry revert for the same reason.
4. **Open-position fallback (decision 8).** A block the server never confirmed coordinates for keeps its OPEN-time position on discard; draft coordinates are never written on that path.
5. **History is preserved (decision 10).** Earlier Owner decisions under which a discard persisted manual moves are superseded by this addendum; the historical records — including the Cycle G acceptance, which stands as the historical result under the OLD contract — are not rewritten. The user-facing documentation (USER_GUIDE EN/RU, the v2.4.0 release notes EN/RU) states the unified contract.

## Confirmed Layout Protection addendum (Owner-approved 2026-12-22)

Confirmed Layout Protection is the concluding limited client-side fix for the final
independent re-confirmation of the v2.4.0 release candidate (`RECONFIRM-R1.md`, FAIL
verdict: R1-RC-F1 / R1-RC-F2 / R1-RC-F3). It is **STRICTLY client-side**
(`internal/webui/static/editor.js`, its modal markup, i18n EN/RU, browser legs and
documentation): no Go production, REST API, storage-schema or Layout PUT → Definition
PUT order change. ADR 029 stays **Accepted**. The addendum records the Owner decisions
of 2026-12-22 (D-1 YES, D-2 OPTION B, D-3 YES, D-4 YES); the analysis and evidence
records live at `E:\tmp\mmrr-v2.4.0\clp-fix\`.

1. **The unified write-time gate (fixes R1-RC-F2; the non-bypassable boundary).** ONE
   action-agnostic safety check sits immediately before the mandatory close-path Layout
   write: `layoutUnconfirmed || layoutConflict || definitionUnconfirmed ||
   layoutUnexplained`. While ANY flag stands, the automatic write is **forbidden
   REGARDLESS of dirty and of the close method** — clean close (no dialog), discard,
   Escape, forced close and the final Layout PUT after «Сохранить и выйти» are ALL
   covered (a committed save clears every flag first, so the gate is a no-op there — it
   fires only when a flag survived into the close). The three action-scoped (discard-only)
   refusal gates of R1-F3 are REPLACED by this ONE check. The only Layout write not
   behind the gate is the explicit user Save — user intent, and its committed outcome is
   itself positive evidence clearing every flag. `dirty` is never read as a proof of
   write safety (a camera-only CLEAN editor can stand in an unconfirmed state).

2. **Monotonic uncertainty and positive reconciliation only (fixes R1-RC-F1).**
   `layoutUnconfirmed` is MONOTONIC within the session: it is cleared ONLY by (a) a
   committed Layout write or (b) a positive reconciliation — a READABLE read-back that
   matches either the retained capture (promotion, exactly as before) or the last
   CONFIRMED snapshot on the SCHEMA channels (blocks + edges + comments + colors,
   complete keyset both directions; the VIEWPORT is EXCLUDED — the viewport is never
   grounds for confirming schema content). ANY other readable state sets
   `layoutUnexplained` (D-1 YES: the unexplained-readable-state protection) and the
   flags STAND; an UNREADABLE read-back leaves every flag standing. The capture slot is
   RETAIN-OLDEST: a second unknown outcome while a capture stands NEVER displaces it —
   ONE slot, no pending-snapshot chains (Owner constraint). The rejected branch never
   clears the uncertainty while a capture stands (the existing guard). Comments are
   compared VERBATIM (no trim): significant whitespace and newlines never create a false
   equality confirmation; absent/whitespace-only ≡ '' per the actual storage semantics
   (a comment is written only when non-blank). Unlimited consecutive failed attempts
   therefore never unlock a destructive write; clearing happens only on a confirmed save
   or a trustworthy reconciliation with the ACTUAL server state.

3. **Safe-exit dialog — the LIMITED clarification of ARB-06 and Cycle H decision 7
   (D-2 OPTION B).** While the gate forbids the automatic write, the user is offered a
   safe exit WITHOUT a server write ONLY after a SEPARATE explicit confirmation: the
   dialog «Не удалось подтвердить состояние инструкции» with «Остаться» (the safe
   default) / «Выйти без сохранения» (i18n keys `editor.safeExit.*`, RU text exactly as
   the Owner supplied, EN mirror). **Остаться**: the editor stays open, the WHOLE draft
   stays in memory, ZERO additional writes. **Confirmed exit**: the editor closes with
   ZERO additional Layout PUTs and ZERO additional Definition PUTs — server data
   untouched, the local draft discarded, the camera NOT saved. Priorities: (1) server
   data preservation, (2) local draft preservation, (3) the possibility of a conscious
   exit, (4) camera position preservation. ARB-06 (the close-path Layout write is
   mandatory on every action) and Cycle H decision 7 (the camera always auto-saves on
   close) REMAIN IN FORCE in EVERY normal confirmed state — the clarification applies
   EXCLUSIVELY to the state in which the automatic-write safety cannot be confirmed. No
   auto-confirmation via Escape, repeat close or forced close (a repeat close while the
   dialog stands is ignored; a forced close refuses with the existing unconfirmed
   message); if the dialog cannot be shown, NO destructive write is performed (the safe
   default applies); an ordinary mandatory-Layout-PUT refusal never becomes a silent
   successful close; no automatic re-Save is initiated; on a detected conflict the
   unconditional overwrite of foreign data is never used as an automatic recovery — the
   recovery path is the user's explicit re-save (positive evidence) or a reload.

4. **Residual boundary (disclosed; registered for a future release).** A foreign write
   landing BETWEEN the client's last readable verification and the subsequent close-path
   PUT is undetectable client-side — the API has no conditional write (no If-Match /
   expected-revision on `PUT /instructions/{id}/layout`; the server validates and
   wholesale-replaces). Closing this residual needs a minimal server-side addition and
   is NOT client-only; it is registered in BACKLOG for the period after v2.4.0 and is
   NOT implemented here (scope discipline: the re-confirmation P1s do not require it).
