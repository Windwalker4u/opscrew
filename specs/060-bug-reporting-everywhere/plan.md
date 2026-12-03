# Implementation Plan: Bug reporting in every plugin (feature 060)

**Branch**: `060-bug-reporting-everywhere`, from #110's head; rebased onto `main` once #110 merges.
**Spec**: [spec.md](spec.md) | **Research**: [research.md](research.md) | **Issue**: #123

## Summary

The engine 051 built is already shared. This feature changes the one skill text all plugins load,
one MCP annotation, the validator and the docs. No new command, setting or dependency.

## Constitution check

- **Approvals:** publishing stays behind the user's approval of the exact draft (051's
  `reviewHash`). The new annotation adds the app's own prompt on top.
- **Secrets:** unchanged from 051: redaction before search and posting, no credentials in context.

## Design

1. **The skill** (`plugin/skills/opscrew-deploy/references/bug-reporting.md`, `SKILL.md`):
   - drop the Antigravity-only lines; the title becomes "User-reviewed OpsCrew bug reporting";
   - one short "In your app" list: Claude Code (the command prompt; on a sandbox network error,
     treat it as `blocked`), Codex (ask for the network escalation; declined means `blocked`) and
     Antigravity (its normal command permissions);
   - `harness` is the app's name and version as the agent knows them;
   - the vulnerability line links `https://github.com/opscrew-hub/opscrew/security/advisories/new`.
2. **The MCP tool** (`packages/mcp-server/src/tools/bug-report.ts`): `destructiveHint: true`, with
   a test.
3. **The validator** (`plugin/validate.mjs`): fail when a skill file has a line saying the flow is
   limited to one app ("Only in <app>").
4. **Docs**: `docs/guide/bug-reports.md` (new, one page for all apps), linked from
   `docs/guide/index.md`, `plugin/README.md` and the Antigravity guide's reporting section, which
   then points to it instead of repeating the steps.

## Verification

- Unit tests: the annotation, and the validator's new rule (a fixture skill with the gate fails).
- Local checks by the lead (SC-6001):
  - in Claude Code, `npx opscrew bug-report status --json` with `gh` absent from `PATH` (no
    offer), signed out (`GH_CONFIG_DIR` pointed at an empty folder: sign-in offer), and a
    declined approval;
  - Codex the same, run by hand from the Codex CLI if it's installed here, else listed in
    the pull request for the founder.
