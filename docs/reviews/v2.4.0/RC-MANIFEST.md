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
| Final release candidate SHA | NOT YET CREATED. The pending Owner-authorized documentation-only commit WAS landed as `f81dfee5ac83a2a8ab330f147f955d55ea49c7dd` (bilingual release notes + this manifest + the governance layers; corrected 2026-12-20, Cycle F4 / ARB-19 — the line was committed as‑is while still describing it as pending). The MMRR-06 delta review then ran on that candidate and returned NO‑GO (accepted by the Owner 2026-12-19); the authorized corrective Cycle F delta is UNCOMMITTED worktree state, so the final release SHA remains the pending Cycle F commit at the Owner's Commit Gate (corrected 2026-12-20, Cycle G / RC-DOC-CURRENCY-01 — the UNCOMMITTED claim was written before the commit and is historical: the Cycle F delta landed as `b1ede0d171b3c86eb6be9627b669e4e92f612448` and was published; the MMRR-06 re-confirmation ran on it, returned NO-GO (accepted by the Owner), and the pending corrective work is the authorized Cycle G delta *(2026-12-21 doc layer R02-F4/R1-F7: Cycle G and Cycle H landed as the combined commit `95e1b8c…`, published and CI-accepted; the «pending corrective work is the authorized Cycle G delta» claim is HISTORICAL. This file never carries its own SHA — unchanged.)*). Per the MMRR regulation §7 the reviewed SHA and the release SHA are never conflated, and this file never carries its own SHA — the true identity lives in the freeze manifest and the gate reports outside the repository |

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
| MMRR-005 | R03-003 the frozen SHA lacks the bilingual release notes required by the release workflow (P1 blocker) | MUST ADD — Cycle E resolves it | `docs/releases/v2.4.0-en.md` + `docs/releases/v2.4.0-ru.md` COMMITTED as `f81dfee` (corrected 2026-12-20, Cycle F4 / ARB-19 — the line was committed as‑is while still marked PREPARED/uncommitted); the MMRR-06 final review RAN on that candidate (three independent reviews + arbitration, 2026-12-19) and returned NO‑GO, accepted by the Owner; the authorized corrective Cycle F delta is in progress (corrected 2026-12-20, Cycle G / RC-DOC-CURRENCY-01 — the Cycle F delta landed as `b1ede0d171b3c86eb6be9627b669e4e92f612448` and was published; the MMRR-06 re-confirmation ran on it, returned NO-GO (accepted by the Owner), and the pending corrective work is the authorized Cycle G delta *(2026-12-21 doc layer R02-F4/R1-F7: Cycle G and Cycle H landed as the combined commit `95e1b8c…`, published and CI-accepted; the «pending corrective work is the authorized Cycle G delta» claim is HISTORICAL. This file never carries its own SHA — unchanged.)*). Closure still completes only after the final corrective commit, the final exact-SHA CI and the MMRR-07 gate | **AWAITING RELEASE GATE** |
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

## 7. Cycle F corrective delta (dated layer, 2026-12-20)

