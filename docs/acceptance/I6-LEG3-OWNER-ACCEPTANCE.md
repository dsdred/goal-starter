# I-6 (Instructions full product acceptance) — Leg 3 full integration pass + Owner Acceptance record

**Result: OWNER ACCEPTED — 12/12 functional PASS (Owner, 2026-12-15), plus ONE UX remark.**
**Publication status at the time of this record: PUBLICATION PENDING — not committed, not pushed, not tagged, not released.**

This is an evidence record in the sense of `docs/DEVELOPMENT.md`: it is bound to the
repository bytes it observed, and it keeps the Owner's observations separate from the
agent-side verification. **The agent never declares an Owner Acceptance PASS.** The 12/12
result below is the Owner's own statement of 2026-12-15, recorded here because the Owner
authorized an I-6 acceptance record at the I-6 Final Reconciliation / Commit Gate.

## 1. Bytes observed

| Item | Value |
|---|---|
| Repository baseline | `0f10efed0ea53e2e5e3912f1e65b850fcf14a558` (`main`, divergence `0 0`) |
| Working-tree delta observed | the I-6 Leg 1/2 freeze delta — 5 tracked files, +427/−3 — plus the untracked `internal/instructions/rollback_test.go` (282 lines) |
| Owner Acceptance stand | `http://127.0.0.1:19613`, server PID **25004** (socket-owner verified), executable `E:\tmp\i6-accept\goal-i6-accept.exe` |
| Acceptance binary | sha256 `9cd2d07e8ff56f41115bf794c22495d28ba88ebfb2999f58e0324eb33f472d26`, 16949760 B, built 2026-12-15 12:46:25 +0500 under `GOTOOLCHAIN=go1.26.12` with `GOFLAGS=-buildvcs=false`; proven **hash-exact** against a fresh rebuild of the same bytes (the rebuild without that flag, `2ea041b6…`, differs by the VCS stamp only) |
| Seeded state | 5 instructions; run history 10 records, exported to `acceptance-evidence/runs-full-export.json` (sha256 `640628620294dd3bb34a8da75eaf759ce505323ac4c1f49df4c5b22ac0386e7b`) and `runs-recent-raw.json` (sha256 `82a0ff7ab36a32e48e60c8029a12aa0d10cce1ef505d6121cf2983253edd6f1a`) — both re-hashed at the Commit Gate and matching |
| Freeze manifest | `E:/tmp/i6-leg3/FREEZE-MANIFEST.md` + `freeze-sha256.txt`, outside the repository, **not rewritten** |

The six frozen paths, re-hashed at the Commit Gate (2026-12-15) and **unchanged**:
`46edb460cfda60f068679fc6421b57c452e43c31ae3d9d041f3d4290471cdc3f` (`docs/API.md`),
`4eb80af8e976b8d88e0b29bdd065370a849336fae6e1156654b00e2d0132b6c5`
(`docs/CONFIGURATION.md`), `7c895cf4e48364d9486b6f1e149183cbaddfcec5e81a37fbd781cfb2d6c6b37a`
(`docs/adr/029-instructions-visual-editor.md`),
`70c8b4fb5e7dcda5cae1cd3a201cfd5aa3db883815edb534b096a763f5b24c4d`
(`internal/instructions/engine_test.go`),
`8d5ff54d61f8f7dc6c3be8b092937a8d781239d74c27a49878a3c3ed74459401`
(`internal/instructions/rollback_test.go`),
`b8429fe527197da90e18fd71a22f7b28429d7383bf4656c028956c87335bb0e4`
(`internal/webui/handlers/instructions_test.go`).

## 2. The Owner's checklist — 12/12 functional PASS

The checklist is the Owner's own (I-6 Owner Acceptance tasking, 2026-12-15). The result
column renders the Owner's aggregate **12/12 functional PASS**; the two adjudicated
fixtures are shown with their adjudication rather than folded into a plain PASS.

