import path from "node:path";
import type {
  AgentRuntime,
  ApprovalRequest,
  AuditLog,
  BuiltinTool,
  CommandRunner,
  FetchLike,
  PhaseName,
  PhaseRequest,
  PhaseResult,
  PhaseStopReason,
  RuntimeAvailability,
  RuntimeEvent,
  ToolPolicy,
} from "@opscrew/contracts";
import {
  builtinToolSchemas,
  errorMessage,
  executeBuiltinTool,
  isRecord,
  modelOutputMismatch,
  NodeCommandRunner,
  OpsCrewError,
  PROFILE_TOOLS,
} from "@opscrew/core";
import OpenAI from "openai";
import type {
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionFunctionTool,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { z } from "zod";
import { isLocalUrl } from "./local-url";

const DEFAULT_MAX_TURNS = 40;
const SHOWN_CONTENT = 4000;

/**
 * Tokens (prompt plus completion, summed over the phase's turns) after which a phase stops asking
 * for more turns, when the server reports usage. Bounds a looping model on a free local server.
 */
export const DEFAULT_MAX_TOTAL_TOKENS = 2_000_000;

/** Sent when `OPSCREW_COMPATIBLE_API_KEY` is unset: local servers ignore the key, but the client needs one. */
const PLACEHOLDER_API_KEY = "opscrew-no-key";

const CONFIG_HINT =
  "Set OPSCREW_COMPATIBLE_BASE_URL to your server's address (for example http://localhost:11434/v1 for Ollama), set OPSCREW_COMPATIBLE_API_KEY if it needs a key, and name the model with --model or OPSCREW_MODEL.";

const NO_MODEL_MESSAGE =
  "No model was named for the OpenAI-compatible server, and OpsCrew has no default open model.";
const NO_MODEL_HINT = "Name the model your server runs with --model <name> or OPSCREW_MODEL.";

/**
 * Subset of `client.chat.completions.create` used by the runtime. Injected in unit tests so no
 * network calls happen.
 */
export type ChatCreateFn = (
  params: ChatCompletionCreateParamsNonStreaming,
  options?: { signal?: AbortSignal },
) => Promise<unknown>;

export interface OpenAICompatibleAgentRuntimeOptions {
  /** Decides every tool call (normally `DefaultToolPolicy`). */
  policy: ToolPolicy;
  audit: AuditLog;
  /** Applied to prompts, streamed events, tool results, audit details and final text. */
  redact: (text: string) => string;
  /** Asked when the policy returns `ask`. Without it, such calls are denied. */
  approvals?: { request(request: ApprovalRequest): Promise<{ approved: boolean }> };
  costLedger?: {
    append(entry: { phase: PhaseName; model?: string; costUsd: number }): Promise<void>;
  };
  /** The model named with `--model` or `OPSCREW_MODEL`. There is no default open model. */
  defaultModel?: string;
  /** Parent environment. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Subprocess runner for `Bash` tool calls. Defaults to `NodeCommandRunner`. */
  runner?: CommandRunner;
  /** Custom `fetch` passed to the OpenAI SDK client (for tests or proxies). */
  fetch?: FetchLike;
  /** Direct Chat Completions transport override for deterministic unit tests. */
  chatCreate?: ChatCreateFn;
  /** Host platform override for `Bash` shell resolution (defaults to `process.platform`). */
  platform?: NodeJS.Platform;
  /** File-existence check override for `Bash` shell resolution (defaults to `existsSync`). */
  fileExists?: (filePath: string) => boolean;
  /** Executable lookup override for `Bash` shell resolution (defaults to `findExecutable`). */
  findBin?: (name: string, env: Record<string, string | undefined>) => string | undefined;
}

// =============================================================================================
// Chat Completions response validation (constitution V)
// =============================================================================================

const ToolCallSchema = z.looseObject({
  id: z.string().min(1),
  type: z.literal("function").optional(),
  function: z.looseObject({ name: z.string().min(1), arguments: z.string() }),
});

const ChatResponseSchema = z.looseObject({
  id: z.string().optional(),
  choices: z
    .array(
      z.looseObject({
        finish_reason: z.string().nullable().optional(),
        message: z.looseObject({
          content: z.string().nullable().optional(),
          refusal: z.string().nullable().optional(),
          tool_calls: z.array(ToolCallSchema).nullable().optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .looseObject({
      prompt_tokens: z.number().nullable().optional(),
      completion_tokens: z.number().nullable().optional(),
      total_tokens: z.number().nullable().optional(),
      /** USD cost reported by gateways such as OpenRouter. */
      cost: z.number().nullable().optional(),
    })
    .nullable()
    .optional(),
});

type ChatResponse = z.infer<typeof ChatResponseSchema>;
type ToolCall = z.infer<typeof ToolCallSchema>;

/**
 * `AgentRuntime` for open models behind an OpenAI-compatible Chat Completions server (Ollama,
 * vLLM, LM Studio, llama.cpp, or a gateway) at `OPSCREW_COMPATIBLE_BASE_URL`. Every tool call is
 * executed locally by OpsCrew after `ToolPolicy` and `ApprovalHandler`, with prompts and tool
 * results redacted before they leave the machine. A server on this machine or a private network
 * costs USD 0; any other server is unpriced unless its responses report `usage.cost`.
 */
export class OpenAICompatibleAgentRuntime implements AgentRuntime {
  readonly id = "openai-compatible";
  readonly #options: OpenAICompatibleAgentRuntimeOptions;
  readonly #model: string | undefined;

  constructor(options: OpenAICompatibleAgentRuntimeOptions) {
    this.#options = options;
    const trimmed = options.defaultModel?.trim();
    this.#model = trimmed === "" ? undefined : trimmed;
  }

  /**
   * The model named with `--model` or `OPSCREW_MODEL`.
   * @throws OpsCrewError `RUNTIME_NOT_CONFIGURED` when none was named (there is no default).
   */
  defaultModelFor(_phase: PhaseName): string {
    if (this.#model !== undefined) return this.#model;
    throw new OpsCrewError("RUNTIME_NOT_CONFIGURED", NO_MODEL_MESSAGE, { hint: NO_MODEL_HINT });
  }

  async isConfigured(): Promise<RuntimeAvailability> {
    const url = baseUrlOf(this.#env());
    if (typeof url !== "string") return { ok: true };
    return { ok: false, reason: url, hint: CONFIG_HINT };
  }

  async runPhase<T>(request: PhaseRequest<T>): Promise<PhaseResult<T>> {
    return new CompatiblePhaseRun(this.#options, this.#env(), this.#model, request).run();
  }

  #env(): Record<string, string | undefined> {
    return this.#options.env ?? process.env;
  }
}

/** The parsed `OPSCREW_COMPATIBLE_BASE_URL`, or a plain-English reason it can't be used. */
function baseUrlOf(env: Record<string, string | undefined>): URL | string {
  const raw = (env.OPSCREW_COMPATIBLE_BASE_URL ?? "").trim();
  if (raw === "") {
    return "No OpenAI-compatible server was named (OPSCREW_COMPATIBLE_BASE_URL is not set), so OpsCrew cannot run its AI agents on it.";
  }
  const url = URL.canParse(raw) ? new URL(raw) : undefined;
  if (url === undefined || (url.protocol !== "http:" && url.protocol !== "https:")) {
    return "OPSCREW_COMPATIBLE_BASE_URL is not an http:// or https:// address.";
  }
  return url;
}

class CompatiblePhaseRun<T> {
  readonly #model: string;
  #sessionId: string | undefined;
  #lastText = "";
  #costUsd = 0;
  #tokens = 0;
  #turns = 0;

  constructor(
    private readonly options: OpenAICompatibleAgentRuntimeOptions,
    private readonly env: Record<string, string | undefined>,
    defaultModel: string | undefined,
    private readonly request: PhaseRequest<T>,
  ) {
    this.#model = request.model?.trim() || defaultModel || "";
  }

  async run(): Promise<PhaseResult<T>> {
    if (this.#isAborted()) return this.#finish(this.#aborted());
    if (this.#model === "")
      return this.#finish(this.#failed(`${NO_MODEL_MESSAGE} ${NO_MODEL_HINT}`));
    const url = baseUrlOf(this.env);
    if (typeof url === "string") return this.#finish(this.#failed(`${url} ${CONFIG_HINT}`));

    const local = isLocalUrl(url);
    if (url.protocol === "http:" && !local) {
      this.#emit({
        kind: "status",
        message: `Warning: OPSCREW_COMPATIBLE_BASE_URL uses http:// to ${url.host}, which is not on this machine or a private network, so code and tool results travel unencrypted. Use an https:// address.`,
      });
    }
    this.#emit({ kind: "status", message: `Agent session started (${this.#model}).` });

    const result = await this.#loop(url, local);
    if (this.#turns > 0) {
      await this.options.costLedger?.append({
        phase: this.request.phase,
        model: this.#model,
        costUsd: this.#costUsd,
      });
    }
    return this.#finish(result);
  }

  async #loop(url: URL, local: boolean): Promise<PhaseResult<T>> {
    const { request } = this;
    const create = this.options.chatCreate ?? this.#clientTransport(url);
    const builtins = (PROFILE_TOOLS[request.profile] ?? []).filter(
      (name) => request.builtinTools === undefined || request.builtinTools.includes(name),
    );
    const enabled = new Set<string>(builtins);
    const tools = builtinToolSchemas(builtins).map(
      (schema): ChatCompletionFunctionTool => ({
        type: "function",
        function: {
          name: schema.name,
          description: schema.description,
          parameters: schema.parameters,
        },
      }),
    );
    const messages: ChatCompletionMessageParam[] = [
      { role: "system", content: this.#redact(request.systemPrompt) },
      { role: "user", content: this.#redact(request.prompt) },
    ];
    const maxTurns = request.maxTurns ?? DEFAULT_MAX_TURNS;
    const runner = this.options.runner ?? new NodeCommandRunner();

    while (true) {
      if (this.#isAborted()) return this.#aborted();

      let raw: unknown;
      try {
        raw = await create(
          this.#params(messages, tools),
          request.signal === undefined ? undefined : { signal: request.signal },
        );
      } catch (error) {
        if (this.#isAborted() || isAbortError(error)) return this.#aborted();
        return this.#failed(this.#apiError(error, url));
      }

      const validated = ChatResponseSchema.safeParse(raw);
      if (!validated.success) {
        return this.#failed(
          `The model server returned an unexpected response format (${validated.error.issues[0]?.message ?? "invalid payload"}).`,
        );
      }
      const response = validated.data;
      if (response.id !== undefined) this.#sessionId ??= response.id;
      this.#turns += 1;
      this.#countUsage(response);

      const cost = response.usage?.cost;
      const reportedCost = typeof cost === "number" && Number.isFinite(cost) && cost >= 0;
      if (!local) {
        if (reportedCost) this.#costUsd += cost;
        else if (request.maxBudgetUsd !== undefined) return this.#failed(unpricedMessage(url));
      }

      // biome-ignore lint/style/noNonNullAssertion: the schema requires one choice.
      const choice = response.choices[0]!;
      const message = choice.message;
      if (
        (typeof message.refusal === "string" && message.refusal.trim() !== "") ||
        choice.finish_reason === "content_filter"
      ) {
        return this.#result(
          "refused",
          this.#errorText("refused", message.refusal ?? "blocked by content filter"),
        );
      }

      const text = message.content ?? "";
      if (text.trim() !== "") {
        this.#lastText = text;
        this.#emit({ kind: "assistant-text", message: text });
      }
      const calls = message.tool_calls ?? [];

      if (
        request.maxBudgetUsd !== undefined &&
        (this.#costUsd > request.maxBudgetUsd ||
          (calls.length > 0 && this.#costUsd >= request.maxBudgetUsd))
      ) {
        return this.#result("budget_exceeded", this.#errorText("budget_exceeded"));
      }
      if (calls.length === 0) return this.#finalizeAnswer(text);
      if (this.#turns >= maxTurns) return this.#result("max_turns", this.#errorText("max_turns"));
      if (this.#tokens >= DEFAULT_MAX_TOTAL_TOKENS) {
        return this.#result(
          "budget_exceeded",
          `The ${request.phase} phase stopped after using its limit of ${DEFAULT_MAX_TOTAL_TOKENS.toLocaleString("en-US")} tokens. Try again with a narrower request.`,
        );
      }

      messages.push({
        role: "assistant",
        content: text === "" ? null : this.#redact(text),
        tool_calls: calls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.function.name, arguments: this.#redact(call.function.arguments) },
        })),
      });
      for (const call of calls) {
        if (this.#isAborted()) return this.#aborted();
        const content = await this.#handleToolCall(call, enabled, runner);
        messages.push({ role: "tool", tool_call_id: call.id, content });
      }
    }
  }

  #countUsage(response: ChatResponse): void {
    const usage = response.usage;
    if (usage === undefined || usage === null) return;
    const total = usage.total_tokens ?? (usage.prompt_tokens ?? 0) + (usage.completion_tokens ?? 0);
    if (Number.isFinite(total) && total > 0) this.#tokens += total;
  }

  #clientTransport(url: URL): ChatCreateFn {
    const apiKey = (this.env.OPSCREW_COMPATIBLE_API_KEY ?? "").trim() || PLACEHOLDER_API_KEY;
    const client = new OpenAI({
      apiKey,
      baseURL: url.toString(),
      // Never send the user's OpenAI organization or project ids to another server.
      organization: null,
      project: null,
      adminAPIKey: null,
      ...(this.options.fetch === undefined
        ? {}
        : { fetch: this.options.fetch as unknown as typeof globalThis.fetch }),
      maxRetries: 2,
    });
    return (params, options) =>
      client.chat.completions.create(
        params,
        options?.signal === undefined ? undefined : { signal: options.signal },
      );
  }

  #params(
    messages: ChatCompletionMessageParam[],
    tools: ChatCompletionFunctionTool[],
  ): ChatCompletionCreateParamsNonStreaming {
    const { output } = this.request;
    const params: ChatCompletionCreateParamsNonStreaming = { model: this.#model, messages };
    if (tools.length > 0) params.tools = tools;
    if (output !== undefined) {
      params.response_format = {
        type: "json_schema",
        json_schema: {
          name: sanitizeSchemaName(output.name),
          ...(output.description === undefined ? {} : { description: output.description }),
          schema: z.toJSONSchema(output.schema, { target: "draft-07" }) as Record<string, unknown>,
          strict: false,
        },
      };
    }
    return params;
  }

  async #handleToolCall(
    call: ToolCall,
    enabledTools: ReadonlySet<string>,
    runner: CommandRunner,
  ): Promise<string> {
    const toolName = call.function.name;
    let input: unknown;
    try {
      input = call.function.arguments.trim() === "" ? {} : JSON.parse(call.function.arguments);
    } catch {
      return this.#deny(
        toolName,
        undefined,
        "deny",
        `Invalid JSON arguments for tool \`${toolName}\`.`,
      );
    }
    if (!isRecord(input)) {
      return this.#deny(
        toolName,
        undefined,
        "deny",
        `Tool \`${toolName}\` requires a JSON object of arguments.`,
      );
    }

    const target = describeInput(toolName, input);
    if (!enabledTools.has(toolName)) {
      return this.#deny(
        toolName,
        target,
        "deny",
        `${toolName} is not enabled for this phase (${this.request.profile} profile).`,
      );
    }

    const decision = this.options.policy.evaluate({
      tool: toolName,
      input,
      phase: this.request.phase,
      profile: this.request.profile,
      projectRoot: this.request.projectRoot,
    });

    let auditDecision: "allow" | "approved" = "allow";
    if (decision.decision === "deny") {
      return this.#deny(toolName, target, "deny", decision.reason);
    }
    if (decision.decision === "ask") {
      const approvals = this.options.approvals;
      if (approvals === undefined) {
        return this.#deny(
          toolName,
          target,
          "deny",
          `${decision.reason} No one is available to approve it in this run, so it was denied.`,
        );
      }
      let details = this.#redact(
        [target ? `${toolName}: ${target}` : toolName, decision.reason].join("\n"),
      );
      const content = actionsFileContent(toolName, input, this.request.projectRoot);
      if (content !== undefined) {
        const shown = this.#redact(content);
        const left = shown.length - SHOWN_CONTENT;
        details += `\n\nThe new content:\n${shown.slice(0, SHOWN_CONTENT)}`;
        if (left > 0) details += `\n… ${left} more characters not shown`;
      }
      let approved = false;
      try {
        const answer = await approvals.request({
          kind: "tool-call",
          title: `Allow the ${this.request.phase} agent to use ${toolName}?`,
          details,
        });
        approved = answer.approved === true;
      } catch {
        approved = false;
      }
      if (!approved) {
        return this.#deny(
          toolName,
          target,
          "refused",
          `${decision.reason} The request was not approved.`,
        );
      }
      auditDecision = "approved";
    }

    this.#emit({
      kind: "tool-call",
      tool: toolName,
      message: target ? `${toolName}: ${target}` : toolName,
    });
    const exec = await executeBuiltinTool(toolName as BuiltinTool, input, {
      projectRoot: this.request.projectRoot,
      env: this.env,
      runner,
      ...(this.request.signal === undefined ? {} : { signal: this.request.signal }),
      ...(this.options.platform === undefined ? {} : { platform: this.options.platform }),
      ...(this.options.fileExists === undefined ? {} : { fileExists: this.options.fileExists }),
      ...(this.options.findBin === undefined ? {} : { findBin: this.options.findBin }),
    });
    try {
      await this.options.audit.append({
        kind: "tool-call",
        actor: "agent",
        ...this.#toolFields(toolName, target),
        decision: auditDecision,
        ...(exec.ok ? {} : { detail: this.#redact(`failed: ${shorten(exec.output)}`) }),
      });
    } catch {
      // A failed audit write must not break the agent loop after the tool already ran.
    }
    this.#emit({
      kind: "tool-result",
      tool: toolName,
      message: exec.ok ? `${toolName} finished` : `${toolName} failed`,
    });
    // Constitution IV: redact every tool output before it is sent back to the model.
    return this.#redact(exec.output);
  }

  /** Audits and reports a denied call; returns the text the model gets back. */
  async #deny(
    tool: string,
    target: string | undefined,
    decision: "deny" | "refused",
    rawReason: string,
  ): Promise<string> {
    const reason = this.#redact(rawReason);
    try {
      await this.options.audit.append({
        kind: "tool-denied",
        actor: "opscrew",
        ...this.#toolFields(tool, target),
        decision,
        detail: reason,
      });
    } catch {
      // The denial still stands if the audit write fails.
    }
    this.#emit({ kind: "tool-denied", tool, message: `${tool} denied: ${reason}` });
    return `Tool call denied: ${reason}`;
  }

  #toolFields(tool: string, target: string | undefined) {
    return {
      action: tool,
      phase: this.request.phase,
      ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
      ...(target === undefined ? {} : { target: shorten(this.#redact(target)) }),
    };
  }

  #finalizeAnswer(text: string): PhaseResult<T> {
    const base = this.#baseResult(this.#redact(text));
    const { output } = this.request;
    if (output === undefined) return { ...base, ok: true, stopReason: "completed" };
    const parsed = output.schema.safeParse(parseJson(text));
    if (!parsed.success) {
      return {
        ...base,
        stopReason: "invalid_output",
        error: this.#redact(modelOutputMismatch(output.name, parsed.error)),
      };
    }
    return { ...base, ok: true, stopReason: "completed", output: parsed.data };
  }

  #apiError(error: unknown, url: URL): string {
    const status = isRecord(error) && typeof error.status === "number" ? error.status : undefined;
    if (status === 401 || status === 403) {
      return `The server at ${url.origin} refused the request (HTTP ${status}). Set OPSCREW_COMPATIBLE_API_KEY to the key it expects, then try again.`;
    }
    if (status === 404) {
      return `The server at ${url.origin} answered HTTP 404. Check that it serves model "${this.#model}" and that OPSCREW_COMPATIBLE_BASE_URL includes its API path (often /v1).`;
    }
    if (error instanceof Error && error.name === "APIConnectionError") {
      return `OpsCrew could not reach the server at ${url.origin}. Check that it is running and that OPSCREW_COMPATIBLE_BASE_URL is right.`;
    }
    return `The model server failed: ${errorMessage(error)}`;
  }

  #errorText(stopReason: PhaseStopReason, detail?: string): string {
    const { request } = this;
    switch (stopReason) {
      case "max_turns":
        return `The ${request.phase} phase stopped after reaching its limit of ${request.maxTurns ?? DEFAULT_MAX_TURNS} turns. Try again with a higher limit or a narrower request.`;
      case "budget_exceeded":
        return `The ${request.phase} phase stopped because it reached its spending limit${request.maxBudgetUsd === undefined ? "" : ` of $${request.maxBudgetUsd}`}. Raise the budget to continue.`;
      case "refused":
        return `The model declined to complete the ${request.phase} phase: ${detail}`;
      case "aborted":
        return `The ${request.phase} phase was cancelled.`;
      default:
        return detail ?? "The model server stopped because of an error.";
    }
  }

  #baseResult(text: string): PhaseResult<T> {
    return {
      ok: false,
      stopReason: "error",
      text,
      costUsd: this.#costUsd,
      turns: this.#turns,
      model: this.#model,
      ...(this.#sessionId === undefined ? {} : { sessionId: this.#sessionId }),
    };
  }

  #result(stopReason: PhaseStopReason, error: string): PhaseResult<T> {
    return {
      ...this.#baseResult(this.#redact(this.#lastText)),
      stopReason,
      error: this.#redact(error),
    };
  }

  #aborted(): PhaseResult<T> {
    return this.#result("aborted", this.#errorText("aborted"));
  }

  #failed(message: string): PhaseResult<T> {
    return this.#result("error", message);
  }

  async #finish(result: PhaseResult<T>): Promise<PhaseResult<T>> {
    try {
      await this.options.audit.append({
        kind: "phase",
        actor: "agent",
        action: this.request.phase,
        phase: this.request.phase,
        ...(result.sessionId === undefined ? {} : { sessionId: result.sessionId }),
        detail: `${result.stopReason}; ${result.turns} turns; $${result.costUsd.toFixed(4)}`,
      });
    } catch {
      // The phase result matters more than its summary line in the audit log.
    }
    this.#emit({ kind: "status", message: `Phase ${this.request.phase}: ${result.stopReason}.` });
    return result;
  }

  #emit(event: RuntimeEvent): void {
    const handler = this.request.onEvent;
    if (handler === undefined) return;
    try {
      handler({ ...event, message: shorten(this.#redact(event.message), 500) });
    } catch {
      // A failing progress listener must not break the agent loop.
    }
  }

  #redact(text: string): string {
    return this.options.redact(text);
  }

  #isAborted(): boolean {
    return this.request.signal?.aborted === true;
  }
}

