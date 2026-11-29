# Tasks: Google Antigravity Plugin (051)

- [x] T5101 Research official Antigravity plugin manifest, `mcp_config.json`, timeouts, env inheritance, and CLI validation (`specs/051-antigravity-plugin/research.md`).
- [x] T5102 Create `plugin/.antigravity-plugin/plugin.json`, `plugin/assets/logo.png`, and `plugin/mcp_config.json` pinned to the current plugin version.
- [x] T5103 Extend `plugin/validate.mjs` to validate the Antigravity manifest, logo, `mcp_config.json`, and lockstep versions across all plugin targets.
- [x] T5104 Add `antigravity` client support to `opscrew mcp install` / `uninstall` (`types.ts`, `entry.ts`, `apps.ts`, `commands/mcp.ts`).
- [x] T5105 Add unit tests (`antigravity-plugin.test.ts`) and extend `run.test.ts` and `mcp.test.ts` for Antigravity install/uninstall.
- [x] T5106 Write `docs/guide/antigravity-plugin.md` and update `docs/guide/index.md`, `docs/guide/mcp-clients.md`, `docs/releasing.md`, `plugin/README.md`, and `README.md`.
- [x] T5107 Verify with `node plugin/validate.mjs`, Biome, Vitest, typecheck, and CLI build.
