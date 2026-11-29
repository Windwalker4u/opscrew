# Plan: Google Antigravity Plugin (051)

## Design Decisions

1. **Multi-tool manifest placement (`plugin/.antigravity-plugin/plugin.json`):** Per Antigravity's official Build Plugins specification, `.antigravity-plugin/plugin.json` coexists with `.claude-plugin/plugin.json` and `.codex-plugin/plugin.json` in `plugin/` while sharing the single `plugin/skills/` directory.
2. **Bundled logo at `plugin/assets/logo.png`:** Copied from `plugin/.claude-plugin/icon.png` (512×512 PNG) so Antigravity Marketplace packaging (which excludes `.claude-plugin/`) keeps the icon intact.
3. **No `variables` in `plugin/mcp_config.json`:** OpsCrew's cloud/DNS/hosting tokens are optional and provider-dependent, and read-only scanning/design need none. Relying on Antigravity's stdio environment inheritance keeps the plugin enabled immediately on install and keeps secrets out of config files.
4. **30-minute timeout (`timeoutSeconds: 1800`):** Prevents Antigravity's default 180 s tool-call timeout from terminating long-running `opscrew_apply` / Terraform provisioning calls.
5. **CLI `--client antigravity`:** Reuses `jsonApp` in `packages/cli/src/mcp-clients/apps.ts` to manage `~/.gemini/config/mcp_config.json` with the exact same `antigravityEntry(version)` object as `plugin/mcp_config.json`.

## Verification Plan

- `node plugin/validate.mjs` (validates Claude Code, Codex, Antigravity, and Gemini CLI in lockstep).
- `node --test scripts/gemini-extension.test.mjs`.
- `pnpm --filter opscrew exec vitest run src/mcp-clients/ src/commands/mcp.test.ts`.
- `pnpm exec biome check` on all touched TS/JS/JSON files.
- `pnpm turbo run typecheck --filter=opscrew` and `pnpm --filter opscrew build`.
