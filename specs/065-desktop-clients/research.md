# 065 OpsCrew in the AI apps' desktop and editor versions: research

Status: first notes, gathered 2026-12-02 before the feature starts. Each entry was checked live on
that date against an MCP server, or read in the vendor's documentation that day. When 065 starts,
check each one again against the official page named, and add the sources.

## Live checks (2026-12-02)

- **Claude Code 2.1.316 (CLI):** a per-run config works:
  `claude -p --mcp-config <file> --strict-mcp-config`, with built-in tools off and only the MCP
  tools allowed. It leaves the user's own `claude mcp` settings untouched.
- **Codex CLI 0.171 (shipped inside the ChatGPT/Codex desktop app):**
  - Where the binary is: on Windows the app's copy is under
    `%LOCALAPPDATA%\OpenAI\Codex\bin\<hash>\codex.exe`, not on `PATH`.
  - The CLI, the desktop app and the VS Code extension share `~/.codex/config.toml`.
  - A per-run server works:
    `codex exec --ignore-user-config --ephemeral -s read-only -c mcp_servers.<name>.url=… -c mcp_servers.<name>.bearer_token_env_var=<VAR>`.
- **Environment variables in GUI apps:** an app started from the desktop doesn't see a shell
  session's variables, so a token it needs must be a user-level variable. On Windows that is
  plain text in `HKCU\Environment`, readable by every process of the user.
- **Antigravity CLI `agy` 1.5.22:** it reads a workspace `.agents/mcp_config.json`. A run in an
  empty temporary workspace leaves the global config untouched.
- **Antigravity's VS Code extension 1.13.0 (`google.google-antigravity`):**
  - **No workspace file:** unlike `agy`, it does not read a workspace `.agents/mcp_config.json`.
  - **Where it does read:** only the global `~/.gemini/config/mcp_config.json`, or a plugin
    folder (`<workspace>/.agents/plugins/<name>/` or `~/.gemini/config/plugins/<name>/`) that holds
    both `plugin.json` and `mcp_config.json`.
  - **Format that worked:**
    `{"mcpServers":{"<name>":{"serverUrl":"https://<host>/mcp","headers":{"Authorization":"Bearer <token>"}}}}`.
  - **After a change:** reload the window.
  - **Prompts:** name the server and its tools in the prompt, or the agent looks for a marketplace
    plugin instead.
- **Antigravity IDE (standalone):** the same global path, `~/.gemini/config/mcp_config.json`, per
  its current docs. `~/.gemini/antigravity/mcp_config.json` looks outdated.

## From vendor docs (read 2026-12-02)

- **Claude Desktop:**
  - **Its config file** (`claude_desktop_config.json`) takes local (stdio) servers only. OpsCrew's
    server is local, so that is enough for the tools.
  - **A Desktop Extension (`.mcpb`)** keeps a "sensitive" setting in the macOS Keychain or
    DPAPI-encrypted on Windows. Its defaults expand only `${HOME}`, `${DESKTOP}` and
    `${DOCUMENTS}`.
  - **The bundle itself:** build it reproducibly from pinned source, and audit its dependencies.
  - **Still open:** whether Claude Desktop shows MCP elicitation (OpsCrew's approval dialogs).
    Check it live first; without them, the changing tools stay in the terminal there.
- **claude.ai custom connectors:**
  - **The header:** they accept a fixed `authorization: Bearer …` header, as a beta limited to
    some organisations.
  - **Who holds the token:** on Team and Enterprise plans the Owner's header is shared by every
    member, and Anthropic stores and uses the token from its servers.
  - **What it means here:** OpsCrew's server runs on the user's machine, so this applies only if a
    hosted server is ever offered.
