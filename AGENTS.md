# GoAl Agent Instructions

## Product goal

Build a lightweight single-binary manager for local AI runtimes and models. Windows and Linux are first-class platforms.

## Required checks

Before completing a task, run:

- `gofmt -w .`
- `go test ./...`
- `go test -race ./...`
- `go vet ./...`
- Windows and Linux builds where platform code changed
- Formatting checks run under the toolchain pinned by `.go-version` (the one GitHub Actions' setup-go uses), not only the locally default `go`.
- `gofmt -l` output is inspected in full, without any filter that could hide file names; PASS is valid only when the command exits 0 AND stdout is genuinely empty.
- The shipped file contents are checked (terminating newline, line endings); before a commit, the staged bytes are verified identical to the checked bytes.
- Never claim PASS on partial or filtered output.

## Verification environments

Three environments verify the same bytes, in this order:

1. **Windows (this host, `E:\PRJ\goal-starter`) — primary development.** All development, `gofmt`, `go vet`, `go test`, Windows builds and the full 23-suite browser chain run here first.
2. **WSL Ubuntu (`/home/goalverify/goal-verify`) — local Linux verification, non-root.** A separate copy of the verifiable bytes lives inside the WSL filesystem (never under `/mnt/e`), isolated from every other project. All verification runs under the dedicated unprivileged user `goalverify` (uid 1000, Owner decision 2026-12-11) — never root and never the default Ubuntu user: its own workspace `/home/goalverify/goal-verify`, its own `tests/browser/node_modules`, its own Go toolchain under `/home/goalverify/toolchains/go<version>` (version = `.go-version`), its own Go module/build caches, npm cache and Playwright Chromium cache; Node.js 22 and the system browser libraries are shared read-only installs. No sudo is used for routine verification (`wsl.exe -d Ubuntu -u goalverify -- ...`). The sync direction is always Windows → WSL via `scripts/linux-verify.sh` with a CONTROLLED manifest: `git ls-files` (tracked bytes including uncommitted modifications) plus the explicitly allowed new files, rsync of exactly that set, a mirror sweep removing destination files outside the manifest (never `node_modules/`), and a destination guard (`.goal-verify-workspace` marker at the exact absolute path) that refuses any deletion-style sync to an unverified destination; arbitrary untracked files are never transferred. The WSL copy is never edited directly and never pushes anything. It runs `go vet`, `go test`, `go test -race` (CGO + GCC), the Linux build, `govulncheck` and the browser suites. WSL is a convenience mirror of the CI runner, NOT a replacement: fonts (no Segoe UI — `sans-serif` resolves to DejaVu Sans), system libraries and browser build can differ from `ubuntu-latest`, so GitHub Actions remains the authoritative exact-SHA verification. Never run `wsl --shutdown`, never reinstall or reconfigure the distribution, never touch another project's directories, dependencies or processes inside WSL; a conflicting change to a shared system dependency stops the work and goes to the Owner.
3. **GitHub Actions — final exact-SHA verification.** Publication Gate evidence only; a local green run never substitutes for it.

## Development test host policy

The current development computer is used only for developing and testing GoAl; permanent GoAl and model operation runs on a different computer, which is never touched by this policy.

On the development host, stopping the following requires no additional Owner approval: GoAl instances, acceptance stands created by earlier test sessions, leftover test processes, local inference runtimes that disturb test cleanliness, and occupying test ports. Verify process identity (executable path, creation time) before every stop; prefer graceful termination and escalate to force-kill only for confirmed local processes.

Never touch: other computers, remote runtimes, system processes, the IDE, the current development agent, user data, configurations, source code, logs, or acceptance artifacts.

Before every full test run: check for residual GoAl instances, acceptance processes, fake runtimes, local inference runtimes, occupied test ports, and foreign load; clean the environment when needed. After testing: verify test processes and their children exited, test ports are released, and no unneeded acceptance stands remain. Exception: a stand explicitly requested by the Owner for manual acceptance is preserved until that acceptance completes.

This policy is documentation only: no automatic cleanup in GoAl, no cleanup subsystem, no production-code change.

## Hard constraints

- Never launch runtimes through `sh -c`, `cmd /c`, PowerShell interpolation, or another shell.
- Store and pass process arguments as `[]string`.
- Each `exec.Cmd` has exactly one owner calling `Wait`.
- HTTP handlers must not manage `exec.Cmd` directly.
- Merge model environment variables with the parent process environment.
- Keep the application distributable as one binary.
- Do not expose administration on LAN before authentication and CSRF protection exist.
- Platform-specific behavior belongs in `internal/platform`.

## File ownership

- Process lifecycle: `internal/process/`
- OS process behavior: `internal/platform/`
- Configuration: `internal/config/`
- HTTP and UI: `internal/webui/`
- Fake runtime and integration tests: `testdata/fake-runtime/`
- CI/release: `.github/`, `deploy/`, scripts and build files

Agents must avoid simultaneous edits to the same files unless explicitly coordinated.

## Source of Truth

The repository is the project's long-term memory. Chat is workspace, not memory.

- Chat is for discussion, analysis, acceptance, and design.
- An accepted project direction must live in the canonical `ROADMAP.md` / `BACKLOG.md`, never only in chat history.
- Implemented behavior must be reflected in the relevant documentation.
- When repository and chat disagree, the repository wins.

## Project Handover Protocol

Mandatory context-preservation protocol (PROJECT-HANDOVER-01, Owner-approved 2026-12-17): it guarantees that switching between agents, models, IDEs and sessions loses no context.

Before starting any work every agent must:

1. read `AGENTS.md`;
2. read [docs/agent/HANDOVER.md](docs/agent/HANDOVER.md);
3. study the relevant `ROADMAP.md` / `BACKLOG.md` entries and ADRs;
4. reconcile the recorded state against the FACTUAL `git status`, `HEAD`, index and worktree — recorded state is a claim, git is the evidence;
5. determine the current permitted action from the reconciliation and the authorization record.

`docs/agent/HANDOVER.md` is a compact CURRENT snapshot, not an endless journal. It carries exactly these sections: TASK (identifier, goal, specification, scope); OWNER DECISIONS (accepted decisions, permissions, restrictions); BASELINE (HEAD, branch, remote, divergence); CURRENT STATE (completed work and changed files); VERIFICATION (actual test results, hashes of the verified bytes, evidence paths); ACCEPTANCE (manual-acceptance results, stands, ports, known limitations); BLOCKERS (open questions and STOP reasons); NEXT ACTION (the concrete next permitted step); AUTHORIZATION (the commit / push / tag / release permission states, recorded separately). Long-term product decisions live in the ADRs, `ROADMAP.md` and `BACKLOG.md` and are never duplicated in the handover. The file must never contain secrets, credentials, bulky logs, temporary binaries or personal data.

Update `docs/agent/HANDOVER.md` — without waiting for the whole task to finish — after: an Owner decision; a scope change; a completed implementation stage; verification results; before every STOP; before handing work to another agent; before ending a session.

Recorded authorizations never extend the scope. A new agent may continue already-authorized work only after the factual reconciliation above; technical acceptance is never a commit or push permission.

Read-only and freeze gates are honoured: when changing tracked files is forbidden, keep the operative handover in a separate local artifact inside the project that does not change the frozen manifest, and transfer the necessary facts into `docs/agent/HANDOVER.md` at a permitted stage. The Commit / Publication / Tag-Release / MMRR gates of this file keep their separate meaning.

## UI consistency standard

New sections inherit the existing GoAl UI components and layout patterns; the references are «Сервисы» (Services), «Рантаймы» (Runtimes) and «Пайплайны» (Pipelines). Shared rules: status badge left; name after the status; supplementary information below; actions right; the create button is «Добавить» / «Add»; unified section headers; unified button sizes, fonts, paddings and radii; one scrollbar style; one modal style; one tooltip system; consistent adaptive (table/compact) behaviour; RU/EN and the existing themes; existing CSS components are reused, never re-implemented per section. Section header contract (Owner ratified 2026-12-09): all same-kind section headings share ONE reusable heading component/class (never a per-section implementation). A section heading is ONE compact row — name → info icon (when present) → counter (when present) — built as a single flex group: unified 6 px visual gap, unified vertical alignment (align-items: center), one unified heading-row height, and one unified compact gap to its content following a single reference (the Resources GPU section). No stray child margins, spacer elements, space-between stretching, negative margins or absolute positioning; absent optional elements leave no empty gap; long titles wrap inside the heading container and never overflow it. Interactive header elements keep their accessible activation area, keyboard focus and shared tooltip behaviour. The header icon button is compact (18 px) and never the 44 px list-row action size. Do not create a separate design for each section. Specialized interfaces — including the future visual editor — may own subject-specific components, but they inherit the common application design. No separate ADR or design system is created for this rule.

Information placement standard (Owner ratified 2026-12-09): the interface displays data, states and the actions the user needs to perform directly on the page. Reference information and terminology explanations live in the information tooltip (ⓘ) of the relevant heading. Errors, warnings and critical states are never hidden in tooltips. The rule applies to every new and changed GoAl interface element.

Editor visual standard (Owner ratified 2026-12-10, I-5A-UI-POLISH): the visual editor inherits the common application design — the shared `.btn` / `.icon-btn` / `.filter-bar` / `.form-group` components, the single tooltip system, the theme tokens and one spacing/radius scale; it introduces no separate design system. Block categories own exactly one theme-aware color token each (Ввод/input — blue; Запрос/query — teal; Команда/command — purple; Логика/logic — amber; Вывод/output — green) shared by the catalog, the canvas blocks and the properties panel, and every category also owns an SVG icon from the shared ICONS set and a localized name — color is an additional cue, never the only identifier. The canonical catalog order is Ввод, Запросы, Команды, Логика, Вывод. Catalog rows and canvas blocks show the category icon plus the readable block name; the technical `type_id`, the description and any truncated full text live in the shared tooltip and are never duplicated as visible row content. Connections: neutral edges stay neutral; a condition branch is green (true / Да) or red (false / Нет) through the shared success/danger tokens while its text label is preserved; the `from_port` / `to_port` contract never changes. Canvas: a flat, low-contrast dot grid; block hover never changes geometry; the selected block carries a noticeable category-color ring. Destructive properties-panel actions live in one separated danger zone. Interface icons are SVG only — never emoji. Panel and menu collapse (Owner ratified 2026-12-10, I-5A round 3): the visual editor's «Блоки» and «Свойства» panels collapse INDEPENDENTLY through one compact toggle per panel head, and the GoAl main menu collapses to a 52–56 CSS px icon rail — the brand gear on top, only the section icons, and the expand button to the right of the gear at the panel/workspace boundary (it never moves under the gear or to the bottom of the menu; refined by the Round-4 main-menu rule below: exactly ONE brand mark per state — the compact gear is hidden while the menu is expanded and centred in the rail while collapsed, and the toggle keeps one vertical position at the logo row in both desktop states); all three panel states are pure local view preferences stored in the browser and restored on the next open/reload, and collapsing never changes the instruction contract, the block layout or the mobile drawer. The canvas block delete control is anchored as close as possible to the block's top-right corner without overlapping the ports or their labels, and a block name carries a compact ⓘ trigger ONLY when the instance has a non-empty user comment — that trigger's shared tooltip carries the comment (I-5A FIX-22/23, Owner 2026-12-10, superseding the round-3 contract where every block carried a registry-description trigger); the Block Registry description lives in the catalog's own tooltip and is never mixed with the user text, and a block without a comment shows no icon and no reserved space.

Round-5 interface rules (Owner ratified 2026-12-10, I-5A FIX-18/19/20/21): **Edge routing** — every block on the canvas is an obstacle, including the connection's own source and target blocks; the only exemption is the short port-attachment band directly at the respective port. A connection leaves the source's output port outward, detours around the source, any intermediate blocks and the target, and approaches the target's input port from outside with the correct arrow direction; the check is against the REAL rendered path geometry (curves included, rounded corners included), never only against control points. Routing defects are fixed in the route itself and are never masked by z-index, opacity or any other visual trick; a connection is never hidden or auto-removed to make a route look clean, and when a layout is physically impossible the behaviour is predictable and bounded (fewest crossings, deterministic tie-break), never an infinite search. **Dialog actions** — a dialog's actions form ONE compact group aligned to the right edge with the shared standard gap; they are never distributed across the full dialog width (no space-between), every button shares one height and the standard size/padding/typography/radius tokens, the primary/secondary/danger hierarchy is preserved, and the dialog width matches its content rather than stretching; when the group cannot fit on one row it stacks vertically at full width, never in a random 2+1 / 1+2 wrap, and adaptivity never removes access to an action. **View state** — the active application section and the menu/panel collapse states are pure local browser preferences: they survive a reload and are restored on the next open, an unknown stored value is ignored in favour of the default, and a restored section loads exactly as a manual click would. **Sidebar footer controls** — the theme and language controls form ONE compact group with a unified control height; they never stretch to fill the row arbitrarily (refined by the Owner FIX-19-R2 re-fix below: both are compact toggle BUTTONS, never dropdowns). **FIX-19-R2 footer toggles** (Owner re-fix 2026-12-10): the theme control is ONE compact button showing the icon of the action its click performs — the sun while the dark theme is applied, the moon while light is applied (SVG icons from the shared ICONS set, never a select, never a theme name, never a disclosure arrow, never a monitor icon); its localized tooltip names the target theme (RU «Светлая тема» / «Тёмная тема», EN «Light theme» / «Dark theme»), the icon updates immediately on click, and a previously stored "System" preference is never an error and never silently reset — the first press flips the ACTUALLY applied theme to the opposite and persists that explicit choice. The language control is ONE compact button showing the CURRENT code (RU / ENG — never «Русский»/«English», never flags); one click toggles RU↔ENG through the existing localization mechanism, and its tooltip names the target language. Both buttons share the .icon-btn contract with a unified height and the shared tooltip system; expanded, they sit side by side at the bottom of the sidebar with the server status and version preserved; collapsed, they STAY reachable — stacked vertically, centred in the rail, the rail width never grows, expanding is never required — and the server status remains as the bare dot. **Info icons and user visual metadata** (Owner 2026-12-10, I-5A FIX-22/23/24): an info icon is rendered ONLY with a meaningful, non-empty hint carried by the shared tooltip manager — never an icon without a working hint, never an empty placeholder, never reserved space, never a fabricated hint just to keep an icon; the technical block-type description and a user comment are never mixed on one trigger. User block comments and user connection colors are NON-SEMANTIC editor metadata living in the Layout metadata channel (ADR 029 D-3/D-4): never a block execution parameter, never inside the block parameters JSON, never sent to the execution engine, and never stored in localStorage as a substitute for instruction storage; a whitespace-only or empty comment stores nothing and shows no icon. A user connection color overrides the VISUAL styling of ONE connection only — the line, its rounded corners and the arrow head always share ONE color, the semantic branch colors, the «Да»/«Нет» labels, the graph semantics and the route geometry stay untouched, and «Reset color» restores the semantic color; deleting a block or a connection deletes its comment / color metadata with it. **User-metadata dirty contract and Escape precedence** (Owner 2026-12-10/11, I-5A round-5 correction): a user comment or user connection color behaves exactly like every other editor change — it sets the unsaved (dirty) state, «Сохранить» / «Сохранить и выйти» persist it, «Остаться» keeps the draft in the editor, and «Выйти без сохранения» reverts the draft to the stored value; the coordinate/viewport save-on-close contract is unchanged and must never be treated as a basis for auto-saving comments or colors *(SUPERSEDED 2026-12-21, doc layer R02-F2: the Cycle H unified contract — «Выйти без сохранения» reverts ALL draft changes (coordinates, comments, colors) to the last server-confirmed state, the camera auto-saves on close, and a camera-only change never dirties the editor; ADR 029 Cycle H addendum. The comment/color dirty contract above is UNCHANGED.)*. Escape closes ONE effect per press: an open information hint (the shared tooltip) is closed first without touching the editor, the selection or the user's context; later presses follow the existing editor contract.

Round-5C interface rules (Owner ratified 2026-12-10, I-5A FIX-25 responsive sidebar collapse): a component's VISUAL state must always match its LOGICAL state — a control that reports collapsed (aria-expanded, arrow direction, tooltip, saved preference) must actually be collapsed on screen at EVERY width where that control exists; responsive CSS may change the layout but must never override, ignore or silently disable the state a manual toggle chose (FIX-25's defect was a collapsed-look block gated at min-width 1025 px while the toggle stayed clickable down to 769 px: the arrow flipped but the 200 px column and its labels stayed). The mobile drawer (<=768 px) remains an INDEPENDENT mechanism: it hides the desktop toggle, never inherits a saved desktop collapse, and returning from the drawer restores the saved desktop state; manual collapse, adaptive layout and the drawer open/close are never mixed. Responsive and adaptive tests must verify REAL screen geometry through getBoundingClientRect / getComputedStyle (panel width, label visibility, workspace offset, horizontal overflow), must probe breakpoint−1 / breakpoint / breakpoint+1, and must include resize-without-reload, F5 and RU/EN × Light/Dark legs; a green suite that never clicks the control in the affected width band proves nothing about it.

