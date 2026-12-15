# MMRR freeze manifest — template (MMRR-01)

Copy to `docs/reviews/<release>/MANIFEST.md` when the release candidate is frozen for review.
The freeze is what makes three independent reviews comparable: **all three reviewers receive the
same exact SHA, the same core prompt, the same product contracts and the same severity
criteria.** The full process is [docs/reviews/README.md](../README.md).

**If the candidate is not committed, there is no exact SHA and the freeze is not complete.**
A manifest carrying a placeholder or a predicted SHA is not a freeze — fill the field only from
`git rev-parse HEAD` of the frozen tree.

---

## 1. Freeze identity

| Field | Value |
|---|---|
| Release version | |
| Freeze date | |
| **Exact commit SHA** (`git rev-parse HEAD`) | |
| Short SHA | |
| Branch | |
| Divergence from the remote (left/right) | |
| Working tree at freeze time | `CLEAN` / `DIRTY — <what>` |
| Frozen by | |
| Authorization | <the Owner instruction that authorized this freeze> |

## 2. Reviewed tree

- **What the SHA contains** (the release candidate's content, in one paragraph):
- **What it deliberately excludes** (untracked paths, scratch files, evidence kept outside the
  repository):
- **Path census**: `<n>` tracked-modified paths, `<m>` added paths, total `+<ins>/−<del>`
  (state whether the totals are observed or derived).
- **Production changes**: <list, or `NONE — documentation/governance only`>.
- **Test changes**: <list>.
- **Frozen / FROZEN artifacts that must not change**: <ADRs, acceptance records, manifests>.

## 3. Scope

- **In scope** (components, contracts, platforms):
- **Out of scope** (with the reason):
- **Whole-production-code confirmation:** MMRR reviews the **entire production code**, not only
  the last diff. State the confirmation and any area that is genuinely out of reach:
- **Specialisation directions** assigned to the three reviewers (optional; they never narrow the
  scope): REVIEW-01 <…>, REVIEW-02 <…>, REVIEW-03 <…>.

## 4. Toolchain

| Field | Value |
|---|---|
| Go (pinned by `.go-version`) | |
| Node | |
| Platform(s) reviewed | Windows / Linux |
| Build flags | <e.g. `GOFLAGS=-buildvcs=false`, `CGO_ENABLED`> |
| Test runners | <commands> |
| Browser suite runner | <command, suite count> |

## 5. Current ADRs

The ratified text the reviewers must adjudicate against — **not from memory**.

| ADR | Status | Relevance to this release |
|---|---|---|
| | Accepted / Proposed / Draft / FROZEN / Superseded | |

State explicitly which ADRs are **FROZEN** (must not change) and which are **Accepted** (their
text outranks a reviewer's preference).

## 6. Release requirements

The requirements the candidate must satisfy before MMRR-07 may pass:

- functional / behavioural requirements:
- required automated checks and their current status:
- required real-browser / manual Owner Acceptance:
- documentation reconciliation requirements:
- security and release gates:
- the CI requirement: **exact-SHA full CI for the SHA being released**.

## 7. Review inputs handed to the three models

| Input | Value / location | Identical for all three |
|---|---|---|
| Exact SHA | | `YES` |
| Core review prompt | | `YES` |
| Product contracts | | `YES` |
| Severity criteria (P0–P4) | | `YES` |
| Classification taxonomy | | `YES` |
| Report template | `templates/INDEPENDENT-REVIEW.md` | `YES` |
| Specialisation direction (optional addition) | | allowed, never exclusions |

## 8. Isolation of the working reports

Until all three reviews are complete, the working reports are stored **outside the shared review
checkout** so that no model can read another model's result.

| Field | Value |
|---|---|
| Outside-checkout location of the working reports | |
| Reviews complete (count) | `0` / `1` / `2` / `3` |
| Handover to the arbitrator permitted | `YES` only when the count is `3` |

## 9. SHA consistency plan

| Field | Value |
|---|---|
| **Reviewed candidate SHA** | |
| **Final release SHA** | `PENDING — assigned at the release gate` |
| Documentation commits expected after the reviews | <count, or `NONE`> |
| Proof required if a documentation commit lands | the reviewed production / test / build bytes are unchanged; otherwise a **new verification cycle** (MMRR-06) |

**Never claim that the models reviewed a SHA that appeared after their review completed.**

## 10. MMRR status at freeze time

| Step | Status |
|---|---|
| MMRR-01 Freeze | `COMPLETE` / `PENDING` |
| MMRR-02 Independent reviews | `PENDING` |
| MMRR-03 Arbitration | `PENDING` |
| MMRR-04 Owner decision | `PENDING` |
| MMRR-05 Corrective cycle | `PENDING` / `NOT REQUIRED` |
| MMRR-06 Final verification | `PENDING` / `NOT REQUIRED` |
| MMRR-07 Release gate | `PENDING` |

**A release whose MMRR is `PENDING` or `REQUIRED BEFORE RELEASE` must not be tagged.** Do not
declare MMRR passed while any step is incomplete.
