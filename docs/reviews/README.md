# MMRR — Multi-Model Release Review

**Status: AUTHORIZED** (Owner decision, 2026-12-15). **First mandatory application: GoAl v2.4.0.**
**Type:** documentation / release governance. This file is the **single source of truth** for
the MMRR process; [AGENTS.md](../../AGENTS.md) carries the mandatory rule and a link here, and
[DEVELOPMENT.md](../DEVELOPMENT.md) carries the integration into the existing development and
release workflow. **The full regulation is not duplicated elsewhere.**

MMRR is a **release governance gate**. It is not a code-style rule, not a test policy, and not
a substitute for the repository's existing gates (Commit Gate, Publication Gate, exact-SHA CI,
manual Owner Acceptance). It adds one requirement: **before a large release, three independent
deep code reviews of the same exact tree are arbitrated by a fourth model and decided by the
Owner.**

## 1. When MMRR is mandatory

MMRR is mandatory before **every large release**:

- a **major** release;
- a **significant feature** release;
- any release with **substantial architectural or functional changes**;
- **any other release the Owner designates**.

The rule is **not limited to `X.0.0`**. Examples of releases that require it: **v2.4.0,
v2.5.0, v3.0.0** — a minor release with significant content is in scope, and so is a patch
release the Owner designates.

For **small patch releases**, the Owner may substitute a **targeted review plus CI** for the
full MMRR. That substitution is an Owner decision recorded per release, not a default.

MMRR is **not tied to specific model providers, product names or model versions**. It names
roles ("three reviewing models", "an arbitrating model"), never vendors. The policy therefore
survives a change of tooling, and it is written to persist for **GoAl 3** and after any
future project rename.

## 2. Roles and artifacts

| Role | Count | Duty |
|---|---|---|
| Reviewer models | **3** | An independent deep review of the **whole production code** at one exact SHA, each producing one report |
| Arbitrating model | **1** | Re-verifies the significant findings across the three reports and produces one arbitration |
| Owner | 1 | The **only** authority that confirms release blockers, authorizes fixes, defers findings, rejects findings and accepts residual risk |

Artifacts (see §6 for storage): one **freeze manifest**, three **independent review reports**,
one **arbitration**, one **Owner decision**. Templates live in
[templates/](templates/) — a report is not "complete" until every mandatory field of its
template is either filled or explicitly marked `NOT APPLICABLE` / `NOT OBSERVED`.

## 3. The workflow

### MMRR-01 — Freeze the release candidate

Fix, in the freeze manifest, before any review starts:

- the **exact commit SHA** under review;
- the **reviewed tree** (what the SHA contains, and what it deliberately excludes);
- the **scope** (components and contracts in review);
- the **toolchain** (Go version pinned by `.go-version`, Node, platform, build flags);
- the **current ADRs** (which are Accepted, which are FROZEN, which are superseded) so that
  reviewers adjudicate against ratified text and not against memory;
- the **release requirements** the candidate must satisfy.

If the candidate is not committed, there is **no exact SHA** and MMRR-01 cannot be completed —
a manifest with a placeholder SHA is not a freeze.

### MMRR-02 — Independent reviews

- **Three** capable models, **preferably from different families**.
- All three receive **identical**: the same exact SHA, the same core review prompt, the same
  product contracts, the same severity criteria (§4).
- Additional **specialisation directions** are allowed (for example security, concurrency,
  UI/contract consistency), but specialisation **never excludes another area from the review
  scope**: every reviewer reviews the whole production code, not only its assigned angle and
  not only the last diff.
- The reviews are conducted **independently**, **preferably in parallel**.
- **Reviewers do not see each other's reports.** Until all three are complete, their working
  reports are stored **outside the shared review checkout** (§6).

### MMRR-03 — Arbitration

The fourth model receives the three reports **and** access to the same exact SHA. It **must**:

