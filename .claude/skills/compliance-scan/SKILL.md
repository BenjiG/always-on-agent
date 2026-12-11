---
name: compliance-scan
description: Scan vendor contracts in contracts/ against compliance-policy.md and file an issue in issues/ for each violation. Use when asked to check contract compliance, detect compliance drift, or on a scheduled compliance routine run.
---

# Compliance scan

Optional argument: one or more contract filenames. With no argument, scan every file in `contracts/`.

## Steps

1. **Read `compliance-policy.md` fresh on every run.** The policy can change between runs; never rely on a remembered version. Each `##` section is one rule with a requirement and a definition of violation.

2. **Evaluate every contract against every rule.** For each (contract, rule) pair, find the governing clause and quote it. Decide one of:
   - `compliant` — meets the requirement
   - `violation` — matches the policy's violation definition, **including a missing clause** where the policy treats silence as a violation
   - `ambiguous` — falls between the requirement and the stated violation threshold, or the wording is open to interpretation (e.g. a hedge such as "reasonable efforts", or a notice period that exceeds the requirement but not the violation threshold)

   Read whole clauses: caps with carve-outs, auto-renewal terms that affect termination, and "update the list after the change" wording that is not prior notice all change the outcome. Compare numbers literally and state both values.

3. **Check for existing findings.** Read `issues/COMP-*.json`. If an open issue already exists for the same contract and rule, do not file a duplicate. If a previously filed violation no longer holds (contract or policy changed), append a comment to that issue saying so and set its `status` to `"resolved"`.

4. **File one issue per violation** as `issues/COMP-<nnn>.json`, numbering upward from the highest existing COMP id (start at `COMP-001`), using the same schema as the PROD issues:

```json
{
  "id": "COMP-001",
  "title": "<Vendor>: <rule> violation — <short reason>",
  "status": "open",
  "severity": null,
  "labels": ["compliance", "rule:<rule-slug>", "vendor:<vendor-slug>"],
  "assignee": null,
  "opened_at": "<current UTC time, ISO-8601>",
  "reporter": "compliance-agent",
  "body": "**Contract:** contracts/<file> §<n> <heading>\n**Clause:** \"<verbatim quote>\" | (no clause present)\n**Policy rule:** <section name> — \"<verbatim requirement>\"\n**Gap:** <what the contract says vs. what the policy requires>\n**Suggested remediation:** <the clause change to request from the vendor>",
  "comments": []
}
```

   The vendor slug is the contract filename without `.md`. Each issue carries exactly one `rule:` label and names exactly one contract path in its body — the dashboard in `demo/` keys on both.

   Rule slugs: `data-residency`, `audit-rights`, `termination`, `liability-cap`, `subprocessors`, `breach-notification`, `governing-law`.

   File `ambiguous` results the same way with the extra label `needs-human` and a title beginning `<Vendor>: <rule> needs review`. Do not file anything for `compliant` results.

5. **Never edit `contracts/` or `compliance-policy.md`.** This skill reports; legal owns the fix.

Finish with a contract × rule matrix (compliant / violation / ambiguous) and the list of issues filed, skipped as duplicates, or resolved.