The MMRR-06 delta review ran on the candidate `f81dfee5ac83a2a8ab330f147f955d55ea49c7dd` and returned a NO-GO verdict, accepted by the Owner; the authorized corrective **Cycle F** is registered in `BACKLOG.md` (`CYCLE-F-DECISIONS-01` / `CYCLE-F-PLAN-01`) with the original arbitration reports preserved UNCHANGED outside the repository. Cycle F comprises four stages: **F1** Editor Data Integrity (ARB-01/02/03/04/05/06/09 — Owner-accepted 2026-12-20), **F2** Execution and Stop Confirmation (ARB-07/10/12 — gate CLOSED 2026-12-20), **F3** Lifecycle Audit Parity (ARB-16, variant A — gate CLOSED 2026-12-20) and **F4** Documentation and Release Reconciliation (ARB-18…ARB-30, the ARB-11 comment, the ARB-17 guides, the ARB-30 corrupted-line restoration from primary sources only — `[unrecoverable-ARB-30]` markers where no proven reading exists — and the limited ARB-16 restart regression leg). The final disposition of all 35 ARB-IDs (11 product/test fixes + 13 documentation findings + 11 deferred) is recorded in `BACKLOG.md` (`CYCLE-F-F4-01`); the deferred items remain registered in `CYCLE-F-DEFERRED-01` and are NOT reopened. The whole Cycle F delta is **UNCOMMITTED worktree state** on top of the baseline `f81dfee…`; the **final release SHA** is the pending corrective commit at the Owner's Commit Gate (corrected 2026-12-20, Cycle G / RC-DOC-CURRENCY-01 — the UNCOMMITTED claim was written before the commit and is historical: the whole Cycle F delta landed as `b1ede0d171b3c86eb6be9627b669e4e92f612448` (parent `f81dfee…`) and was published; the MMRR-06 re-confirmation ran on it, returned NO-GO (accepted by the Owner), and the final release SHA is the pending Cycle G corrective commit at the Owner's Commit Gate *(2026-12-21 doc layer R02-F4/R1-F7: Cycle G and Cycle H landed as the combined commit `95e1b8c…`, published and CI-accepted; this pending-commit claim is HISTORICAL.)*). Before tagging, the §5 requirements stand: a NEW exact-SHA full CI for the final SHA and the independent MMRR-06 re-confirmation (MMRR-07); the release tag requires a separate explicit Owner authorization. This file never carries its own SHA — the true identity of the verified bytes lives in the freeze manifest and the gate reports outside the repository.

## 8. Final verification closure and release-preparation state (dated layer, 2026-12-22)

After `95e1b8c…` three corrective commits landed and were published, each with its own exact-SHA full CI (GitHub Actions, attempt 1, 7/7 success): `c70d7c3ae6c4d6fdd24f1691dab124df35134605` (the Release Blocker Fix R1-F1/R1-F3, run `50881878612`), `59e6d634716538547c080625b633c4ee9fb64c48` (Confirmed Layout Protection, run `51008466516`) and `b824a1dc40a3766c9de53ad8b097071750c43898` (the concluding comment-comparison fix; run `51106661954`, browser census 1971 PASS / 0 FAIL / 0 SKIP over 23 suites). The concluding independent verification of `b824a1d…` (scope: the CLP invariants I-1…I-6) returned CONFIRMED for every reviewed invariant with the mandatory integrity pre-check PASS; the Owner accepted ALL SIX invariants and declared **MMRR-06 CLOSED** (2026-12-22) — repeated general reviews, triple reviews, arbitrations and re-confirmations are not required; all previously accepted limitations, deferred tasks, historical FAILs and Owner decisions are preserved; the residual concurrent-write limitation (CLP-RESIDUAL-01) remains an accepted limitation, disclosed in the release notes.

The Owner also declared the **functional freeze** for v2.4.0: production code, tests, API, architecture, dependencies, CI and release workflows are not subject to change for this release; new improvements belong to subsequent versions.

**Final release SHA:** NOT YET CREATED. Per the accepted Option B it will be ONE final documentation-only commit (the bilingual release notes, this manifest, BACKLOG, ROADMAP and the agent handover). The two-SHA rule applies: the reviewed production SHA is `b824a1d…`; the release SHA differs by documentation bytes only; its path list must prove the production / test / build bytes unchanged against the reviewed SHA; its own exact-SHA full CI (one run, no reruns) is required before the tag; no additional model review of the documentation commit is required. The §5 checks stand, re-anchored: #1–#3 complete; #4 MMRR-06 CLOSED; #5 the exact-SHA CI of the release SHA pending; #6 the remaining gates are the documentation commit + its publication + the separate tag/release authorization + the post-release records; the release tag requires its own separate explicit Owner authorization and follows the BUILD_RELEASE release mechanics. This file never carries its own SHA.
