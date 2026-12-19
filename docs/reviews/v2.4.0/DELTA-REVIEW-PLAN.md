# Final Release-Candidate Review Plan — GoAl v2.4.0 (MMRR-06)

**Prepared:** 2026-12-19 (Cycle E), updated per the Owner instruction of 2026-12-19.
**Version:** v2 — tracked in-repo copy, sanitized (no secrets, no local absolute paths, no
sensitive security technical material). It SUPERSEDES the 2026-12-19 working draft kept
outside the repository, which is preserved UNCHANGED as evidence.
**Status:** PLAN ONLY — the review requires separate Owner authorization; this plan does
not start it and does not authorize any commit / push / tag / release.

## 1. Purpose and form (Owner requirements, 2026-12-19)

The production and test bytes changed after the MMRR frozen review SHA
`eeba12c955f81d34ce6eacb70c7234e977edf777` (the five corrective-cycle commits). Before
the MMRR-07 release gate, the final release candidate receives a complete independent
review in the MMRR form — NOT a single-reviewer delta pass:

1. **One final candidate SHA.** All reviews run against the SAME exact final release
   candidate SHA — the documentation-only commit on top of `84610fc` that carries the
   bilingual release notes and the governance layers. A review never starts before that
   SHA exists and is recorded; the SHA is fixed in the review brief (MMRR-01 discipline).
2. **Three independent reviews by different models.** Three capable models, preferably
   from different families, each reviewing the whole production code at that SHA with
   identical core prompts, contracts and severity criteria; specialisation directions
   (security / concurrency / UI-contract consistency) are allowed but never narrow the
   scope.
3. **No exchange of interim reports.** While any review is incomplete, its working report
   is stored OUTSIDE the shared review checkout; no model sees another model's result
   before all three are complete (MMRR regulation §3 MMRR-02 / §6).
4. **Scope of changes relative to `eeba12c`.** The measured delta
   `eeba12c..84610fc` = 36 files, +3809 / −243, composed of 13 production/fixture files
   (+911/−90: `internal/process`, `internal/platform`, `internal/webui/static` incl. the
   i18n dictionaries, `testdata/fake-runtime`), 16 test files (+2677/−138: the five new Go
   regression files, the byte-pin contract test, the server/embedded-asset test and the
   ten adapted browser suites) and 7 documentation paths. (Corrected 2026-12-20, Cycle F4
   / ARB-29: the original line counted 19 production + 10 test — six Go test files were
   classified as production and the enumeration «5+1+10» did not match its own total; the
   per-class numstat above is the git recount of `eeba12c..84610fc` by path class. The
   36-file total and +3809/−243 were always correct and are unchanged.) Each reviewer additionally re-verifies that the delta contains
   EXACTLY the authorized corrective work — every production hunk maps to a Cycle A–D
   decision (the mapping table lives in `RC-MANIFEST.md` §3 and the `BACKLOG.md` cycle
   records); any unmapped hunk is a finding.
5. **The final docs commit is IN scope.** The documentation-only commit (release notes +
   README / LIMITATIONS currency corrections + governance layers) is part of the reviewed
   tree; the reviewers verify it is docs-only (numstat restricted to the authorized
   documentation paths; ZERO production / test / build bytes changed relative to `84610fc`)
   and that the release notes' factual accuracy holds against tracked evidence
   (`docs/BUILD_RELEASE.md` bilingual contract: version, commits, CI runs, acceptance
   statements; RU↔EN semantic parity; no GoAl 3.0 feature claimed; known limitations
   match the `BACKLOG.md` registrations; the artifact list matches the release workflow's
   five-asset allowlist).
