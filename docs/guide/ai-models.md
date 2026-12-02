# AI models: Anthropic, OpenAI, Gemini and open models

Most of OpsCrew is deterministic code and needs no model at all (`scan`, `interview`, `design`,
`provision`, `verify`, `secure`, `status`, `logs`, `rollback`, `snapshot`, `rotate`, `destroy`).
Two phases can optionally use a language model:

- **`opscrew analyze`** — the read-only **Analyst** reads your source code to refine the
  plain-English summary, risks and detected settings (`port`, start command, health endpoint).
- **`opscrew adapt`** — the **Code-change** agent makes small edits OpsCrew's deterministic rules
  do not handle on their own (such as adding a health endpoint for frameworks without a built-in
  edit).

Pass `--no-ai` to either command to skip the model completely with zero spend.

OpsCrew runs these phases on one of four runtimes: Anthropic (Claude), OpenAI, Google's Gemini, or
an open model on a server that speaks OpenAI's Chat Completions API (Ollama, vLLM, LM Studio,
llama.cpp). You set the credentials of the one you want; `npx opscrew init` tells you when none is
set.

## Which runtime OpsCrew picks

With `OPSCREW_RUNTIME` unset, OpsCrew uses the first one that is configured, in this order:

1. **Anthropic:** `ANTHROPIC_API_KEY` or `ANTHROPIC_AUTH_TOKEN`, or `CLAUDE_CODE_USE_BEDROCK=1`,
   `CLAUDE_CODE_USE_VERTEX=1` or `CLAUDE_CODE_USE_FOUNDRY=1`.
2. **OpenAI:** `OPENAI_API_KEY`.
3. **Gemini:** `GEMINI_API_KEY` or `GOOGLE_API_KEY`, or `GOOGLE_GENAI_USE_VERTEXAI=true` (or
   `GOOGLE_GENAI_USE_ENTERPRISE=true`) for Vertex AI.
4. **An OpenAI-compatible server:** `OPSCREW_COMPATIBLE_BASE_URL`.

To force one, set `OPSCREW_RUNTIME` to `claude` (or `anthropic`), `openai`, `gemini` or
`openai-compatible`:

```bash
export OPSCREW_RUNTIME=gemini
```

OpsCrew warns about any other value and falls back to the order above. `--no-ai` beats everything:
no runtime runs, whatever keys or `OPSCREW_RUNTIME` are set.

**`GOOGLE_API_KEY` alone turns the AI steps on.** If you set it for another Google API and have no
Anthropic or OpenAI key, `analyze` and `adapt` try Gemini with it. To keep them off, pass `--no-ai`,
or unset `GOOGLE_API_KEY` in the shell you run OpsCrew from.

## Picking a model

Pass `--model <id>` on `opscrew analyze` or `opscrew adapt`, or set `OPSCREW_MODEL=<id>` in your
environment. `--model` takes precedence over `OPSCREW_MODEL`. Each runtime has its own default
models, except an OpenAI-compatible server, where you always name the model.

## Anthropic (Claude)

Set `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`):

```bash
export ANTHROPIC_API_KEY=sk-ant-...
```

You can also route Claude through Amazon Bedrock (`CLAUDE_CODE_USE_BEDROCK=1`), Google Vertex AI
(`CLAUDE_CODE_USE_VERTEX=1`), Microsoft Foundry (`CLAUDE_CODE_USE_FOUNDRY=1`), or an
Anthropic-compatible gateway via `ANTHROPIC_BASE_URL`.

Default Claude models: `claude-haiku-5-5` for `analyze` and `claude-opus-5-5` for `adapt`.

## OpenAI

Set `OPENAI_API_KEY`:

```bash
export OPENAI_API_KEY=sk-...
```

OpsCrew uses OpenAI's Responses API (`store: false`, so repository contents are not persisted on
OpenAI's servers). Default OpenAI models:

