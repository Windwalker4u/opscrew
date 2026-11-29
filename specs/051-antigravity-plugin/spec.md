# Specification: Google Antigravity Plugin (051)

## Goal

Ship an official Google Antigravity plugin alongside OpsCrew's Claude Code and Codex plugins, sharing the single copy of `plugin/skills/` and the deterministic `opscrew mcp` server, with validator coverage, lockstep unit tests, `opscrew mcp install|uninstall --client antigravity` support, and user documentation.

## Requirements

1. **Manifest & assets (`plugin/.antigravity-plugin/plugin.json`, `plugin/assets/logo.png`):**
   - Strictly conform to `https://antigravity.google/schemas/v1/plugin.json` (`additionalProperties: false`).
   - Share `name`, `version`, `description`, and `skills: "./skills/"` in exact lockstep with `plugin/.claude-plugin/plugin.json` and `plugin/.codex-plugin/plugin.json`.
   - Bundle a square 512×512 PNG logo at `plugin/assets/logo.png` and include 3 concise `suggestedPrompts`.
2. **Plugin MCP server config (`plugin/mcp_config.json`):**
   - Define only `mcpServers.opscrew` using `npx -y opscrew@<version> mcp` (exact release pin, no `@latest`) and `timeoutSeconds: 1800`.
   - Contain zero token values and no mandatory `variables` prompts so read-only tools work immediately on install.
3. **Validator & unit tests (`plugin/validate.mjs`, `packages/cli/src/mcp-clients/antigravity-plugin.test.ts`):**
   - Extend `plugin/validate.mjs` to validate the Antigravity manifest, logo asset, `mcp_config.json`, and lockstep versions/skills across Claude Code, Codex, Antigravity, and Gemini CLI.
   - Add Vitest regressions covering lockstep alignment, schema compliance, token-leak detection, drift detection, and guide parity.
4. **CLI install/uninstall (`opscrew mcp install|uninstall --client antigravity`):**
   - Detect Antigravity via `~/.gemini/config` or `~/.gemini/antigravity`.
   - Manage `mcpServers.opscrew` in `~/.gemini/config/mcp_config.json` with atomic writes and `.opscrew-backup` preservation, writing no secrets.
5. **Documentation:**
   - Add `docs/guide/antigravity-plugin.md`, link it from `docs/guide/index.md`, `docs/guide/mcp-clients.md`, `plugin/README.md`, `README.md`, and update `docs/releasing.md` step 6.
