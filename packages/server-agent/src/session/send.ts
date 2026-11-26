/**
 * Everything the agent sends goes through here: the fields a container or Docker controls are
 * redacted, the message is checked against `AgentMessageSchema`, and it fits 64 KiB.
 */
import { type AgentMessage, AgentMessageSchema, LIMITS } from "../protocol";
import type { Connection } from "../ws/client";

/** How a cut line ends. */
export const CUT_MARK = "…";

/** Queued messages sent per turn of the event loop, so a ping read in between goes first. */
const BATCH = 50;

/**
 * The fields FR-4011 names, redacted: a log's line, an error's message, and the status fields a
 * container controls. A line is first held to twice the message limit, so a huge line costs no
 * more than that; no secret can start inside what is sent and end past that point.
 */
function redacted(message: AgentMessage, redact: (text: string) => string): AgentMessage {
  switch (message.type) {
    case "log":
      return { ...message, line: redact(message.line.slice(0, 2 * LIMITS.messageBytes)) };
    case "error":
      return { ...message, message: redact(message.message) };
    case "status":
      return {
        ...message,
        services: message.services.map((service) => ({
          ...service,
          state: redact(service.state),
          image: redact(service.image),
          ...(service.health !== undefined && { health: redact(service.health) }),
        })),
      };
    default:
      return message;
  }
}

function fits(text: string): boolean {
  return Buffer.byteLength(text, "utf8") <= LIMITS.messageBytes;
}

/**
 * `message` as the text to send: redacted, checked, and within 64 KiB. A log line that would pass
 * the limit is cut at a character boundary and ends with {@link CUT_MARK}. `undefined` when the
 * message fails the schema or can't fit (only a request `id` near 64 KiB could do that).
 */
export function encodeMessage(
  message: AgentMessage,
  redact: (text: string) => string,
): string | undefined {
  const parsed = AgentMessageSchema.safeParse(redacted(message, redact));
  if (!parsed.success) return undefined;
  const checked = parsed.data;
  const text = JSON.stringify(checked);
  if (fits(text)) return text;
  if (checked.type !== "log") return undefined;
  const { line } = checked;
  const cut = (keep: number): string => {
    // Never split a surrogate pair.
    const code = line.charCodeAt(keep - 1);
    const end = keep > 0 && code >= 0xd800 && code <= 0xdbff ? keep - 1 : keep;
    return JSON.stringify({ ...checked, line: `${line.slice(0, end)}${CUT_MARK}` });
  };
  if (!fits(cut(0))) return undefined;
  // The longest start of the line that fits: its message grows with each character kept.
  let low = 0;
  let high = line.length - 1;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(cut(middle))) low = middle;
    else high = middle - 1;
  }
  return cut(low);
}

/**
 * The connection's one way out. {@link Outbox.sendNow} sends at once, ahead of what is queued
 * (`hello`, `pong`, a request's refusal); {@link Outbox.push} queues in order (lines, `dropped`,
 * `end`, `status`, `deploy`), and the queue goes out {@link BATCH} messages per turn.
 */
export class Outbox {
  private queue: AgentMessage[] = [];
  private scheduled = false;
  private closed = false;

  constructor(
    private readonly connection: Connection,
    private readonly redact: (text: string) => string,
  ) {}

  sendNow(message: AgentMessage): void {
    if (this.closed) return;
    const text = encodeMessage(message, this.redact);
    if (text !== undefined) this.connection.send(text);
  }

  push(message: AgentMessage): void {
    if (this.closed) return;
    this.queue.push(message);
    this.schedule();
  }

  /** The connection closed: what is queued is dropped, and nothing more is sent. */
  close(): void {
    this.closed = true;
    this.queue = [];
  }

  private schedule(): void {
    if (this.scheduled) return;
    this.scheduled = true;
    setImmediate(this.drain);
  }

  private readonly drain = (): void => {
    this.scheduled = false;
    for (const message of this.queue.splice(0, BATCH)) this.sendNow(message);
    if (this.queue.length > 0) this.schedule();
  };
}