- `gpt-6-luna` for `analyze` (read-only Analyst);
- `gpt-6.2-sol` for `adapt` (Code-change agent).

### OpenRouter and other gateways with the Responses API

Point `OPENAI_BASE_URL` at any gateway that supports the OpenAI Responses API (`/responses`), and
pick the model with `OPSCREW_MODEL` or `--model`:

```bash
export OPENAI_API_KEY=sk-or-...
export OPENAI_BASE_URL=https://openrouter.ai/api/v1
export OPSCREW_MODEL=openai/gpt-6-luna
```

For a server that speaks only Chat Completions, such as a local open model, use
[an OpenAI-compatible server](#open-models-on-an-openai-compatible-server) instead.

## Gemini

Default Gemini models: `gemini-3.8-flash` for `analyze` and `gemini-4-hydrogen` for `adapt`.

### With an API key

Create a key in [Google AI Studio](https://aistudio.google.com/) and set `GEMINI_API_KEY`
(`GOOGLE_API_KEY` works too; with both set, OpsCrew uses `GEMINI_API_KEY`):

```bash
export GEMINI_API_KEY=...
```

### With Vertex AI

To use Gemini through your Google Cloud project, switch on Vertex AI and name the project and the
location:

```bash
export GOOGLE_GENAI_USE_VERTEXAI=true
export GOOGLE_CLOUD_PROJECT=my-project
export GOOGLE_CLOUD_LOCATION=us-central1   # or global
gcloud auth application-default login
```

`GOOGLE_GENAI_USE_ENTERPRISE=true` works in place of `GOOGLE_GENAI_USE_VERTEXAI=true`. Vertex AI
signs in with Application Default Credentials: Google's library finds them itself (the
`gcloud auth application-default login` above, or a service account where your code runs), and
OpsCrew never reads or writes the credentials file. With the Vertex AI flag set, OpsCrew uses
Vertex AI even when an API key is set too, and stops with a plain message if the project or the
location is missing.

If Vertex AI refuses a request, check your Application Default Credentials, that
`GOOGLE_CLOUD_PROJECT` and `GOOGLE_CLOUD_LOCATION` are right, and that the account may use the
model in that location.

### Gemini's prices

OpsCrew counts Gemini's cost from its built-in list prices (read 2026-11-28; Vertex AI is counted at
the same prices). It has prices for `gemini-4-carbon`, `gemini-4-argon`, `gemini-4-neon`,
`gemini-4-hydrogen`, `gemini-3.8-flash`, `gemini-3.5-flash-lite`, `gemini-3.1-flash-lite` and
`gemini-3.1-pro-preview`. It refuses any other Gemini model, because it can't keep to the phase's
spending limit without a price.

## Open models on an OpenAI-compatible server

OpsCrew can run both phases on an open model you serve yourself, on your computer or on your own
server, through any server with OpenAI's Chat Completions API and tool calling. Set the server's
address, with its API path (often `/v1`), and always name the model:

```bash
export OPSCREW_COMPATIBLE_BASE_URL=http://localhost:11434/v1
export OPSCREW_MODEL=<model>
```

There is no default open model: without `--model` or `OPSCREW_MODEL`, OpsCrew stops and asks for
one. Pick a model that supports tool calling; your server's documentation says which do.

`OPSCREW_COMPATIBLE_API_KEY` is the server's key, if it needs one. Without it, OpsCrew sends a
placeholder, which local servers ignore. The key is never printed.

### Ollama

```bash
ollama pull <model>
export OPSCREW_COMPATIBLE_BASE_URL=http://localhost:11434/v1
npx opscrew analyze --model <model>
```

### vLLM

Start it with tool calling switched on, using the tool-call parser vLLM's documentation names for
your model:

```bash
vllm serve <model> --enable-auto-tool-choice --tool-call-parser <parser> --api-key <key>
export OPSCREW_COMPATIBLE_BASE_URL=http://localhost:8000/v1
export OPSCREW_COMPATIBLE_API_KEY=<key>
npx opscrew analyze --model <model>
```

