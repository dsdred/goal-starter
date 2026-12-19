# Release Candidate Manifest — GoAl v2.4.0 (MMRR-05 Cycle E)

**Prepared:** 2026-12-19, Cycle E (Release Preparation), documentation-only.
**Version:** tracked in-repo copy, sanitized per the Owner instruction of 2026-12-19 — no
secrets, no local absolute paths, no sensitive security technical material. The unsanitized
working original and all cycle evidence are preserved UNCHANGED outside the repository
(the evidence-host paths are registered in `docs/agent/HANDOVER.md`).
**Status:** DRAFT for the Owner's release review. This manifest is NOT a release
authorization; commit / push / tag / release require their own explicit Owner gates;
v2.4.0 MUST NOT be tagged before them.

---

## 1. Baseline and change composition

| Field | Value |
|---|---|
| Previous release tag | `v2.3.1` = `a08765c4898abd1ef93707be5dd0aec7e8e4a865` |
| Current RC baseline | `84610fc8e87ae1379635f6cd03ada2e4ad607d35` (Cycle D closure commit; `origin/main` re-derived 2026-12-19) |
| Change composition `v2.3.1..84610fc` | 43 commits, 142 files, +46324 / −999 |
| MMRR frozen (reviewed) SHA | `eeba12c955f81d34ce6eacb70c7234e977edf777` (tree `3e05ad5dc34e203411844de444c4817d654c8cf8`), reviewed by all three independent reports |
| Commits after the frozen SHA | exactly the five corrective-cycle commits: `679c53f` (A), `0219edf` + `162fc6b` (B), `cc96d82` (C), `84610fc` (D) |
| Final release candidate SHA | NOT YET CREATED — `84610fc` + the pending Owner-authorized documentation-only commit (the bilingual release notes, the documentation-currency corrections and the governance layers of Cycles C/D/E). Per the MMRR regulation §7 the reviewed SHA and the release SHA are never conflated; the docs-only delta must be proved not to touch production / test / build bytes |

Feature content of v2.4.0 relative to v2.3.1 (from the tracked commit history and docs):
Instructions entity + execution engine + REST API + UI (ADR 029); visual graph editor
(I-5A/I-5B incl. auto-layout); Saved Commands (ADR 028 Stage 2); resource-monitoring
extensions (RES-02B NVIDIA telemetry, R-3.1 GPU-process association, R-3.1B process-tree
attribution); Models→Services user-facing rename (UI-SERVICES-01); settings relocalization
(I18N-SETTINGS-01); the MMRR hardening cycles A–D; the pre-MMRR corrective fixes
(PROCESS-STOP-CANCEL-01 `eeba12c`, INST-RUN-HISTORY-MODAL-01, INST-EDITOR-DESCRIPTION-LOSS-01
`12d270d`, command missing-target validation `0f243b4`, INST-RACE-01 `f80177b`,
cross-platform stabilization `0617966`/`81a2e10`).

**Explicitly NOT in v2.4.0 (deferred to GoAl 3.0 / later, never claimed by the release
notes):** MCP Code Mode (G3-MCP-01), Scoped API Tokens (G3-TOKENS-01), agent commands
(G3-COMMANDS-03), WebSocket wiring, Mobile App, rebranding / new product name, version
3.0.0, the architectural atomic-save fix of MMRR-011.

## 2. CI results (exact-SHA, GitHub Actions)

| Cycle | Commit | CI run | Attempt | Result | Browser census |
|---|---|---|---|---|---|
| A | `679c53f` | `50148493053` | 1 | 7/7 SUCCESS | 1906 PASS / 0 FAIL / 0 SKIP |
| B (failed run) | `0219edf` | `50337082916` | 1 | FAILED — single stale-pin test `TestEmbeddedAssetsNoRejectedUIMarkers` | — |
| B (corrected) | `162fc6b` | `50373977711` | 1 | 7/7 SUCCESS | 1929 TOTAL = 1927 PASS + **2 SKIP** (STOPPING I3 EN; limited Owner exception scoped to that run only; SKIP never converted to PASS) |
| C | `cc96d82` | `50405399126` | 1 | 7/7 SUCCESS | 1929 PASS / 0 FAIL / 0 SKIP / 0 FATAL; DATA RACE 0 |
| D | `84610fc` | `50499825900` | 1 | 7/7 SUCCESS | **1932 PASS / 0 FAIL / 0 SKIP / 0 FATAL over 23 suites**; H.1–H.3 3/3 PASS; DATA RACE 0 (independently re-verified via the GitHub CLI 2026-12-19: headSha exact, attempt 1, all jobs success, per-job attempt fields null) |

