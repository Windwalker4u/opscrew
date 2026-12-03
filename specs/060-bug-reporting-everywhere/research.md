# Research: Bug reporting in every plugin (Feature 060)

**Issue:** #123 | **Builds on:** 051 ([#110](https://github.com/opscrew-hub/opscrew/pull/110)) |
**Date:** 2026-12-03 | **Sources:** the official docs linked below, and #110's branch.

## R1. What 051 already shares

#110 builds the reporting engine where every plugin reaches it:
- `@opscrew/core` `bug-report/` (the form's fields, drafting, redaction, the remembered posting
  account in per-user settings);
- `@opscrew/connector-github` `bug-report.ts` (accounts, search, the issue);
- `npx opscrew bug-report status|search|prepare|publish`;
- the MCP tool `opscrew_bug_report_publish` (annotations `readOnlyHint: false`,
  `destructiveHint: false`, `openWorldHint: true`).

`plugin/skills/opscrew-deploy/references/bug-reporting.md` is the one copy of the skill that
Claude Code, Codex and Antigravity all load. It limits the flow to Antigravity in two places: its
opening line ("Only in Google Antigravity; in any other app, don't offer a public report") and
`SKILL.md`'s two pointers to it. Its steps also name Antigravity's permissions. So the port is
mostly the skill's text, plus each harness's permission and sandbox behaviour.

## R2. Claude Code

- **Shell commands prompt by default.** "Bash commands | Shell execution | Approval required: Yes,
  except a built-in set of read-only commands" (https://code.claude.com/docs/en/permissions). `npx`
  prompts. Auto mode decides with a classifier, and `bypassPermissions` skips prompts.
- **Sandbox.** "The sandbox is off by default" (https://code.claude.com/docs/en/sandboxing). When it
  is on, network goes through a proxy whose allowed-domains list starts empty. Reads cover most of
  the machine, `~/.config/gh` included unless denied. A failed command can be retried outside the
  sandbox with the user's approval.
- **MCP tools.** Approved per call by default, or allowed per server or tool.
- **Detection.** `CLAUDECODE` is set in subprocesses (https://code.claude.com/docs/en/env-vars).

## R3. Codex

- **Approvals and sandbox.** The modes are `read-only`, `workspace-write` and `danger-full-access`.
  "Defaults include no network access and write permissions limited to the active workspace." The
  network stays off in `workspace-write` unless `network_access = true`. The `on-request` policy
  lets the agent ask for an escalation
  (https://learn.chatgpt.com/docs/agent-approvals-security). So `gh` fails in Codex's default
  sandbox unless the user approves running it outside.
- **MCP tools.** "Destructive app/MCP tool calls always require approval when the tool advertises
  a destructive annotation."
- **Detection.** No documented environment variable.

## Decisions (lead)

- **D1. One skill text for every app.** Drop the Antigravity-only rule. The agent knows which app it
  runs in and fills the form's `harness` field itself: no environment detection (smaller, and Codex
  has no documented variable).
- **D2. "Blocked" follows each app's normal permissions.** The skill runs `status` the way the app
  runs any command:
  - in Claude Code, through the Bash prompt;
  - in Codex, the agent asks for the escalation `gh` needs (network), as `on-request` provides.
  If the user declines, or `gh` still can't reach GitHub, the result is `blocked`, and the offer is
  skipped without a word, as #123 says. The skill never asks the user to change sandbox settings.
- **D3. Publishing always asks.** `opscrew_bug_report_publish` gets `destructiveHint: true`. Posting
  public content can't be taken back, and the annotation makes Codex ask every time. The skill's own
  approval, bound to the reviewed draft's hash, stays mandatory because auto modes skip prompts.
- **D4. Vulnerabilities.** Since 2026-12-03 the private channel exists (`SECURITY.md`, GitHub's
  private vulnerability reporting). The skill points there by link and never drafts a public issue
  for one.
