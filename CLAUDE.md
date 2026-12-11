# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this repo is

A synthetic enterprise data repo that serves as the working environment for an "Always-On Ops Agent" driven by Claude Code routines. There is no application code, build, lint, or test suite — the repo is data (JSON + Markdown) that an agent reads, reasons over, and updates. All companies, people, and systems are fictional (`*@bts-synthetic.example`).

## How the data fits together

Two independent workflows share the repo:

**Incident triage** — `issues/` + `deploys/recent.json` + `runbooks/`
- Each `issues/PROD-*.json` is an open ticket that arrives untriaged: `severity: null`, `assignee: null`, `comments: []`, and usually empty `labels`. Triage output belongs in those fields.
- Not every issue is an incident (e.g. feature requests are filed in the same directory) — classify before triaging.
- Correlate an issue with `deploys/recent.json` by service and by comparing `opened_at` with `deployed_at`. Each deploy records `rollback_available` and `last_known_good`; check `rollback_available` before proposing a rollback, since it is not always true.
- Deploys to one service can cause symptoms reported against another (e.g. a feature-flag change in `tenant-config-service` exposing a code path in `payment-service`), and separate issues may share one root cause. Read all issues and the whole deploy log before concluding.
- Runbooks are matched by symptoms, not by filename or issue ID. They contain explicit "Don't" lists and time-window conditions (e.g. "within 6 hours of a deploy") that must be checked against the actual timestamps rather than assumed.
- The only severity scale (P0 all customers / P1 one tenant / P3 single user) lives in `runbooks/payment-service-degraded.md`.

**Compliance drift** — `contracts/` + `compliance-policy.md`
- `compliance-policy.md` is the source of truth; each section defines a requirement and what counts as a violation. Contracts in `contracts/*.md` follow a common numbered-section layout that maps roughly onto the policy sections.
- Silence in a contract is often itself a violation (data residency, breach-notification window, subprocessor notice) — check for missing clauses, not just bad ones.
- Some policy rules leave a gap between "required" and "violation" (e.g. audit rights: 30 days' notice required, but only >90 days is listed as a violation). Flag values in the gap as ambiguous rather than silently passing or failing them.
- Findings are reported as issues, citing the contract section and the policy rule.

## Harness

- `.claude/skills/triage-incidents` and `.claude/skills/compliance-scan` define the procedure and output format for the two workflows; routines should invoke these rather than restating the steps in their prompts.
- Compliance findings are filed as `issues/COMP-<nnn>.json` using the same schema as the PROD issues.
- `.claude/settings.json` pre-approves writes to `issues/` and denies edits to `contracts/`, `compliance-policy.md`, and `deploys/` — those are inputs, not outputs.

## Demo web app

`node demo/server.js` serves a dashboard at http://127.0.0.1:4747 (`PORT` overrides the port, `DEMO_MODEL` the model). It has no dependencies and no build step.

- The server spawns headless `claude -p` once per skill, in the repo root, and relays each agent's tool calls to the browser over SSE. It never interprets the data itself: everything on the page is derived client-side from `issues/*.json`, `deploys/recent.json`, `contracts/` and the policy file.
- The page depends on the output formats defined in the two skills (the `**Key:**` lines of triage comments, the `rule:` label and contract path of COMP issues). Change a skill's output format and `demo/public/app.js` (`derive`) together.
- "Réinitialiser" runs `git checkout HEAD -- issues compliance-policy.md` and `git clean -f -- issues`: it restores the last *committed* state, so do not commit triaged issues if the demo should start from untriaged tickets.
- "Simuler une dérive de politique" rewrites the breach-notification window in `compliance-policy.md` from 72 to 12 hours, then reruns the compliance scan.

## Conventions

- The data's "present" is around 2026-05-20 (the latest issue and deploy timestamps). Reason about recency relative to the timestamps in the data, not the wall clock.
- All timestamps are UTC ISO-8601.
- Issue files are named `PROD-<id>.json` with the `id` field matching the filename.
- Services, config paths, and PR numbers mentioned in runbooks (e.g. `signing-service/config/prod.yaml`) do not exist in this repo — recommend the change; there is nothing here to apply it to.
