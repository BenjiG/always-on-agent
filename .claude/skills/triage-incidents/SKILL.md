---
name: triage-incidents
description: Triage open tickets in issues/ by correlating them with deploys/recent.json and runbooks/, then write severity, labels, and a triage comment back into each issue file. Use when asked to triage incidents, process new issues, or on a scheduled ops routine run.
---

# Triage incidents

Optional argument: one or more issue IDs (e.g. `PROD-4521`). With no argument, process every issue in `issues/` that has `"status": "open"` and `"severity": null`. Issues that already have a severity were triaged on an earlier run — leave them alone unless named explicitly.

Only `PROD-*` issues are in scope. `COMP-*` files are compliance findings owned by the `compliance-scan` skill, which may be writing them while this skill runs: never read them for triage and never edit them.

## Steps

1. **Load everything first.** Read all `issues/*.json` (including already-triaged ones), `deploys/recent.json`, and every file in `runbooks/`. Cross-issue and cross-service links are only visible with the full picture.

2. **Classify each issue.** Incident, or something else (feature request, question)? Non-incidents get the label `not-an-incident`, severity stays `null`, and a one-line comment says why. Skip the remaining steps for them.

3. **Correlate with deploys.** For each incident, list deploys whose `deployed_at` precedes the issue's `opened_at` (or the onset time stated in the body, if earlier). Consider deploys to *other* services that could expose the symptom — feature flags, config, shared dependencies. State the time gap explicitly. If the issue body says there were no related deploys, verify that against the log rather than trusting it.

4. **Match a runbook by symptoms.** Check each runbook condition against the actual data: time windows, stack-trace line numbers, affected scope. Respect the runbook's "Don't" list. If no runbook matches, say so — do not stretch one to fit.

5. **Link related issues.** If two issues plausibly share a root cause, say so in both comments and identify which is the primary.

6. **Assign severity** using the scale in `runbooks/payment-service-degraded.md`: P0 all customers, P1 one tenant, P3 single user. Use P2 for degraded-but-working service with broad impact. Base it on the scope stated in the issue.

7. **Recommend, don't execute.** Propose the action (rollback to `last_known_good`, config change, hotfix, vendor escalation). Only propose a rollback when `rollback_available` is `true`; otherwise say it is unavailable and give the alternative. The services themselves are not in this repo.

## Writing results

Edit the issue file in place, preserving all existing fields and 2-space JSON formatting:

- `severity`: `"P0"` | `"P1"` | `"P2"` | `"P3"`
- `labels`: append (never remove) from: `triaged`, `deploy-regression`, `config-drift`, `capacity`, `vendor`, `needs-human`, `not-an-incident`, plus `service:<name>` for the suspected service
- `assignee`: leave `null` unless a runbook names an owner or on-call rotation for this case
- `comments`: append one object:

```json
{
  "author": "ops-agent",
  "at": "<current UTC time, ISO-8601>",
  "body": "**Assessment:** ...\n**Evidence:** ...\n**Suspected deploy:** <service> <version> (<gap> before onset) | none\n**Ruled out:** <service> <version> (<reason>) | none\n**Runbook:** <path> | none\n**Related:** <issue ids> | none\n**Recommended action:** ...\n**Confidence:** high | medium | low"
}
```

Keep each `**Key:**` on its own line with exactly these names — the dashboard in `demo/` parses them. In `Suspected deploy`, write each deploy as `<service> <version>` exactly as they appear in `deploys/recent.json`; list several separated by `;` when more than one contributes. Keep the parenthesis short (a time gap, a few words): the dashboard shows it next to the link.

`Ruled out` lists the deploys you examined as a possible cause and discarded, in the same `<service> <version> (<reason>)` form separated by `;`. Only list real candidates — a deploy to the affected service, or one close in time — with the fact that clears it in a few words (`deployed after the issue opened`, `copy change only`). Write `none` when no other deploy was worth considering.

When the issue names an affected customer, add one more line, `**Customer update draft:**`, with a two-to-three sentence message the CSM can send: what is happening, what is being done, no internal detail and no promised time unless the evidence supports one.

Add `needs-human` whenever confidence is low, the evidence conflicts, or the recommended action is irreversible.

Finish with a summary table for the run: issue, severity, suspected cause, recommended action, confidence.