Round-4 interface rules (Owner ratified 2026-12-10, I-5A FIX-15/16/17): **Main menu** — exactly ONE brand mark is visible in every state (desktop expanded: the full GoAl logo, the compact gear hidden and out of the flow; desktop collapsed: the compact gear centred in the 52–56 px rail, the full logos hidden; mobile drawer: the full GoAl logo with section names visible and the desktop collapse toggle hidden); the collapse/expand toggle keeps ONE vertical position — centred on the logo row — in both desktop states, reads as part of the panel's right border (never a floating element pressed against the logo), never widens the compact panel, and the desktop collapse preference is independent of the mobile drawer and is never overwritten by a mobile visit. **Modals** — action buttons follow the common standard with the primary action rightmost and the dangerous action visually distinct (outline danger: red text and border, no bright fill); buttons live on ONE row or, when they cannot fit, stack vertically at full width — random 2+1 / 1+2 wraps and horizontal overflow are forbidden; all buttons share one height. **Visual editor** — every graph element (blocks, ports, connections, arrows, labels, hit points, delete controls, drag-time temporary connections) shares ONE coordinate system with ONE transform applied to all layers; connections always start and end on the real port centres; routes respect block bounds and detour around obstacles; derivative geometry always matches the current Layout and viewport — a reopen never reuses stale geometry and never leaves artifacts; layout-only changes never increase the semantic revision. **Interface verification** — tests check real bounding boxes, computed styles, actual visibility and hit-testing; CSS-class presence or DOM-element counts alone never prove a visual property.