The full local mandatory check set ran per cycle on the pinned toolchain (`.go-version`):
`gofmt -l` genuinely empty; `go vet`; `go test -count=1 ./...` without cache; the race
detector in the supported environment; Windows + Linux builds; `git diff --check`; i18n
dictionary parity 700/700; the embedded-asset contract tests. No check was re-run on
unchanged bytes.

## 3. MMRR decision register — reconciliation of the three reviews

Source of decisions: the MMRR-03 arbitration (frozen SHA `eeba12c`, evidence preserved
outside the repository) + the Owner decision records carried by the Cycle A–D bullets in
`BACKLOG.md` (the Owner's per-cycle authorizations and closure declarations ARE the
MMRR-04 decision records; a single tracked `OWNER-DECISION.md` artifact does not exist —
report publication is an Owner decision per the MMRR regulation §6).

Disposition categories: **FIXED / CLOSED** · **PARTIALLY FIXED** (bounded remedy shipped,
the rest deferred by Owner decision) · **DEFERRED** (registered in `BACKLOG.md`, not
started) · **REJECTED** (arbitration false positive) · **AWAITING RELEASE GATE** (resolution
prepared; closure completes only through the release path).

| ID | Finding (severity) | Decision / disposition | Execution | Category / status |
|---|---|---|---|---|
| MMRR-001 | R01-F001 alleged instruction-engine result race (P1) | REJECTED — false positive; the locks were present at both append sites at the frozen SHA | — | **REJECTED** |
| MMRR-002 | R01-F002 + R02-007 OS-5: no stop-once guard in `Manager.Stop` (P2, merged by root cause) | Documented limitation carried forward (ADR 021 OS-5); NOT fixed in v2.4.0; disclosed in the release notes' Known limitations | — | **DEFERRED** (residual risk disclosed) |
| MMRR-003 | R03-001 editor discard reverts saved user metadata (P1 blocker) | MUST FIX — Cycle A | `679c53f`; Owner acceptance PASS; CI `50148493053` | **FIXED / CLOSED** |
| MMRR-004 | R03-002 Linux Stop confirms leader exit while a child survives (P1 blocker) | MUST FIX — Cycle C Variant 1 (bounded, membership-verified group drain) + the Q1 unconfirmed-cleanup sentinel | `cc96d82`; CI `50405399126` | **FIXED / CLOSED** |
| MMRR-005 | R03-003 the frozen SHA lacks the bilingual release notes required by the release workflow (P1 blocker) | MUST ADD — Cycle E resolves it | `docs/releases/v2.4.0-en.md` + `docs/releases/v2.4.0-ru.md` PREPARED (uncommitted); closure completes only after the docs commit, the MMRR-06 final review, the final exact-SHA CI and the MMRR-07 gate | **AWAITING RELEASE GATE** |
| MMRR-006 | R03-004 Windows Job handle double close (P2) | F-C2 structural single-close invariant — Cycle C | `cc96d82` | **FIXED / CLOSED** |
| MMRR-007 | R03-005 Windows Job handle leak on failed Start (P2) | F-C1 release-on-failed-Start + the Q2 regression test — Cycle C | `cc96d82` | **FIXED / CLOSED** |
| MMRR-008 | R03-006 post-rename directory-sync failure splits disk/memory state (P2) | DEFERRED (rare durability edge); disclosed in the release notes | — | **DEFERRED** |
| MMRR-009 | R02-001 stored XSS: attribute-context HTML escaping gap (P2) | FIX mandatory — Cycle B (context-correct attribute escaping + identifiers-as-data via one delegated listener) | `0219edf` + corrective `162fc6b`; CI `50373977711` | **FIXED / CLOSED** |
| MMRR-010 | R03-007 a late 404 from a superseded run stops the current result's polling (P2) | FIX authorized — Cycle D (the ONE stale-run guard + regression legs H.1–H.3) | `84610fc`; CI `50499825900`; Owner declared CLOSED 2026-12-19 | **FIXED / CLOSED** |
| MMRR-011 | R03-009 Layout draft leak after a rejected semantic save (P2) | BOUNDED remedy in Cycle A (the per-channel partial-save report); the ARCHITECTURAL atomic-save fix stays an OPEN Owner decision | `679c53f` (bounded part) | **PARTIALLY FIXED** (architectural fix DEFERRED) |