| # | Item (Owner's wording) | Result |
|---|---|---|
| A1 | Список инструкций | PASS |
| A2 | Создание, редактирование, сохранение | PASS |
| A3 | Успешное исполнение `i6-a-success` | PASS |
| A4 | Structured result и skipped branch | PASS |
| A5 | Ошибка `i6-c-error` | PASS |
| A6 | Slow run, polling, Running badge | PASS |
| A7 | Отображение завершенных шагов во время исполнения | PASS |
| A8 | Cancel | PASS |
| A9 | No implicit rollback после cancel | **original A9 = INVALID FIXTURE** (verdict **B + C**); **corrected A9′ = PASS** |
| A10 | No implicit rollback после timeout | **original A10 = INVALID FIXTURE / NOT EXECUTED**; **corrected A10′ = PASS** |
| A11 | COMMAND accepted != completed | PASS |
| A12 | RU/EN и Light/Dark | PASS |

**A9/A10 adjudication (why the originals are invalid, not failed).** In the original
scenario the instruction's *own* saved stop step fired **1.1 ms after** the start step —
before the Owner's cancel — and a dispatch that has already completed cannot be recalled.
A property-proof scenario must never contain a block that destroys the effect it proves,
so the original legs could not have shown a rollback even if one had occurred. The verdict
was recorded as **B + C** (invalid fixture), and **the original A9/A10 were never declared
PASS**. The corrected legs **A9′/A10′** use a sacrificial slow Drain-Model block so the
cancel lands while the model is genuinely started; both **PASSED**, and the stand's run
history preserves the invalid-original records alongside the corrected ones.

**G7 / G8.** Confirmed by live acceptance in the same Owner session (Owner statement).
Their item texts live in the Owner's I-6 tasking, which is chat-origin; they are not
reproduced here rather than paraphrased from memory.

## 3. The one UX remark — classified, registered, fixed

**INST-RUN-HISTORY-MODAL-01** (Owner `[O]`: clicking a history row in «Запуски инструкций»
does not show the Run result panel; closing the history window manually reveals a result
panel that is present and working). Classification: **non-blocking UX defect** — not a
release blocker, given the 12/12 result. Cause proven agent-side `[A]`: the history-row
handler called `openInstructionResult(run_id)` without closing `instruction-runs-modal`,
and with equal `z-index` the later-in-DOM runs modal painted over the result modal.

