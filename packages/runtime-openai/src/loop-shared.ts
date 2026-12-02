import path from "node:path";
import type {
  ApprovalRequest,
  AuditLog,
  BuiltinTool,
  CommandRunner,
  PhaseOutputSpec,
  PhaseRequest,
  PhaseResult,
  PhaseStopReason,
  RuntimeEvent,
  ToolPolicy,
} from "@opscrew/contracts";
import { executeBuiltinTool, isRecord, modelOutputMismatch, PROFILE_TOOLS } from "@opscrew/core";
import { z } from "zod";

export const DEFAULT_MAX_TURNS = 40;
const SHOWN_CONTENT = 4000;

/** The options both agent loops (Responses and Chat Completions) use the same way. */
export interface LoopOptions {
  policy: ToolPolicy;
  audit: AuditLog;
  redact: (text: string) => string;
  approvals?: { request(request: ApprovalRequest): Promise<{ approved: boolean }> };
  platform?: NodeJS.Platform;
  fileExists?: (filePath: string) => boolean;
  findBin?: (name: string, env: Record<string, string | undefined>) => string | undefined;
}

/**
 * One phase of an agent loop: the tool calls through `ToolPolicy` and `ApprovalHandler`, the
 * audit entries, the redaction and the results. Each wire format extends it with its own loop.
 */
export abstract class PhaseRun<T> {
  protected sessionId: string | undefined;
  protected lastText = "";
  protected costUsd = 0;
  protected turns = 0;

  constructor(
    private readonly loop: LoopOptions,
    protected readonly env: Record<string, string | undefined>,
    protected readonly request: PhaseRequest<T>,
    protected model: string,
  ) {}

  /** The profile's built-in tools, narrowed to `request.builtinTools` when given. */
  protected enabledBuiltins(): BuiltinTool[] {
    const { request } = this;
    return (PROFILE_TOOLS[request.profile] ?? []).filter(
      (name) => request.builtinTools === undefined || request.builtinTools.includes(name),
    );
  }

  /** Whether the spend so far ends the phase (with tool calls pending, reaching it is enough). */
  protected overBudget(toolCallsPending: boolean): boolean {
    const limit = this.request.maxBudgetUsd;
    return (
      limit !== undefined && (this.costUsd > limit || (toolCallsPending && this.costUsd >= limit))
    );
  }

  /** Decides, runs and audits one tool call; returns the redacted text the model gets back. */
  protected async handleToolCall(
    toolName: string,
    rawArguments: string,
    enabledTools: ReadonlySet<string>,
    runner: CommandRunner,
  ): Promise<string> {
    let input: unknown;
    try {
      input = rawArguments.trim() === "" ? {} : JSON.parse(rawArguments);
    } catch {
      return this.deny(
        toolName,
        undefined,
        "deny",
        `Invalid JSON arguments for tool \`${toolName}\`.`,
      );
    }
    if (!isRecord(input)) {
      return this.deny(
        toolName,
        undefined,
        "deny",
        `Tool \`${toolName}\` requires a JSON object of arguments.`,
      );
    }

    const target = describeInput(toolName, input);
    if (!enabledTools.has(toolName)) {
      return this.deny(
        toolName,
        target,
        "deny",
        `${toolName} is not enabled for this phase (${this.request.profile} profile).`,
      );
    }

    const decision = this.loop.policy.evaluate({
      tool: toolName,
      input,
      phase: this.request.phase,
      profile: this.request.profile,
      projectRoot: this.request.projectRoot,
    });

    let auditDecision: "allow" | "approved" = "allow";
    if (decision.decision === "deny") {
      return this.deny(toolName, target, "deny", decision.reason);
    }
    if (decision.decision === "ask") {
      const approvals = this.loop.approvals;
      if (approvals === undefined) {
        return this.deny(
          toolName,
          target,
          "deny",
          `${decision.reason} No one is available to approve it in this run, so it was denied.`,
        );
      }
      let details = this.redact(
        [target ? `${toolName}: ${target}` : toolName, decision.reason].join("\n"),
      );
      const content = actionsFileContent(toolName, input, this.request.projectRoot);
      if (content !== undefined) {
        const shown = this.redact(content);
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
        return this.deny(
          toolName,
          target,
          "refused",
          `${decision.reason} The request was not approved.`,
        );
      }
      auditDecision = "approved";
    }

    this.emit({
      kind: "tool-call",
      tool: toolName,
      message: target ? `${toolName}: ${target}` : toolName,
    });
    const exec = await executeBuiltinTool(toolName as BuiltinTool, input, {
      projectRoot: this.request.projectRoot,
      env: this.env,
      runner,
      ...(this.request.signal === undefined ? {} : { signal: this.request.signal }),
      ...(this.loop.platform === undefined ? {} : { platform: this.loop.platform }),
      ...(this.loop.fileExists === undefined ? {} : { fileExists: this.loop.fileExists }),
      ...(this.loop.findBin === undefined ? {} : { findBin: this.loop.findBin }),
    });
    try {
      await this.loop.audit.append({
        kind: "tool-call",
        actor: "agent",
        ...this.toolFields(toolName, target),
        decision: auditDecision,
        ...(exec.ok ? {} : { detail: this.redact(`failed: ${shorten(exec.output)}`) }),
      });
    } catch {
      // A failed audit write must not break the agent loop after the tool already ran.
    }
    this.emit({
      kind: "tool-result",
      tool: toolName,
      message: exec.ok ? `${toolName} finished` : `${toolName} failed`,
    });
    // Constitution IV: redact every tool output before it is sent back to the model.
    return this.redact(exec.output);
  }