6. **A fourth model arbitrates.** The arbitrating model receives the three completed
   reports and access to the same exact SHA; it re-verifies the significant findings
   against the SOURCE (never against another report's prose), checks the cited `file:line`
   coordinates at the final SHA, accounts for the current ADRs (ratified text outranks a
   reviewer's preference), merges duplicates by root cause, resolves contradictions by
   naming the deciding evidence, separates facts from hypotheses, and assesses severity and
   release impact. Arbitration is not a vote.
7. **The Owner decides.** Only the Owner confirms release blockers, authorizes fixes,
   defers findings, rejects findings and accepts residual risk; a reviewer's or the
   arbitrator's recommendation is input, never a decision. The Owner's final decision is
   recorded per finding (accepted / deferred / rejected / risk accepted) with the reason.

The changes do NOT touch fundamental architecture beyond the authorized findings
(process lifecycle, webui client), so a full repetition of the original three reviews of
`eeba12c` is NOT required by this plan — the reviews at the final SHA cover the whole
production code with the delta as their priority focus; the Owner decides whether anything
more is needed (MMRR regulation §3 MMRR-06).

## 2. Review mode

STRICT READ-ONLY per the MMRR regulation §5: no source / test / documentation / index
change; no commit / push / tag / release; no `git reset` / `stash` / `clean`; no Owner
data; no acceptance stands; no global process cleanup. Potential reproduction tests require
separate authorization and an isolated environment; any process cleanup uses confirmed
fixture identity only (PID + executable path + creation time + membership in the
reviewer's own fixture) — never an image name or a global kill.

## 3. Independence

- Reviewers and the arbitrator are sessions/models that did NOT implement Cycles A–D and
  did not author the Cycle E reconciliation; each reviewer works without the implementation
  context.
- The cycle records in `BACKLOG.md` and this plan are inputs as CLAIMS to be re-verified
  against the bytes, never accepted as evidence by themselves.
- Inputs handed to each reviewer: the exact final SHA, the core review prompt, the product
  contracts (the ratified ADRs), the severity criteria, the measured delta scope and the
  frozen review manifest. Reports follow the `docs/reviews/templates/` shape.

## 4. Review checklist (delta focus; the whole production code remains in scope)

1. **Delta-to-decision mapping** — every changed production path maps to an authorized
   Cycle A–D decision (MMRR-003/011 bounded remedy — editor save/discard correctness;
   MMRR-009 + CYCLE-B-FINDING-01 — context-correct attribute escaping and
   identifiers-as-data; MMRR-004/006/007 — the process-group drain, the single-close
   invariant and the failed-Start release; MMRR-010 — the stale-response guard). Any hunk
   WITHOUT a decision mapping is a finding.
2. **Regression coverage** — each fixed finding has a regression test present at the final
   SHA that was NOT weakened (the editor legs, the SECTION 16B legs, the byte-pin contract
   test, the five new Go test files and the fake-runtime fixture modes, SECTION H
   H.1–H.3); test diffs compared against the recorded RED/GREEN signatures.
3. **No deferred work leaked in** — OBS-D1/OBS-D2 NOT fixed; the OS-5 guard NOT added;
   MMRR-008 NOT fixed; the atomic save NOT implemented; SERVICES-TRUNC-HINT-01 /
   PIPELINE-REFRESH-FLICKER-01 NOT fixed; no MCP / tokens / WebSocket / rebranding code.
4. **Contract check against ratified text** — ADR 002 (lifecycle), 016 (durable
   ownership), 021 (transitional states — OS-5 stays documented-unresolved), 029
   (instructions; layout metadata non-semantic), the embedded-asset byte-pin contract, the
   i18n parity contract, the REST contract unchanged.
5. **Scope / naming** — no GoAl rename; no new domain entity; no storage schema change in
   the delta; no scope expansion beyond the five cycles.
6. **Release notes factual accuracy** (the BUILD_RELEASE bilingual contract) — see §1.5.
7. **Documentation consistency** — the README / LIMITATIONS currency corrections correct
   (storage schema v10, the additive migration chain, the platform-limited group-cleanup
   confirmation); the USER_GUIDE statements about the editor still match the shipped bytes.

## 5. Deliverables and placement

- Three review reports + one arbitration, each containing the exact final candidate SHA,
  following `docs/reviews/templates/INDEPENDENT-REVIEW.md` and `ARBITRATION.md`; the
  Owner decision recorded per `docs/reviews/templates/OWNER-DECISION.md`.
- Working reports are stored OUTSIDE the shared review checkout until all three are
  complete; placement of the completed reports in this directory
  (`docs/reviews/v2.4.0/`) is an Owner decision (report publication is never automatic),
  and every report is checked for secrets, personal data, credentials and unresolved
  security findings before any in-repo landing.

## 6. After the review (MMRR-07 path)

1. Owner decision on the review result (blockers / fixes / deferrals / rejections /
   residual risk accepted).
2. If production or test bytes changed during any follow-up: a NEW exact SHA starts a NEW
   verification cycle (MMRR-06 repetition rule); otherwise the reviewed SHA becomes the
   release SHA.
3. A new exact-SHA full CI (7/7) for the final release SHA.
4. Owner final release authorization; tag `v2.4.0`; the release workflow validates both
   note files and creates the GitHub Release with the combined bilingual body.
