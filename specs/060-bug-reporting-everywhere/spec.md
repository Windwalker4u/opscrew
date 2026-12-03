# Feature Specification: Bug reporting in every plugin

**Feature Branch**: `060-bug-reporting-everywhere` (stacked on #110's `051` branch)

**Created**: 2026-12-03

**Status**: Draft (the founder's roadmap entry for 0.2.14, issue #123; the founder, 2026-12-03:
"if it's already done in one plugin it should be done immediately afterwards in others")

**Input**: #123's scope and acceptance. 051 (#110) built the reporting flow for Antigravity on
shared code; this feature offers the same flow in Claude Code and Codex. Facts and decisions:
[research.md](research.md).

## User Scenarios & Testing *(mandatory)*

### User Story 1 - A Claude Code or Codex user reports an OpsCrew bug (Priority: P1)

An OpsCrew command fails in a way that points to a defect in OpsCrew, not in the user's setup.
In Claude Code or Codex, as in Antigravity, the agent:
- searches for an existing report and links it if one matches;
- otherwise drafts one with the bug form's fields, redacted;
- shows the exact title, body, public repository and posting account;
- posts it only after the user approves, then gives the link.

**Independent Test**: the skill text has no app-specific gate, and every step names a command that
works in all three apps. With fakes, the CLI and MCP paths give the same results whichever
harness name the draft carries.

**Acceptance Scenarios**:

1. **Given** Claude Code with `gh` signed in, **When** a likely OpsCrew bug appears, **Then** the
   agent offers a report and runs `npx opscrew bug-report status` through the normal command
   prompt.
2. **Given** Codex in its default sandbox, **When** the agent runs `status`, **Then** it asks for the
   network escalation; if the user declines, the offer is skipped without a word.
3. **Given** any app and a declined approval, **Then** nothing is posted.
4. **Given** a likely vulnerability, **Then** no public draft is made and the agent links the
   private reporting form.

### User Story 2 - The posting account carries across the apps (Priority: P2)

A user posted a report from Antigravity as one GitHub account. A later report from Claude Code on
the same computer uses that account: it's shown with the draft, with **Change account** and
**Sign in to another GitHub account**.

**Independent Test**: the per-user settings file 051 writes is read the same way whichever app
calls `status` (one file, no per-app key).

### Edge Cases

- `gh` missing, or blocked by the app's permissions: no offer, no message.
- `gh` signed out: the offer to sign in keeps the draft (as in 051).
- The app's auto mode skips the command prompt: the skill's own approval of the exact draft still
  applies.

## Requirements *(mandatory)*

- **FR-6001**: The shared skill offers the reporting flow in every app that loads it, with no
  app-specific gate. The agent fills `harness` with the app it runs in.
- **FR-6002**: In Claude Code, the agent runs `status`, `search`, `prepare` and `publish` through
  the normal command prompt. In Codex, it asks for the escalation `gh` needs. A refusal or a
  failure to reach GitHub means `blocked`, and the offer is skipped.
- **FR-6003**: `opscrew_bug_report_publish` carries `destructiveHint: true`.
- **FR-6004**: A likely vulnerability is never drafted publicly. The skill links
  `SECURITY.md`'s private reporting form.
- **FR-6005**: The guide's bug-reporting page and the plugin README describe the flow for all
  three apps. The Antigravity guide links to that page.

## Success Criteria *(mandatory)*

- **SC-6001**: In each of Claude Code and Codex, a local check shows a missing `gh` (no offer), a
  signed-out `gh` (sign-in offer, draft kept) and a declined publication (nothing posted).
- **SC-6002**: `plugin/validate.mjs` fails if the skill gains an app-specific gate again.

## Out of scope

- Desktop and editor versions of the apps (feature 065).
- Posting through any route other than `gh` and the bug form.
