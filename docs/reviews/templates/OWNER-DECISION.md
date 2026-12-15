# Owner decision — template (MMRR-04, and the MMRR-05/06/07 records)

Copy to `docs/reviews/<release>/OWNER-DECISION.md`. **Only the Owner decides** which confirmed
findings are release blockers, which are fixed before the release, which are deferred to
`BACKLOG.md`, which are rejected, and which residual risk is accepted. Reviewer and arbitrator
output is input; this record is the decision. The full process is
[docs/reviews/README.md](../README.md).

---

## 1. Decision authority

| Field | Value |
|---|---|
| Decision date | |
| Decided by | **Owner** (name/handle as the Owner prefers to be recorded) |
| Arbitration record consumed | `docs/reviews/<release>/ARBITRATION.md` |
| Reviews consumed | REVIEW-01, REVIEW-02, REVIEW-03 |
| **Exact reviewed SHA** | |
| Decision scope | <release version> |

## 2. Per-finding decisions

One row per arbitrated finding. **Every confirmed finding gets an explicit decision**; silence
is not acceptance.

| Finding ID | Severity (arbitrated) | Decision | Reason | Where recorded |
|---|---|---|---|---|
| | P0–P4 | `FIX BEFORE RELEASE` / `DEFER TO BACKLOG` / `REJECTED` / `RISK ACCEPTED` | | BACKLOG entry / corrective cycle / — |

Decision vocabulary:

- **FIX BEFORE RELEASE** — authorized for the corrective cycle (MMRR-05).
- **DEFER TO BACKLOG** — a tracked task is created; the finding does not block the release.
- **REJECTED** — with the reason, so the rejection is not re-litigated without new evidence.
- **RISK ACCEPTED** — the Owner accepts the residual risk explicitly, in writing, per finding.

## 3. Confirmed release blockers

List every finding confirmed as a release blocker, and for each: the authorization to fix, the
bounded scope, and the evidence that will close it. **A release is not tagged while any
confirmed blocker is open and not risk-accepted.**

## 4. Rejected findings and deferred functionality

Recorded so that a reviewer's repeated hypothesis is not mistaken for a defect later. **Deferred
functionality is not a defect** and is listed here as deferred, with its Owner decision.

## 5. Residual risk accepted

Each item: what is not fixed, why it is acceptable, and what would force a revisit.

## 6. Corrective cycle record (MMRR-05)

| Field | Value |
|---|---|
| Authorized findings | <IDs> |
| Fixes landed (paths + numstat) | |
| RED/GREEN evidence (where observable behaviour changed) | <log paths, exit codes, byte hashes> |
| Regression tests added | <test names, files> |
| Architectural rework started | **MUST BE NONE** without a separate Owner decision — state `NONE` or cite the decision |
| Production/test bytes changed | `YES` → MMRR-06 applies / `NO` |

## 7. Final verification record (MMRR-06)

If production or test bytes changed:

| Field | Value |
|---|---|
| **New exact SHA** | |
| Bytes that changed vs the reviewed SHA | <paths; prove the reviewed production/test/build bytes are otherwise unchanged> |
| Targeted re-review of the changed components | <completed / NOT REQUIRED — reason> |
| Affected contracts checked | <ADRs, API, persistence> |
| **New exact-SHA full CI** | <run ID, attempt, result — or `PENDING`> |
| Full MMRR repeat required | `YES` (fundamental architecture or several critical subsystems changed — Owner decision) / `NO` |

**Never claim that the models reviewed a SHA that appeared after their review completed**
([README §7](../README.md#7-sha-consistency)). If the released SHA differs from the reviewed
SHA, say so and name the differing bytes.

## 8. Release gate checklist (MMRR-07)

A release is permitted **only** when every line is satisfied. Mark each `PASS` / `FAIL` /
`PENDING` / `NOT APPLICABLE` — never leave one blank.

| # | Requirement | Status | Evidence |
|---|---|---|---|
| 1 | Three independent reviews complete | | REVIEW-01/02/03 |
| 2 | Arbitration complete | | ARBITRATION.md |
| 3 | Owner decision recorded | | this file |
| 4 | Every confirmed blocker resolved or risk accepted | | §3, §5 |
| 5 | Mandatory CI passed for the exact release SHA | | run ID |
| 6 | Commit Gate satisfied | | |
| 7 | Publication Gate satisfied | | |
| 8 | Exact-SHA CI passed for the published SHA | | run ID |
| 9 | Manual Owner Acceptance (where required) | | acceptance record |
| 10 | Documentation reconciled; ROADMAP/BACKLOG consistent | | |
| 11 | Remaining issues classified | | |
| 12 | Security / release gates satisfied | | |
| 13 | Release mechanics per [BUILD_RELEASE.md](../../BUILD_RELEASE.md) | | |

**Final release authorization:** `AUTHORIZED` / `NOT AUTHORIZED` — by the Owner, separately
from this record's content. **MMRR does not authorize a commit, a push, a tag or a release by
itself.**
