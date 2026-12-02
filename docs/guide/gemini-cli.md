# OpsCrew in Gemini CLI: the extension

The OpsCrew extension lets you run OpsCrew from Google's
[Gemini CLI](https://github.com/google-gemini/gemini-cli): the security scan, the interview, the
design with real prices, the code changes and the deploy. Gemini does the reasoning and talks to
you. OpsCrew's MCP server supplies safe, deterministic tools and never calls a model itself, so the
extension needs no extra API key.

The extension has the same skills and the same tools as [the Claude Code plugin](claude-code-plugin.md).
Every change still waits for your approval of its exact plan.

## Install

```bash
gemini extensions install https://github.com/opscrew-hub/opscrew --ref v<version>
```

Replace `<version>` with an OpsCrew release, for example the one `npm view opscrew version` prints.
Gemini CLI downloads that release's extension archive, `opscrew-gemini-extension.tar.gz`, which
holds the extension's manifest (`gemini-extension.json`) and OpsCrew's skills. Then restart Gemini
CLI.

You need [Node.js](https://nodejs.org/) 22 or newer and npm on your `PATH`. The extension starts
OpsCrew's MCP server with npx, at the release you installed:

```bash
npx -y opscrew@<version> mcp
```

The first start downloads OpsCrew (about 37 MB) and takes longer than the next ones. Without
Node.js, Gemini CLI can't start the server and shows none of OpsCrew's tools: install Node.js, then
restart Gemini CLI.

## Upgrade and remove

- **Upgrade:** the extension is pinned to the release you installed. Remove it, then install the
  new release with its own `--ref v<version>`, and restart Gemini CLI.
- **Remove:** `gemini extensions uninstall opscrew`.

## The skills

| Skill | What it does |
|---|---|
| `opscrew-deploy` | The whole flow: scan, analyze, interview, design, prepare the code, provision and verify |
| `opscrew-scan` | The free security scan, with guided fixes |
| `opscrew-adapt` | Prepares the app's code for its deployment |
| `opscrew-troubleshoot` | Finds out why the app is failing or slow, and what it uses: its status, figures, alerts and logs, and [advice](advise.md) on what to change, read-only |
| `opscrew-snapshots` | Which snapshots of the app's data exist, read-only; taking, restoring and deleting them stay in your terminal |
| `opscrew-rotate` | Which credentials OpsCrew made and how old each is, read-only; rotating one stays in your terminal |

Ask for what you want, for example "deploy my app" or "is my app secure?", and Gemini picks the
skill that fits.

## Your tokens

OpsCrew's server reads your tokens (`HCLOUD_TOKEN`, `CLOUDFLARE_API_TOKEN`, `GITHUB_TOKEN` and the
others the guide's pages name) from the environment Gemini CLI starts it in.

- **Where to set them:** in the shell you start Gemini CLI from.
- **If a tool says a token is missing,** run that step in your terminal (`npx opscrew provision`,
  for example), where the tokens are set.
- **Never write a token** into Gemini CLI's settings, and never paste one into the chat.

## How approvals work

- A tool that changes something shows its plan, its hash and what it costs in a dialog that only
  you can answer; Gemini can't approve it for you. Destroying plans need you to type the
  resource's name.
- Where no dialog can be shown, nothing changes: the tool stops and names the command to run in
  your terminal.
- Your app's secrets never pass through the chat: you enter them in your own terminal
  (`npx opscrew provision`).
- Removing an app (`npx opscrew destroy`) stays in your terminal.

See [how approvals work](claude-code-plugin.md#how-approvals-work) for the details.

## Antigravity

OpsCrew has no plugin for Antigravity. Add OpsCrew's MCP server to Antigravity's MCP settings by
hand: a server named `opscrew` that runs

```bash
npx -y opscrew@<version> mcp
```

with `<version>` an OpsCrew release. Where the settings take the common `mcpServers` JSON, the entry
is the one for Claude Desktop and Cursor in
[Adding the entry by hand](mcp-clients.md#adding-the-entry-by-hand). Antigravity then has OpsCrew's
tools, but not the skills: the server tells the model the order of the tools itself. Your tokens
reach the server as described in [OpsCrew in other AI apps](mcp-clients.md#your-tokens).

## Data and privacy

The MCP server runs on your computer, sends nothing to OpsCrew and has no telemetry. It talks only
to the services your steps need, with your own tokens: see
[Data and the services it talks to](https://github.com/opscrew-hub/opscrew/tree/main/plugin#data-and-the-services-it-talks-to)
in the plugin's README, and OpsCrew's [privacy policy](https://opscrew.dev/privacy/).

## From the chat or from the terminal

Both work on the same files in your repository, so you can switch at any point: answer the
interview in a terminal with `npx opscrew interview` (it keeps addresses you type out of the chat),
then continue in Gemini CLI, or the other way round.

This extension is about using OpsCrew's tools from Gemini CLI. To run OpsCrew's own AI steps
(`analyze` and `adapt`) on Gemini, see [AI models](ai-models.md#gemini).
