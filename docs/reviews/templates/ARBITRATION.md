# Arbitration — template (MMRR-03)

Copy to `docs/reviews/<release>/ARBITRATION.md` when an arbitration actually runs. The
arbitrator receives the **three** independent reports **and** access to the **same exact SHA**.
**Arbitration is not a vote:** one proven defect has the force of a confirmed finding even if
only one model found it, and three reports repeating an unverified hypothesis do not make it a
finding. The full process is [docs/reviews/README.md](../README.md).

Mode is **STRICT READ-ONLY** — the arbitrator verifies against the source, not against another
report's prose, and changes nothing.

---

## 1. Arbitrator identity

| Field | Value |
|---|---|
| Arbitrating model / version | |
| Reasoning level (if exposed) | |
| Arbitration date | |
| Reports received | REVIEW-01, REVIEW-02, REVIEW-03 (all three required) |
| Reports received **before** all three reviews completed | **MUST BE NONE** — state `NONE` or explain |

## 2. Reviewed target

| Field | Value |
|---|---|
| **Exact reviewed SHA** (must equal the SHA in all three reports) | |
| SHA agreement across the three reports | `IDENTICAL` / `DIFFERS — <detail>` |
| Toolchain | |
| Current ADRs consulted (Accepted / FROZEN / superseded) | |

## 3. Findings intake

| Report ID | Finding ID | Title (as reported) | Severity as reported | Classification as reported |
|---|---|---|---|---|
| | | | | |

Total findings received: **N**. Duplicates merged: **M**. Unique findings after merging: **N − M**.

## 4. Re-verification of the significant findings

For **every** finding the arbitrator considers significant (every P0/P1/P2, and any P3/P4 that
changes the verdict), record the independent check:

```
### <merged ID> — <title>

- Source finding(s): <report IDs and their finding IDs>
- Merged by root cause: <YES/NO — and why these are the same root cause, or why they are not>
- Re-verified against the source: <file:line at the reviewed SHA, what was read>
- Re-verified by execution: <command, exit code, measurement — or "static verification only">
- Contract check: <which ADR / API / persistence clause governs it, and whether the finding
  contradicts, complies with, or is silent about ratified text>
- Fact or hypothesis: FACT (proven) | HYPOTHESIS (not proven) — <what is missing>
- Severity (arbitrated): P0 | P1 | P2 | P3 | P4 — <why it moved or did not move>
- Release impact: <what happens to the release if this is real / if it is not real>
- Contradiction resolved: <which report was right, and the evidence that decided it>
- Disposition recommendation: confirmed blocker | confirmed non-blocking | deferral candidate |
                             rejection candidate | coverage gap | documentation discrepancy |
                             technical debt | architecture proposal
```

## 5. Contradictions between the reports

Every place where two reports disagree — on a fact, a severity, a classification, a contract
reading, or a verdict. For each: the disagreement, the evidence examined, and the resolution.
**A contradiction left unresolved is recorded as unresolved**, not silently dropped.

## 6. Merged duplicate register

| Merged ID | Source finding IDs | Root cause | Why they are one defect |
|---|---|---|---|
| | | | |

## 7. Findings no report covered

Areas where **all three** reports are silent and the arbitrator noticed something. State it as
the arbitrator's own observation with its evidence, or state `NONE`.

## 8. Security and contract assessment (arbitrated)

The consolidated security position, and the consolidated contract position (which ratified text
governs each confirmed finding).

## 9. Limitations

What the arbitrator could not verify, what depends on a report that cannot be re-run, and every
`NOT RUN` / `NOT OBSERVED`.

## 10. Consolidated verdict input to the Owner

- Confirmed findings by severity: P0 `n`, P1 `n`, P2 `n`, P3 `n`, P4 `n`
- Recommended release blockers (recommendation only — **the Owner decides**):
- Recommended pre-release fixes:
- Recommended deferrals to `BACKLOG.md`:
- Recommended rejections:
- Residual risk the Owner would be asked to accept:
- **Arbitration verdict: GO / CONDITIONAL GO / NO-GO** — with conditions tied to finding IDs.