### LM Studio

Start LM Studio's local server with the model loaded:

```bash
export OPSCREW_COMPATIBLE_BASE_URL=http://localhost:1234/v1
npx opscrew analyze --model <model>
```

If you turned on its "Require Authentication", set `OPSCREW_COMPATIBLE_API_KEY` to its key.

### llama.cpp

Run `llama-server` with `--jinja`, which its function calling needs:

```bash
llama-server -m <model>.gguf --jinja --port 8080
export OPSCREW_COMPATIBLE_BASE_URL=http://localhost:8080/v1
npx opscrew analyze --model <model>
```

If you start it with `--api-key`, set `OPSCREW_COMPATIBLE_API_KEY` to the same key.

### A server on another machine

OpsCrew sends your code and the tools' results to the address you set. Use `https://` for a server
that isn't on this computer or your private network: with `http://` to such an address, OpsCrew
warns that code and tool results travel unencrypted.

### Edits by a small open model

Small open models can make wrong edits. When `adapt` runs on an OpenAI-compatible server, OpsCrew
warns about it once. Review every change it shows you: each edit still needs the same approval as
on any other model, and nothing is committed without it.

## Cost and spending limits

Every phase's spend is recorded in `.opscrew/costs.jsonl`, and `analyze` and `adapt` print it with
the project's total:

- **A priced model:** `Model cost: $0.0123 for this run; ...`.
- **A local model:** `Model cost: local model, no charge (compute is yours); ...`. A server's
  address counts as local when it is `localhost`, a loopback address or a private network address
  (`10.x`, `172.16`–`172.31`, `192.168.x`, `fc00::/7`), taken from the address as you wrote it. A
  name that points to a private address doesn't count.
- **No known price:** `Model cost: price unknown for this run (the model reported no cost); ...`,
  for example a remote server that reports no cost.

`--max-budget <usd>` sets the phase's spending limit in US dollars. On Anthropic, OpenAI and Gemini
each phase has one even without the flag: $0.5 for `analyze` and $3 for `adapt`. A model OpsCrew has
no price for is refused under a limit; on OpenAI, a gateway that reports the cost in its responses
(`usage.cost`) is the exception.

On an OpenAI-compatible server a phase has no spending limit unless you pass `--max-budget`:

- **A local server** costs $0, so the limit never stops it; a cost the server reports in
  `usage.cost` (a local proxy to a paid API, for example) still counts. A phase still stops at its
  turn limit, and at 2,000,000 tokens when the server reports how many it used, so a looping model
  can't run forever.
- **Any other server** with `--max-budget` set: the phase goes on only while the server's responses
  report their cost (`usage.cost`). The first response without one stops it, before any tool runs,
  and OpsCrew says why.

## Safety

Every runtime enforces the exact same boundary:

- Every tool call (`Read`, `Glob`, `Grep`, `Edit`, `Write`, `Bash`) passes through OpsCrew's tool
  policy and stays inside your project root. Secret files (`.env`, private keys, credentials) are
  denied, and actions that need confirmation ask for your approval first.
- All prompts, tool outputs, logs and audit lines pass through OpsCrew's redactor before leaving
  your machine. Shell commands the agent runs get a sanitized environment: no cloud credentials,
  and no OpenAI, Gemini, Vertex AI or OpenAI-compatible variables. On Claude, the Agent SDK's
  process keeps only what it needs to reach Claude: the Anthropic credentials, or the cloud's when
  you route Claude through one.
- The model's answers are checked before OpsCrew uses them: an answer from the Analyst that doesn't
  fit is dropped, and `analyze` keeps its deterministic result.

On Windows, the `Bash` tool requires Git for Windows (Git Bash) — OpsCrew never falls back to
`cmd.exe` or WSL `bash.exe`. Set `CLAUDE_CODE_GIT_BASH_PATH` if Git Bash is installed outside your
`PATH`.
