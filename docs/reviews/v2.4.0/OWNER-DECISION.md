# Owner decision — v2.4.0 (MMRR-04, and the MMRR-05/06/07 records)

Recorded per [docs/reviews/README.md](../../README.md) §6 (report storage) and the
MMRR-04/05/06/07 record template. **Only the Owner decides** which confirmed findings are
release blockers, which are fixed before the release, which are deferred to `BACKLOG.md`,
which are rejected, and which residual risk is accepted. Reviewer and arbitrator output is
input; this record is the decision.

---

## 1. Decision authority

| Field | Value |
|---|---|
| Decision date | 2026-12-22 (final release decision) / 2026-12-23 (release closure) |
| Decided by | **Owner** |
| Arbitration record consumed | the MMRR-03 and MMRR-06 re-confirmation arbitrations (reports outside the repository, `E:\tmp\mmrr-v2.4.0\`) |
| Reviews consumed | REVIEW-01, REVIEW-02, REVIEW-03 (v2.4.0 cycle) |
| **Exact reviewed SHA** | `b824a1dc40a3766c9de53ad8b097071750c43898` |
| Decision scope | v2.4.0 |

## 2. Per-finding decisions

The per-finding decisions of the v2.4.0 review cycle (MMRR-04) and of the MMRR-06
re-confirmation cycle are recorded in the `BACKLOG.md` closure rows (the MMRR-05 cycle
rows, `CYCLE-F*`, `CYCLE-G-DECISIONS-01`, `RBF-FIX-01`, `CLP-FIX-01`, `CLP-FINAL-FIX`,
`MMRR-06-CLOSED-01`) and in the external arbitration reports; they are not re-stated here.
Every confirmed finding received an explicit decision (FIX BEFORE RELEASE / DEFER TO BACKLOG /
REJECTED / RISK ACCEPTED); silence was never acceptance. The accepted residual risks and the
deferred tasks remain open in `BACKLOG.md` per their dispositions.

## 3. Confirmed release blockers

None remain open. The two potential P1s of the MMRR-06 final re-confirmation
(`MMRR-v2.4.0-R1-F1`, `MMRR-v2.4.0-R1-F3`) and the confirmed Layout Protection findings
(`I-1`, `I-4`, `I-5`) were fixed before the release (`RBF-FIX-01`, `CLP-FIX-01`,
`CLP-FINAL-FIX`), verified RED→GREEN on identical frozen test bytes, and published.
`CLP-RESIDUAL-01` is an ACCEPTED limitation, disclosed in the public release notes.

## 4. MMRR-07 — release gate

The six MMRR-07 requirements of `docs/reviews/README.md` §MMRR-07 are all satisfied:

1. the three independent reviews are complete;
2. the arbitration is complete;
3. the Owner decision is recorded (this record and the `BACKLOG.md` rows);
4. every confirmed blocker is resolved, and the residual risks are explicitly accepted by the Owner;
5. the mandatory CI passes for the exact SHA being released — the tag-triggered release
   workflow run `51144666693` (attempt 1, all steps success) and the exact-SHA CI run
   `51136108098` (attempt 1, 7/7, all seventeen Owner criteria);
6. the other release gates are satisfied — Commit Gate, Publication Gate, the manual Owner
   Acceptance (`docs/acceptance/I6-LEG3-OWNER-ACCEPTANCE.md`), documentation reconciliation,
   and the `docs/BUILD_RELEASE.md` release mechanics.

The Owner's final release decision (2026-12-22): **«GO FOR RELEASE»**, **«MMRR-07 — APPROVED»**.
**MMRR-07 is CLOSED** by the Owner declaration of 2026-12-23. MMRR never replaces a gate and
authorized no commit, push, tag or release by itself.

## 5. Release declaration

| Field | Value |
|---|---|
| Version | v2.4.0 |
| Release SHA | `508e751bbdd09aa731be082110257a8d1bd086ae` |
| Reviewed production SHA | `b824a1dc40a3766c9de53ad8b097071750c43898` (the two-SHA rule proved the delta documentation-only) |
| Tag | `v2.4.0`, lightweight, created strictly on the Release SHA and published alone |
| GitHub Release | id `493385600`, published 2026-12-22T19:11:42Z, not draft / not prerelease / isLatest |
| Release URL | https://github.com/dsdred/goal-starter/releases/tag/v2.4.0 |
| Release workflow | run `51144666693`, attempt 1, conclusion success |

Published assets (exactly five; SHA-256):

| Asset | Size | SHA-256 |
|---|---:|---|
| `goal-windows-amd64.exe` | 12259328 | `1743ae49a605892fd3e8ddd8aa52ade196053995df08170533b644c1668dad7d` |
| `goal-linux-amd64` | 11727010 | `845b999429c52d3b99d7160b252e69f799d82f390a5543f7cdbf6038aa8052a1` |
| `goal-v2.4.0-windows-amd64.zip` | 4768022 | `df4ac0362e9fe626abcdd63ee9aaa4907fe20b05d7b995e14e293d149ed83b73` |
| `goal-v2.4.0-linux-amd64.tar.gz` | 4576472 | `af0050abfff370091a7ce5d4a3345bc63cb2e07c7fe97fc3ac81b154ca1a5ba7` |
| `checksums.txt` | 193 | `eac62fbdafe4196762a4cbedb2fff72b9e329c4d8b161a27c9dd2ca1363c24c2` |

Post-release verification (R-5) complete: the independent SHA-256 recomputation of both
archives matches the published `checksums.txt` and GitHub's digest fields; the archive inner
binaries equal the published standalone binaries; the zip (5 members) and tar.gz (11 members)
member sets are identical in form to v2.3.1; Windows Authenticode is `NotSigned`, the expected
unsigned state; the published bilingual body carries all seven structural markers, no BOM and a
clean internal-identifier sweep; the English / Русский navigation was verified with real trusted
clicks in a real browser; the auto-generated GitHub Source code archives are accounted
separately; public availability confirmed unauthenticated. Evidence:
`E:\tmp\mmrr-v2.4.0\v240-final-docs\` (`RELEASE-EVIDENCE.md`, `ci-release-workflow/`,
`post-release/`).
