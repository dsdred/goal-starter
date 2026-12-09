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

## UI consistency standard

New sections inherit the existing GoAl UI components and layout patterns; the references are «Сервисы» (Services), «Рантаймы» (Runtimes) and «Пайплайны» (Pipelines). Shared rules: status badge left; name after the status; supplementary information below; actions right; the create button is «Добавить» / «Add»; unified section headers; unified button sizes, fonts, paddings and radii; one scrollbar style; one modal style; one tooltip system; consistent adaptive (table/compact) behaviour; RU/EN and the existing themes; existing CSS components are reused, never re-implemented per section. Section header contract (Owner ratified 2026-12-09): all same-kind section headings share ONE reusable heading component/class (never a per-section implementation). A section heading is ONE compact row — name → info icon (when present) → counter (when present) — built as a single flex group: unified 6 px visual gap, unified vertical alignment (align-items: center), one unified heading-row height, and one unified compact gap to its content following a single reference (the Resources GPU section). No stray child margins, spacer elements, space-between stretching, negative margins or absolute positioning; absent optional elements leave no empty gap; long titles wrap inside the heading container and never overflow it. Interactive header elements keep their accessible activation area, keyboard focus and shared tooltip behaviour. The header icon button is compact (18 px) and never the 44 px list-row action size. Do not create a separate design for each section. Specialized interfaces — including the future visual editor — may own subject-specific components, but they inherit the common application design. No separate ADR or design system is created for this rule.

Information placement standard (Owner ratified 2026-12-09): the interface displays data, states and the actions the user needs to perform directly on the page. Reference information and terminology explanations live in the information tooltip (ⓘ) of the relevant heading. Errors, warnings and critical states are never hidden in tooltips. The rule applies to every new and changed GoAl interface element.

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