Form Field Standard (Owner ratified 2026-12-08):

1. Required fields use a theme-accent circular marker before the field label.
2. Asterisks are not used as visual required-field indicators.
3. Optional and required labels share the same alignment.
4. Contextual field help uses the shared information tooltip component.
5. Validation errors remain inline.
6. Required-field semantics and accessibility must be preserved.
7. Forms use a shared localized legend when required fields are present.
8. New forms must reuse existing components and styles instead of introducing independent implementations.

## Documentation is part of the task

Before declaring an implementation task complete, determine whether documentation is affected and update it or record why not.

- Update docs when observable behavior, API contract, configuration contract, persistence semantics, architecture, security behavior, lifecycle semantics, operational workflow, or a supported user workflow changes.
- Do not create documentation churn for internal changes that alter nothing documented.
- Follow the specific steps in [DEVELOPMENT.md](docs/DEVELOPMENT.md) (new endpoint → API.md; new config field → CONFIGURATION.md).
- The final report must state either `Documentation: Updated: <files>` or `Documentation: Reviewed, no changes required: <reason>`.

## Roadmap is the directional source of truth

Before choosing the next task, review `ROADMAP.md` / `BACKLOG.md`. Classify every new idea:

- **A** current-task defect · **B** blocker · **C** technical debt · **D** future feature · **E** architecture/design task · **F** release/stabilization task · **G** rejected idea.