Register supplements (outside the MMRR-001…011 numbering): CYCLE-B-FINDING-01 (identifier
injection through the inline-handler context) — CONFIRMED security defect, mandatory before
v2.4.0, FIXED / CLOSED in Cycle B; R02-002, R01-F006, R03-008 and the P4 debt group —
DEFERRED with registrations; SERVICES-TRUNC-HINT-01, PIPELINE-REFRESH-FLICKER-01, OBS-D1 /
OBS-D2 — registered observations, NOT started.

**Reconciliation verdict:** every decision of the three independent reviews is EXECUTED
(fixed + closed with regression evidence and exact-SHA CI), explicitly DEFERRED with a
`BACKLOG.md` registration, or REJECTED by the arbitration. **No unresolved P0/P1 release
blocker remains**: MMRR-003 and MMRR-004 are fixed and closed; MMRR-005 is resolved by the
prepared release notes and closes through the release path below. Residual risk carried
forward and DISCLOSED in the release notes: MMRR-002 (OS-5), MMRR-008, OBS-D1.

## 4. Deferred tasks (registered in BACKLOG, NOT started, NOT in v2.4.0 scope)

- MMRR-002 / OS-5 stop-once guard (documented limitation, ADR 021).
- MMRR-008 post-rename sync state split.
- MMRR-011 architectural atomic Definition+Layout save.
- R03-008 shutdown deadline exhaustion; R02-002 grace-branch timing.
- The P4 technical-debt group (R02-003…R02-006, R03-010, R01-F010…F014).
- OBS-D1 / OBS-D2 (result-modal freshness; fix deferred BEYOND v2.4.0).
- SERVICES-TRUNC-HINT-01, PIPELINE-REFRESH-FLICKER-01 (registered UX observations).
- STOPPING-FIXTURE-INSTABILITY-01 (test debt).
- The GoAl 3.0 program: MCP Code Mode, Scoped API Tokens, agent commands, WebSocket wiring,
  Mobile App, rebranding, 3.0.0.
- G3-INST-01 stays OPEN until v2.4.0 is actually released.

## 5. Checks required before release (MMRR-07 + `docs/BUILD_RELEASE.md`)

1. Owner APPROVAL of the Cycle E deliverables (the release-preparation review).
2. Owner COMMIT authorization for the documentation-only release-preparation commit — the
   release notes, the README / LIMITATIONS currency corrections and the governance layers
   ride together (no separate documentation commit per the Owner).
3. Proof that the docs commit touches ONLY documentation paths — production, test and build
   bytes identical to `84610fc` (the numstat restricted to the authorized paths).
4. **MMRR-06**: the final independent review of the release candidate per the plan in
   `docs/reviews/v2.4.0/DELTA-REVIEW-PLAN.md` (one final candidate SHA; three independent
   reviews by different models with no interim-report exchange; an arbitrating fourth model;
   the Owner's final decision).
5. A NEW exact-SHA full CI (7/7) for the final release candidate SHA.
6. Owner final release authorization — a separate explicit gate (tag / release); the release
   workflow validates both note files before creating the GitHub Release and feeds the
   combined bilingual body at creation.
7. Post-release reconciliation: ROADMAP / BACKLOG statuses, G3-INST-01 closure, the release
   report with the tag, the CI run and the asset checksums.

## 6. Evidence

The frozen review manifest, the three independent review reports, the arbitration and all
per-cycle evidence (RED/GREEN logs, chains, sealed evidence manifests) are preserved
UNCHANGED outside the repository; their location on the verification host is registered in
`docs/agent/HANDOVER.md`. The tracked records are: `BACKLOG.md` (the CYCLE-A…CYCLE-E
bullets), `ROADMAP.md` (the dated status layers), `docs/DEVELOPMENT.md` (the cycle
paragraphs) and `docs/agent/HANDOVER.md` (the live snapshot). CI runs are cited by ID in
§2.
