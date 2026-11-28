/**
 * RFC 6455 framing (section 5) for the agent's side of the connection: frames it sends are masked,
 * frames it receives are not. A message's size is checked against the ADR's 64 KiB from each
 * frame's header, so a message past the limit is never held.
 */
import { LIMITS } from "../protocol";

/** The ADR's limit on one message, in bytes (ADR 0036, 6). */
export const MAX_MESSAGE_BYTES = LIMITS.messageBytes;

/** The frame opcodes the agent knows (RFC 6455, 5.2). */
export const OPCODE = {
  continuation: 0x0,
  text: 0x1,
  binary: 0x2,
  close: 0x8,
  ping: 0x9,
  pong: 0xa,
} as const;

/** What a run of received bytes decodes to. `fail` carries the close code to send. */
export type FrameEvent =
  | { type: "text"; text: string }
  | { type: "binary" }
  | { type: "ping"; payload: Buffer }
  | { type: "pong" }
  | { type: "close"; code?: number }
  | { type: "fail"; code: 1002 | 1009 };

/** One frame from the agent: FIN set, masked with the 4-byte `mask`. */
export function encodeFrame(opcode: number, payload: Uint8Array, mask: Uint8Array): Buffer {
  const size = payload.length;
  const lengthBytes = size < 126 ? 0 : size < 65536 ? 2 : 8;
  const frame = Buffer.alloc(2 + lengthBytes + 4 + size);
  frame[0] = 0x80 | opcode;
  if (lengthBytes === 0) frame[1] = 0x80 | size;
  else if (lengthBytes === 2) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(size, 2);
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(size), 2);
  }
  const start = 2 + lengthBytes;
  frame.set(mask.subarray(0, 4), start);
  for (let i = 0; i < size; i += 1) frame[start + 4 + i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
  return frame;
}

/** A close frame with its status code (RFC 6455, 5.5.1). */
export function encodeClose(code: number, mask: Uint8Array): Buffer {
  const payload = Buffer.alloc(2);
  payload.writeUInt16BE(code, 0);
  return encodeFrame(OPCODE.close, payload, mask);
}

interface Frame {
  opcode: number;
  fin: boolean;
  remaining: number;
  /** The payload's pieces, or `undefined` for a binary frame, whose bytes are skipped. */
  parts: Buffer[] | undefined;
}

/**
 * Decodes the bytes the dashboard sends, however they are split into chunks. After a `close` or
 * a `fail` it ignores the rest.
 */
export class FrameDecoder {
  private head: Buffer = Buffer.alloc(0);
  private frame: Frame | undefined;
  /** The data message being read: its first frame's opcode, its size so far and its text. */
  private message: { opcode: number; size: number; parts: Buffer[] } | undefined;
  private done = false;

  push(chunk: Buffer): FrameEvent[] {
    const events: FrameEvent[] = [];
    let data = chunk;
    while (!this.done) {
      if (this.frame === undefined) {
        if (data.length === 0) break;
        this.head = this.head.length === 0 ? data : Buffer.concat([this.head, data]);
        data = Buffer.alloc(0);
        const used = this.readHeader(events);
        if (used === 0) break;
        data = this.head.subarray(used);
        this.head = Buffer.alloc(0);
        if (this.done) break;
      } else if (this.frame.remaining > 0) {
        if (data.length === 0) break;
        const take = Math.min(this.frame.remaining, data.length);
        this.frame.parts?.push(data.subarray(0, take));
        this.frame.remaining -= take;
        data = data.subarray(take);
      }
      if (this.frame !== undefined && this.frame.remaining === 0) this.finishFrame(events);
    }
    return events;
  }

  /** Reads the header held in `head`; returns the bytes it used, or 0 while it is incomplete. */
  private readHeader(events: FrameEvent[]): number {
    const head = this.head;
    if (head.length < 2) return 0;
    const b0 = head[0] ?? 0;
    const b1 = head[1] ?? 0;
    const lengthBytes = (b1 & 0x7f) === 126 ? 2 : (b1 & 0x7f) === 127 ? 8 : 0;
    const masked = (b1 & 0x80) !== 0;
    const used = 2 + lengthBytes + (masked ? 4 : 0);
    if (head.length < used) return 0;

    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const length =
      lengthBytes === 0
        ? b1 & 0x7f
        : lengthBytes === 2
          ? head.readUInt16BE(2)
          : Number(head.readBigUInt64BE(2));
    const control = opcode >= 0x8;
    const known = (Object.values(OPCODE) as number[]).includes(opcode);
    const invalid =
      masked ||
      (b0 & 0x70) !== 0 ||
      !known ||
      (control && (!fin || length > 125)) ||
      (opcode === OPCODE.continuation && this.message === undefined) ||
      ((opcode === OPCODE.text || opcode === OPCODE.binary) && this.message !== undefined);
    if (invalid) return this.fail(events, 1002, used);

    if (!control) {
      const size = (this.message?.size ?? 0) + length;
      if (size > MAX_MESSAGE_BYTES) return this.fail(events, 1009, used);
      if (this.message === undefined) this.message = { opcode, size, parts: [] };
      else this.message.size = size;
    }
    const keep = control || this.message?.opcode === OPCODE.text;
    this.frame = { opcode, fin, remaining: length, parts: keep ? [] : undefined };
    return used;
  }

  private fail(events: FrameEvent[], code: 1002 | 1009, used: number): number {
    events.push({ type: "fail", code });
    this.done = true;
    return used;
  }

  private finishFrame(events: FrameEvent[]): void {
    const frame = this.frame;
    this.frame = undefined;
    if (frame === undefined) return;
    const payload = Buffer.concat(frame.parts ?? []);
    if (frame.opcode === OPCODE.ping) events.push({ type: "ping", payload });
    else if (frame.opcode === OPCODE.pong) events.push({ type: "pong" });
    else if (frame.opcode === OPCODE.close) {
      events.push(
        payload.length >= 2 ? { type: "close", code: payload.readUInt16BE(0) } : { type: "close" },
      );
      this.done = true;
    } else {
      const message = this.message;
      if (message === undefined) return;
      message.parts.push(payload);
      if (!frame.fin) return;
      this.message = undefined;
      events.push(
        message.opcode === OPCODE.text
          ? { type: "text", text: Buffer.concat(message.parts).toString("utf8") }
          : { type: "binary" },
      );
    }
  }
}