- Only **A** and **B** that the current task requires may extend the current correction scope.
- **D**/**E**/**F** ideas never enter the current implementation silently; when accepted as a direction, reconcile them into `ROADMAP.md` / `BACKLOG.md` using the existing conventions (no competing roadmap).
- A `ROADMAP.md` entry is not permission to implement. Significant work (new domain entity, persistence, auth/security model, public API, lifecycle semantics, orchestration, or cross-cutting architecture) follows `ROADMAP → Architecture/Design task (ADR) → contract agreement → implementation → tests → acceptance → documentation reconciliation`. See the ADR process in [DEVELOPMENT.md](docs/DEVELOPMENT.md).

## "Продолжай проект." (continue the project)

"Продолжай проект." does not mean "invent the next thing". On receiving it, inspect repository HEAD/status, active stabilization/release work, `ROADMAP.md`/`BACKLOG.md`, and dependencies; select the next eligible task by repository priority and dependency rules; state which task is selected and why; and execute only that task through normal governance. Chat memory is not a sufficient basis to pick the next task. If repository state, ROADMAP, and implementation contradict each other, STOP and reconcile first.

## Task completion reconciles project state

After completing a task, reconcile: task status and completion evidence, dependencies and unblocked follow-ups, milestone/release readiness, any follow-up debt discovered, obsolete roadmap statements, and documentation. Do not mark future work done merely because supporting infrastructure now exists.

