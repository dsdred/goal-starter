# Independent release review — template (MMRR-02)

Copy this file to `docs/reviews/<release>/REVIEW-0N.md` when a review actually runs.
**Never leave a fictitious report in the repository.** Every mandatory field is filled or is
explicitly marked `NOT APPLICABLE` / `NOT OBSERVED` / `NOT RUN`. The full process is
[docs/reviews/README.md](../README.md); this template carries no process rules of its own.

Review mode is **STRICT READ-ONLY** ([README §5](../README.md#5-review-mode-strict-read-only)):
no source, test, documentation, index, stand or Owner-data change; no commit/push/tag/release;
no `git reset|stash|clean`; no global process cleanup. Reproduction tests need separate
authorization and an isolated environment.

---

## 1. Reviewer identity

| Field | Value |
|---|---|
| Reviewer model / version | |
| Reasoning level (if exposed) | |
| Review date | |
| Specialisation direction (optional; never narrows the scope) | |
| Reports read before writing this one | **NONE** (required — reviewers must not see each other's reports) |

## 2. Reviewed target

| Field | Value |
|---|---|
| **Exact reviewed SHA** | |
| Tree / branch | |
| Working-tree state at review time (clean / dirty, and what is dirty) | |
| Toolchain (Go pinned by `.go-version`, Node, platform, build flags) | |
| Current ADRs consulted (Accepted / FROZEN / superseded) | |
| Product contracts supplied (the identical set all reviewers received) | |
| Severity criteria supplied (the identical set all reviewers received) | |

## 3. Review scope

- **Scope statement** (what was reviewed and against which contracts):
- **Whole-production-code confirmation:** state explicitly whether the review covered the
  **entire production code** and not only the last diff: `YES` / `NO — <areas not covered>`.

## 4. Coverage matrix

| Component / area | Reviewed | Method (read / executed / both) | Notes |
|---|---|---|---|
| `cmd/` | | | |
| `internal/domain/` | | | |
| `internal/process/` | | | |
| `internal/platform/` | | | |
| `internal/instructions/` | | | |
| `internal/application/` | | | |
| `internal/webui/` (handlers, embedded UI, static) | | | |
| `internal/storage/`, `internal/store/` | | | |
| `internal/resource/`, `internal/config/` | | | |
| REST API contract | | | |
| Persistence / migration semantics | | | |
| Security (auth, CSRF, secrets, TLS) | | | |
| Concurrency / lifecycle ownership | | | |
| Windows behaviour | | | |
| Linux behaviour | | | |
| Build / release / CI | | | |
| Browser acceptance suites | | | |

## 5. Reviewed files / components

Explicit list of the files or components actually examined (paths, with line ranges where a
finding cites them). A long list is not evidence of depth; list what was read **and reasoned
about**.

## 6. Unreviewed areas

Explicit list of anything **not** reviewed, with the reason (time, scope, access, no ability to
observe). **An unreviewed area is a stated gap, never a silent pass.**

## 7. Executive summary

5–10 sentences: what was reviewed, what was found, the release impact, and the verdict rationale.

## 8. Findings

One block per finding. **Every field is mandatory.**

```
### <ID> — <short title>

- ID: MMRR-<release>-R<N>-F<M>
- Severity: P0 | P1 | P2 | P3 | P4
- Confidence: high | medium | low
- Classification: confirmed defect | static-analysis finding | unverified hypothesis |
                  test coverage gap | documentation discrepancy | technical debt |
                  deferred functionality | architecture proposal
- file:line: <path>:<line>   (cite the reviewed SHA's bytes; state if the line moved)
- Root cause:
- Trigger: <what a user or the system does to reach it>
- Expected behaviour:
- Actual behaviour:
- User impact:
- Evidence: <commands run, exit codes, logs, measurements, hashes — or "static reading only">
- Existing test coverage: <which test covers it, or "none — this is a coverage gap, not a defect">
- Minimal proposed fix:
- Regression risk: <what could break, and how it would be detected>
- Release blocker: YES | NO — <reason>
```

## 9. Security assessment

Threat-surface notes, authentication/CSRF/secrets/TLS observations, and any finding that is
security-relevant (cross-reference its finding ID). State what was **not** examined.

## 10. Test quality assessment

Are the tests proving the properties they claim (real geometry, real execution, barrier-based
synchronisation) or asserting proxies? Name weak or vacuous assertions by test name. **Do not
invent test results**; state what was executed and what was only read.

## 11. Positive verified properties

Properties that were **verified as correct** — with the evidence. This is what lets the
arbitration distinguish "not found" from "verified absent".

## 12. Limitations

What could not be observed, what was assumed, what depends on the environment, and every
`NOT RUN` / `NOT OBSERVED` in this report.

## 13. Verdict

- **GO** / **CONDITIONAL GO** / **NO-GO**
- Conditions (for CONDITIONAL GO), each tied to a finding ID:
- Signed recommendation to the Owner (the Owner decides; this is input, not a decision):