- **re-verify** the significant findings against the source, not against another report's prose;
- **check the code** at the cited `file:line`;
- account for the **current ADRs** (ratified text outranks a reviewer's preference);
- **merge duplicates by root cause**, not by wording;
- **resolve contradictions**, naming the evidence that decided each one;
- **separate facts from hypotheses**;
- assess **severity** and **release impact**.

**Arbitration is not a vote.** One proven defect has the force of a confirmed finding **even
if only one model found it**; conversely, three reports repeating an unverified hypothesis do
not make it a finding.

### MMRR-04 — Owner decision

**Only the Owner** approves:

- confirmed **release blockers**;
- **fixes before the release**;
- **deferral to `BACKLOG.md`**;
- **rejection** of findings;
- **acceptance of residual risk**.

A reviewer's or the arbitrator's recommendation is input, never a decision. The Owner decision
record names, per finding: accepted / deferred / rejected / risk accepted, and the reason.

### MMRR-05 — Corrective cycle

- Only **authorized** findings are fixed.
- **Minimal bounded fixes** — no incidental refactoring.
- **RED/GREEN evidence** where the fix changes observable behaviour; **regression tests** for
  every confirmed defect that is fixed.
- **No architectural rework** without a separate Owner decision.

### MMRR-06 — Final verification

If **production or test bytes changed** during the corrective cycle:

- a **new exact SHA**;
- a **targeted re-review** of the changed components;
- a check of the **affected contracts**;
- a **new exact-SHA full CI** run.

If the change touches **fundamental architecture or several critical subsystems**, the Owner
decides whether a **full MMRR must be repeated**.

### MMRR-07 — Release gate

A release is permitted **only after** all of:

1. the three independent reviews are **complete**;
2. the **arbitration** is complete;
3. the **Owner decision** is recorded;
4. every **confirmed blocker is resolved** (or its residual risk is explicitly accepted by the Owner);
5. the **mandatory CI** passes for the exact SHA being released;
6. the **other release gates** are satisfied — Commit Gate, Publication Gate, exact-SHA CI,
   manual Owner Acceptance where required, documentation reconciliation, and the release
   mechanics in [BUILD_RELEASE.md](../BUILD_RELEASE.md).

**MMRR never replaces a gate; it is an additional gate.** It does not authorize a commit, a
push, a tag or a release by itself.

## 4. Severity and classification

### Severity (identical for all three reviewers and for the arbitrator)

| Level | Meaning |
|---|---|
| **P0** | Release blocker: data loss or corruption, a security breach, a crash of the shipped binary, or a violated ratified contract with no workaround |
| **P1** | Major functional defect or a security-relevant weakness, with a workaround; fix required before release unless the Owner accepts the residual risk |
| **P2** | Confirmed product defect that does not block the release: degraded behaviour, an incorrect state or display, a missing guarantee |
| **P3** | Minor defect, polish or a documentation discrepancy with no functional impact |
| **P4** | Technical debt, a test-coverage gap or an improvement proposal with no current defect |

**Severity is not the release decision.** Whether a finding is a **release blocker** is the
Owner's call (MMRR-04); a reviewer marks `release blocker: YES/NO` as a recommendation with its
reason, and the Owner decides.

### Classification (every finding carries exactly one)

- **confirmed defect** — reproduced or proven from the source with evidence;
- **static-analysis finding** — derived from reading the code, not executed;
- **unverified hypothesis** — a plausible mechanism that was **not** proven;
- **test coverage gap** — a property no test proves;
- **documentation discrepancy** — the docs and the bytes disagree;
- **technical debt** — working code whose shape will cost later;
- **deferred functionality** — a known, Owner-deferred feature;
- **architecture proposal** — a design change, not a defect.

### Evidence discipline

- **Never invent test results.** A report states only what was executed, on which bytes, with
  which exit code — or says `NOT RUN` / `NOT OBSERVED`.
- **The absence of a test is not proof of a product defect.** It is a test coverage gap.
- **Deferred functionality is not a defect.** It is recorded as deferred.
- A finding that rests on a claim nobody measured is an **unverified hypothesis**, and the
  arbitration must label it as such.

## 5. Review mode: STRICT READ-ONLY

During an MMRR review the reviewer **must not**:

- change source code, tests or documentation;
- fix findings;
- change the git index;
- commit, push, tag or release;
- use `git reset`, `git stash` or `git clean`;
- change Owner data;
- touch acceptance stands;
- launch the Owner's real models;
- perform any global process cleanup.

**Potential reproduction tests require separate authorization and an isolated environment.**
Any process cleanup uses **confirmed fixture identity only** (PID + executable path + creation
time + membership in the reviewer's own fixture) — **never an image name, `killall` or a
global `pkill`**.

## 6. Report storage and publication

```
docs/reviews/
  README.md                              <- this regulation
  templates/
    MANIFEST.md                          <- MMRR-01 freeze manifest template
    INDEPENDENT-REVIEW.md                <- MMRR-02 report template
    ARBITRATION.md                       <- MMRR-03 report template
    OWNER-DECISION.md                    <- MMRR-04/05/06/07 record template
  v2.4.0/                                <- created when MMRR-01 for that release runs
    MANIFEST.md
    REVIEW-01.md
    REVIEW-02.md
    REVIEW-03.md
    ARBITRATION.md
    OWNER-DECISION.md
```

One directory per release, named by the release version. **Every report contains the exact
reviewed SHA.**

Rules:

- **Never create a fictitious review report.** A report exists only when a review actually ran.
- **Never declare MMRR passed** while any step is incomplete; the status is recorded, not asserted.
- **Before all three reviews are complete, their working reports are stored OUTSIDE the shared
  review checkout**, so that no model can read another model's result. Only after the third
  review completes may the reports be handed to the arbitrator.
- **Before any report is added to the public repository**, check that it contains no:
  secrets; personal data; local credentials; sensitive information; or unresolved security
  findings whose disclosure would create a risk.
- **Publishing the reports is an Owner decision.** Landing a report in the repository is not
  automatic even after the release ships.

## 7. SHA consistency

Two SHAs must never be conflated:

- the **reviewed candidate SHA** — the tree the models actually reviewed;
- the **final release SHA** — the tree that is tagged and published.

Adding review reports (or any documentation) after the reviews can create a **new commit**. In
that case it must be **proved that the reviewed production, test and build bytes did not
change**; if any of them did, the change starts a **new verification cycle** (MMRR-06).

**Never claim that models reviewed a SHA that appeared after their review completed.** If the
reviewed tree and the released tree differ, the report says so and states which bytes differ.

## 8. Status vocabulary

| Status | Meaning |
|---|---|
| `PENDING` | The step has not run |
| `IN PROGRESS` | A review or arbitration is running |
| `COMPLETE` | The step ran and its artifact exists |
| `IMPLEMENTED / PUBLICATION PENDING` | The policy or artifact exists in the working tree, not yet committed |
| `REQUIRED BEFORE RELEASE` | The gate blocks the release until it is complete |

A release whose MMRR is `PENDING` or `REQUIRED BEFORE RELEASE` **must not be tagged**.