  /** Audits and reports a denied call; returns the text the model gets back. */
  private async deny(
    tool: string,
    target: string | undefined,
    decision: "deny" | "refused",
    rawReason: string,
  ): Promise<string> {
    const reason = this.redact(rawReason);
    try {
      await this.loop.audit.append({
        kind: "tool-denied",
        actor: "opscrew",
        ...this.toolFields(tool, target),
        decision,
        detail: reason,
      });
    } catch {
      // The denial still stands if the audit write fails.
    }
    this.emit({ kind: "tool-denied", tool, message: `${tool} denied: ${reason}` });
    return `Tool call denied: ${reason}`;
  }

  private toolFields(tool: string, target: string | undefined) {
    return {
      action: tool,
      phase: this.request.phase,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
      ...(target === undefined ? {} : { target: shorten(this.redact(target)) }),
    };
  }

  /** The final answer, validated against the requested output schema when there is one. */
  protected finalizeAnswer(text: string): PhaseResult<T> {
    const base = this.baseResult(this.redact(text));
    const { output } = this.request;
    if (output === undefined) return { ...base, ok: true, stopReason: "completed" };
    const parsed = output.schema.safeParse(parseJson(text));
    if (!parsed.success) {
      return {
        ...base,
        stopReason: "invalid_output",
        error: this.redact(modelOutputMismatch(output.name, parsed.error)),
      };
    }
    return { ...base, ok: true, stopReason: "completed", output: parsed.data };
  }

  /** A stop that isn't an answer: max turns, budget, refusal or cancellation. */
  protected stopped(stopReason: PhaseStopReason, detail?: string): PhaseResult<T> {
    const { request } = this;
    switch (stopReason) {
      case "max_turns":
        return this.result(
          stopReason,
          `The ${request.phase} phase stopped after reaching its limit of ${request.maxTurns ?? DEFAULT_MAX_TURNS} turns. Try again with a higher limit or a narrower request.`,
        );
      case "budget_exceeded":
        return this.result(
          stopReason,
          `The ${request.phase} phase stopped because it reached its spending limit${request.maxBudgetUsd === undefined ? "" : ` of $${request.maxBudgetUsd}`}. Raise the budget to continue.`,
        );
      case "refused":
        return this.result(
          stopReason,
          detail && detail.trim() !== ""
            ? `The model declined to complete the ${request.phase} phase: ${detail}`
            : `The model declined to complete the ${request.phase} phase.`,
        );
      case "aborted":
        return this.result(stopReason, `The ${request.phase} phase was cancelled.`);
      default:
        return this.result(stopReason, detail ?? "The agent stopped because of an error.");
    }
  }

  private baseResult(text: string): PhaseResult<T> {
    return {
      ok: false,
      stopReason: "error",
      text,
      costUsd: this.costUsd,
      turns: this.turns,
      model: this.model,
      ...(this.sessionId === undefined ? {} : { sessionId: this.sessionId }),
    };
  }

  /** A failed result with the last assistant text and the redacted `error`. */
  protected result(stopReason: PhaseStopReason, error: string): PhaseResult<T> {
    return {
      ...this.baseResult(this.redact(this.lastText)),
      stopReason,
      error: this.redact(error),
    };
  }

  protected aborted(): PhaseResult<T> {
    return this.stopped("aborted");
  }

  protected failed(message: string): PhaseResult<T> {
    return this.result("error", message);
  }

  /** Writes the phase's audit summary and status event, then returns `result`. */
  protected async finish(result: PhaseResult<T>): Promise<PhaseResult<T>> {
    try {
      await this.loop.audit.append({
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
    this.emit({ kind: "status", message: `Phase ${this.request.phase}: ${result.stopReason}.` });
    return result;
  }

  protected emit(event: RuntimeEvent): void {
    const handler = this.request.onEvent;
    if (handler === undefined) return;
    try {
      handler({ ...event, message: shorten(this.redact(event.message), 500) });
    } catch {
      // A failing progress listener must not break the agent loop.
    }
  }

  protected redact(text: string): string {
    return this.loop.redact(text);
  }

  protected isAborted(): boolean {
    return this.request.signal?.aborted === true;
  }
}

/** The JSON schema request for a phase's structured output (name sanitized, `strict: false`). */
export function outputJsonSchema<T>(output: PhaseOutputSpec<T>) {
  const cleaned = output.name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
  return {
    name: cleaned === "" ? "phase_output" : cleaned,
    ...(output.description === undefined ? {} : { description: output.description }),
    schema: z.toJSONSchema(output.schema, { target: "draft-07" }) as Record<string, unknown>,
    strict: false,
  };
}

export function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === "AbortError" || error.name === "APIUserAbortError";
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