## Manual acceptance is project input

Classify every manual/browser acceptance finding so it is not lost in chat:

- Release blocker / current defect → current stabilization or correction task.
- Non-blocking defect / technical debt → `BACKLOG.md` / `ROADMAP.md`.
- Product idea → `ROADMAP.md`, normally behind an architecture/design task.
- Rejected idea → do not add to the roadmap unless the repository stores rejected decisions.

The final report must show the classification of any new findings.

## Release / stabilization boundary

While a version is in stabilization or manual acceptance, release blockers take priority and unrelated next-version roadmap work is not implemented. New product features do not enter a release candidate without explicit authorization. Release readiness requires: implementation complete, required automated tests PASS, required real-browser/manual acceptance PASS, documentation consistent, ROADMAP/BACKLOG reconciled, remaining issues classified, and security/release gates satisfied.

## Governance gates

Commit, publication, and release are separate gates and are never combined.

- **Commit gate** ("Разрешаю коммит."): local commit of the exact staged scope only. STOP.
- **Publication gate** ("Разрешаю публиковать."): push the authorized commit; CI must pass for the exact SHA. STOP.
- **CI failure during Publication Gate:** The Publication Gate authorizes push/verification of the already-authorized commit/SHA only. If CI for the published SHA ends in failure, the Publication Gate immediately terminates as FAILED. The agent MUST STOP and return: exact SHA; CI run ID; failing jobs; brief root cause (if determinable without changing repository state). It is not permitted to modify production code, tests, docs, or workflows within this Publication Gate. No new commit may be created. No additional push may be performed. Test-only fixes are not exempt. Correction requires a full new cycle: correction → verification → "Разрешаю коммит." → local commit → STOP → "Разрешаю публиковать." → push → exact-SHA CI → STOP. A previous "Разрешаю коммит." does not extend to a correction. A previous "Разрешаю публиковать." does not extend to a new SHA. CI retry/re-run of the same exact SHA without repository content change is permitted only if it creates no commit and performs no new code push; if the cause is infrastructural, note this in the report.
- **Tag/release**: a publication gate is not a release authorization. Tagging and publishing a release require separate explicit authorization and follow [BUILD_RELEASE.md](docs/BUILD_RELEASE.md) and the release workflow.
- **MMRR gate (Multi-Model Release Review)**: before every **large release** — a major release, a significant feature release, any release with substantial architectural or functional changes, and any other release the Owner designates — **three independent deep reviews of the same exact SHA of the whole production code** are arbitrated by a fourth model and decided by the Owner. The rule is **not limited to `X.0.0`** (examples: v2.4.0, v2.5.0, v3.0.0); for small patch releases the Owner may substitute a targeted review plus CI. Review mode is **STRICT READ-ONLY**. MMRR is an **additional** gate: it never replaces the Commit Gate, the Publication Gate, the exact-SHA CI or the manual Owner Acceptance, and it does not authorize a commit, a push, a tag or a release by itself. It is **not tied to specific model providers, product names or model versions**, and it persists for **GoAl 3** and after any future project rename. **The full regulation lives in ONE place: [docs/reviews/README.md](docs/reviews/README.md)** — the report templates are in `docs/reviews/templates/` and the per-release artifacts in `docs/reviews/<release>/`. **First mandatory application: v2.4.0** (status `REQUIRED BEFORE RELEASE`).

## Final report contract

Every task final report contains:

- **Task:** ID / title / scope.
- **Implementation:** changes, tests, acceptance.
- **Documentation:** `Updated: <files>` or `Reviewed, no changes required: <reason>`.
- **ROADMAP:** `Updated: <files>` + follow-up tasks, or `Reviewed, no changes required`.
- **Scope discoveries:** current defects, blockers, technical debt, future ideas, architecture/design needs.
- **Repository reconciliation:** task status, milestone/release status, dependencies unlocked.
- **Next eligible ROADMAP task:** ID/title, reason, **NOT STARTED**.

The coordinator may identify the next eligible task but does not start it without "Продолжай проект.".

## Scratch artifacts

One-off acceptance harnesses and other scratch files (for example the untracked `cmd/goal/linux/`) are not committed by default. Maintained browser acceptance tests live in `tests/browser/`; a useful scratch harness needs its own promotion task before landing there, and untracked production-looking code requires a separate forensic before inclusion.
