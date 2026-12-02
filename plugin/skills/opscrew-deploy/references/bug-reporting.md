# User-Reviewed OpsCrew Bug Reporting (Google Antigravity)

> **Only in Google Antigravity; in any other app, don't offer a public report.**
>
> This first rollout is scoped strictly to Google Antigravity and built on OpsCrew's reusable
> bug-reporting engine (`npx opscrew bug-report`, `@opscrew/core`, and `@opscrew/connector-github`)
> so Feature 060 can port the same flow to Claude Code, Codex, and other supported harnesses later.

When an OpsCrew command or MCP tool gives you **concrete evidence of a likely OpsCrew product
defect**, you may offer to prepare a redacted public bug report for `opscrew-hub/opscrew` (using the
repository's `.github/ISSUE_TEMPLATE/bug-report.yml` fields and the `bug` label).

## When to skip offering a public bug report

Do **not** offer to publish a public issue when:

- You are not running in Google Antigravity.
- The failure is a normal user configuration error, missing token, wrong input, or expected safety
  refusal.
- The problem is a **potential security vulnerability**: never file it publicly — direct the user to
  the project's private security reporting channel instead.
- An existing issue in `opscrew-hub/opscrew` already describes the same defect (link that issue
  instead of filing a duplicate).
- GitHub CLI (`gh`) is missing or blocked under Antigravity's permissions (skip the public
  publishing offer silently).

## Step-by-step workflow

1. **Check GitHub CLI and remembered posting account (without exposing credentials):**

   Run through Antigravity's normal command permissions:

   ```bash
   npx opscrew bug-report status --json
   ```

   Inspect `decision.action`:
   - `skip-offer` (`missing` or `blocked`): **stop here** and skip the publishing offer.
   - `offer-login` (`gh` installed, signed out of `github.com`): draft the report and **keep the
     draft**, then offer `gh auth login --hostname github.com`. If the user signs in, re-run
     `npx opscrew bug-report status --json` and continue; if they cancel login, leave the draft
     unposted.
   - `reuse-saved`: reuse `decision.account` without asking a separate account-selection question.
     You will still show `@<account>` in the approval step with **Change account** and **Sign in to
     another GitHub account** (`gh auth login --hostname github.com`).
   - `preselect-single`: preselect `decision.account` and show it with an option to sign in to
     another account (`gh auth login --hostname github.com`).
   - `choose-or-login`:
     - On first use with multiple accounts (`first-use-multiple`), ask the user which signed-in
       `github.com` account to post with, or offer **Sign in to another GitHub account**
       (`gh auth login --hostname github.com`) while keeping the draft.
     - If the remembered account became unavailable or signed out (`saved-account-unavailable`),
       **retain the draft** and ask the user to choose an available account or sign in again.
       **Never silently switch to another account.**

2. **Search for duplicates first:**

   ```bash
   npx opscrew bug-report search "<short keywords>" --json
   ```

   `search` automatically redacts tokens and local personal details (home directory, repository
   path, git remote owner/repo, and `.opscrew/server.json` addresses) before querying GitHub. If an
   existing issue matches, share its link and do not create a duplicate.

3. **Draft and redact against `.github/ISSUE_TEMPLATE/bug-report.yml`:**

   Fill every required field from `.github/ISSUE_TEMPLATE/bug-report.yml` with only publicly
   shareable details (say which reproduction details are unknown if you could not reproduce it;
   never include raw logs, tokens, passwords, private keys, or private repo/host names):

   - `title` (prefixed with `[Bug] `)
   - `opscrewVersion` (CLI or plugin version)
   - `commandOrTool` (command or MCP tool name and sanitized options)
   - `harness` (e.g. `Google Antigravity` and version if known)
   - `environment` (OS, runtime, generic deployment target)
   - `expected` (expected behavior)
   - `actual` (actual behavior and impact)
   - `reproduction` (smallest shareable example; state unknown details plainly)
   - `redactedOutput` (short redacted excerpt, or `"OpsCrew produced no output."`)

   **Draft file hygiene:** Always pipe the draft JSON via `--input -` (stdin) or write it to a
   temporary file inside the OS temp directory (`$TMPDIR` / `%TEMP%`) and delete that temp file as
   soon as the report is published or declined. **Never** write a draft file inside the user's
   repository (where later commits could accidentally include it).

   Run `prepare` (personal paths, git remote owner/repo, and `.opscrew/server.json` addresses are
   redacted automatically; pass `--private <value>` for any additional private domain, host, or
   name):

   ```bash
   npx opscrew bug-report prepare --input - --account <username> [--reused] [--private <value>] --json
   ```

   `prepare` returns `reviewHash` (the SHA-256 hash of `account`, redacted `title`, and redacted
   `body`) and `approvalText`.

4. **Ask for explicit user approval before publishing:**

   Show the user the exact approval block (`approvalText`):
   - the selected `github.com` posting username (`@<username>`),
   - the public destination (`https://github.com/opscrew-hub/opscrew`, label `bug`),
   - the `reviewHash`,
   - the complete redacted title and body,
   - explicit choices to **Approve and publish**, **Change account**, **Sign in to another GitHub
     account** (`gh auth login --hostname github.com`), or **Decline**.

   If the user edits the report, changes accounts, or signs in to another account, keep the draft,
   refresh `npx opscrew bug-report status --json`, re-run `prepare` for a fresh `reviewHash`, and
   show the updated approval block. If the user declines, delete any temp draft file and create no
   issue.

5. **Recheck identity and publish once (through normal Antigravity permissions):**

   Only after explicit user approval, pass the exact `reviewHash` from step 4 to `publish` (with the
   same draft, `--account`, and `--private` values):

   ```bash
   npx opscrew bug-report publish --input - --account <username> --approve <reviewHash> [--private <value>] --json
   ```

   - `publish` re-prepares the draft and verifies that the recomputed `reviewHash` matches
     `--approve <reviewHash>`. If the draft, `--private` values, or account changed since review
     (`outcome: "changed-since-review"`), it keeps the draft and creates no issue.
   - `publish` switches `gh` only when needed, rechecks the effective `github.com` identity via
     `gh api user --hostname github.com --jq .login` right before submission (catching `GH_TOKEN` /
     `GITHUB_TOKEN` overrides), and restores the user's previously active `gh` account afterwards
     even if publishing fails. On any identity mismatch (`outcome: "identity-mismatch"`), it pauses
     with the draft unposted.
   - If the account cannot apply the `bug` label through `gh` (`outcome: "manual-form-fallback"`),
     give the user the returned `formUrl` (or, if `formUrlTooLong` is true, instruct them to open
     `https://github.com/opscrew-hub/opscrew/issues/new?template=bug-report.yml` and paste the
     redacted body).
   - On success (`outcome: "published"`), OpsCrew saves **only** the `github.com` username in local
     per-user OpsCrew settings (`~/.opscrew/settings.json` / `$OPSCREW_HOME/settings.json`, never
     tokens) and returns the direct link to the created issue. Delete any temp draft file and share
     the issue link with the user.