function unpricedMessage(url: URL): string {
  return `OpsCrew has no price for models at ${url.host} and the server did not report a cost (usage.cost), so it cannot keep to the spending limit. Run without a spending limit, or use a server that reports usage.cost.`;
}

function sanitizeSchemaName(name: string): string {
  const cleaned = name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return cleaned === "" ? "phase_output" : cleaned;
}

function describeInput(tool: string, input: Record<string, unknown>): string | undefined {
  const pick = (key: string) =>
    typeof input[key] === "string" ? (input[key] as string) : undefined;
  return tool === "Bash" ? pick("command") : (pick("file_path") ?? pick("pattern") ?? pick("path"));
}

/** The new content of a GitHub Actions file the call writes, shown in its approval request. */
function actionsFileContent(
  tool: string,
  input: Record<string, unknown>,
  root: string,
): string | undefined {
  if (typeof input.file_path !== "string") return undefined;
  const segments = path
    .relative(root, path.resolve(root, input.file_path))
    .toLowerCase()
    .split(/[\\/]+/);
  const base = segments.at(-1);
  if (segments[0] !== ".github" && base !== "action.yml" && base !== "action.yaml") {
    return undefined;
  }
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  if (tool === "Write") return text(input.content);
  if (tool === "Edit") return text(input.new_string);
  return undefined;
}

function shorten(text: string, max = 300): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(trimmed);
  try {
    return JSON.parse(fenced?.[1] ?? trimmed);
  } catch {
    return undefined;
  }
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "APIUserAbortError";
}