Fix (the Owner's variant 2, one non-bypassable boundary): `internal/webui/static/app.js`
**+1/−0**, sha256 `6b81a22c13e3a66027df40a314f21f3186b725a4dd9c4adab83487f41ea957e1` —
`closeModal('instruction-runs-modal');` as the first statement of `openInstructionResult`.
Five browser legs added to `tests/browser/instructions.cjs` (**+116/−0**, sha256
`36757c2157ed9b9409282a5af8be6be66698f163c233f2d6628d84249885fa95`): F.13 (four RU/EN ×
Light/Dark real-visibility legs) and F.14 (the history journey).

| Leg | Bytes | Result |
|---|---|---|
| RED | pre-fix `app.js` (`b99960d0…`) + the new legs | `TOTAL 73 \| PASS 68 \| FAIL 5 \| SKIP 0` — all 68 pre-existing legs PASS, the 5 new legs FAIL with the occlusion signature (`hits:0/probes:3`, `topId:"instruction-runs-modal"`, non-zero `rectW:676, rectH:356`) |
| GREEN | the fixed `app.js` + **identical** test bytes | `TOTAL 73 \| PASS 73 \| FAIL 0 \| SKIP 0` on Windows **and** in WSL (`WSL-MODAL-SUITE exit=0`) |

**Owner Acceptance of the fix: PASS.** The suite grew **68 → 73** and
`docs/DEVELOPMENT.md` was reconciled at the Commit Gate.

## 4. PROCESS-STOP-CANCEL-01 — surfaced during the acceptance support

A candidate lifecycle issue observed while supporting the acceptance (run
`run_1797324634433447100_6`, stand :19613) was investigated read-only and classified by
the Owner as a **CONFIRMED PRODUCT DEFECT** — class **A** (the process stays alive but
remains controllable), priority **P2**, target **v2.4.0**, **fix required before the
Release Gate**. The Owner decided that **no additional manual acceptance** is required for
the fix.

`Manager.Stop` returned `ctx.Err()` from its `case <-ctx.Done()` arm **without
force-killing**, preempting the 5 s timer arm, so a process that ignored the graceful
signal kept executing while the instance stayed in `stopping`. The «independent of ctx»
force-kill guarantee existed only as an **inaccurate code comment**, not as ratified text:
ADR 016 §8.1 covers the START path, and ADR 021 (**Accepted**) never promises an earlier
return. The fix is **one production file** — `internal/process/manager.go` **+36/−3**,
sha256 `85667204509328ae2fce270869b43a60c60dffe86c90373b4b029fb02e9f143a`: the
cancelled-context arm now sends the same bounded `ForceKill`, confirms the exit through
`done` under `forceKillConfirmTimeout` (5 s) independent of the cancelled context, and
still returns `ctx.Err()` — never a fabricated success, and a sent signal is never treated
as an exit confirmation.

Tests: `internal/process/stop_cancel_test.go` (P3–P7, 816 lines, sha256
`3be7097e1a8c117d7de67c12adabb957ed5809a5c5cbe1fcd911d3c8e11cc3e4`) and
`internal/instructions/cancel_no_rollback_test.go` (P8, 149 lines, sha256
`9e33d8433f83585f1b1588c7677e3d480e7e6a7a440f9890adf95e974caeb42b`). P1/P2 are covered by
existing tests; **P4 and P8 are guards** that pass before and after the fix, so no
artificial RED was created for them. P8 also closes the **cancel != rollback** question:
cancelling a run records the start step as succeeded, dispatches exactly one
`model.start` and **zero** `model.stop`.

RED on the original bytes reproduced the defect signature in four legs; GREEN on the fixed
bytes with identical test bytes is **6/6 PASS**, and the measured effect is that the P4
`cancel-first` leg fell from **8.08 s to 0.08 s** (before: the leg waited for the fixture's
own 8 s clock; after: the process is killed immediately).

## 5. Automated evidence carried by the release candidate

| Surface | Result | Source |
|---|---|---|
| Browser chain, Windows | **1880 raw PASS / 23 suites / 0 FAIL / 0 SKIP** | `E:/tmp/i6-leg3/win-browser.log`, re-counted at the Commit Gate two ways: 1880 raw `PASS \|` lines, and the sum of the 23 suite summary rows with CORE contributing only its last row |
| Browser chain, WSL (Leg 3) | **1878 raw PASS / 0 FAIL / 2 SKIP**, 23/23 legs PASS | `E:/tmp/i6-leg3/wsl-full.log`; the two SKIP legs are both `STOPPING I3 pipeline-route stop (EN)` — **NOT OBSERVED, never folded into PASS** |
| Go tests + race + govulncheck, WSL | all PASS; `go test -race` 0 DATA RACE (handlers 720.194 s) | same log |
| Linux build leg, WSL | **FAIL (exit 1) — kept as FAIL** | `== LEG FAIL: linux build (exit 1) ==`; previously adjudicated class-C environment (a root-owned `/tmp` artifact); the Owner chose the no-sudo, no-script-change, no-full-pass-repeat variant |
| Affected Go packages, Windows | `internal/process` ok 79.806 s, `internal/instructions` ok 3.729 s, 0 FAIL | `E:/tmp/p01-fix/full-process.log`, `full-instructions.log` |
| Affected Go packages, WSL | `internal/process` ok 72.150 s, `internal/instructions` ok 2.191 s | `E:/tmp/p01-fix/wsl-verify.log` |
| Race on the affected packages, WSL | **exit 0, 0 DATA RACE** (process 79.072 s, instructions 3.289 s) | same log, `WSL-P01-VERIFY rc=0` |
| Race on the affected packages, Windows | **NOT RUN** — `cgo: C compiler "gcc" not found`, a build failure, never a verdict | `E:/tmp/p01-fix/race-affected.log` |

## 6. Disclosed limitations (not hidden)

1. **Exact-SHA CI has not run for the release candidate.** It is mandatory after
   publication and remains authoritative; a local green run never substitutes for it.
2. **The Windows race leg is NOT RUN** (no `gcc` in the Windows `PATH`).
3. **The I-6 Linux build leg FAILED** and is kept as a FAIL, not re-labelled.
4. **Two SKIP legs in WSL Leg 3** (`STOPPING I3 pipeline-route stop (EN)`) are NOT
   OBSERVED and are never counted as PASS.
5. **The beginning of the historical WSL log is corrupted** (~702 B overwritten; the file
   starts mid-line at a `go build` notice). The verdicts are anchored on the summary lines
   and the raw counts, which were re-derived from the log body at the Commit Gate.
6. **The first RED iteration of PROCESS-STOP-CANCEL-01 was invalid** — a test-side defect:
   the fixture was signalled ~20 ms after spawn, inside the Windows loader
   (`exit status 0xc0000142`, STATUS_DLL_INIT_FAILED). It was discarded, not reported;
   readiness is now a state barrier, and the first iteration is preserved outside the
   repository.
7. **The Windows process-object probe limitation:** while the test process holds the child
   handle, `OpenProcess` keeps succeeding on a terminated process object, so a death
   assertion cannot rest on the prober alone. Termination is proven twice independently
   (heartbeat cessation + the single `cmd.Wait()` owner).
8. **No point measurement of cancel-to-exit exists** — only bounds and the P4 interval
   (8.08 s → 0.08 s).
9. **During the diagnostic review an image-name sweep (`taskkill /F /IM
   fake-runtime.exe`) killed two live Owner fixture processes on :19613** (pids 40576 and
   50900), whose instance records moved to `failed` (`-1` / `-12`). The Owner ruled this a
   **diagnostic-agent error, NOT a product defect**; the previously obtained acceptance
   evidence keeps its force, and the Owner's history was neither restored nor edited.
   Every later cleanup is identity-scoped (PID + executable path + creation time +
   membership in the own fixture).
10. **The full local integration pass, the full local race pass and the Owner Acceptance
    were not repeated** at the Commit Gate, per the Owner's instruction.

## 7. Evidence locations (all outside the repository)

- `E:/tmp/i6-leg3/FREEZE-MANIFEST.md`, `freeze-sha256.txt`, `CORRECTIVE-DELTA-MANIFEST.md`
- `E:/tmp/i6-leg3/INST-RUN-HISTORY-MODAL-01.md`, `PROCESS-STOP-CANCEL-01.md`
- `E:/tmp/i6-leg3/acceptance-evidence/runs-full-export.json`, `runs-recent-raw.json`
- `E:/tmp/i6-leg3/win-browser.log`, `wsl-full.log`, `red-instructions.log`,
  `green-instructions.log`, `wsl-modal-fix.log`, `i18n-parity.log`
- `E:/tmp/p01-fix/CORRECTIVE-DELTA-MANIFEST.md`, `FIX-REVIEW-REPORT.md`,
  `red-process-2.log` (authoritative RED), `green-process.log`, `red-green-p8.log`,
  `full-process.log`, `full-instructions.log`, `race-affected.log`, `wsl-verify.sh`,
  `wsl-verify.log`, `pre-fix/manager.go`, `pre-fix/stop_cancel_test.v1.go`
- `E:/tmp/p01-diag/PROCESS-STOP-CANCEL-01-FINDINGS.md` (the diagnostic review)

Stands `:19610`–`:19614` are preserved on their original PIDs and the Owner data is
unchanged; the diagnostic stand `:19615` was torn down at the end of the review.
