import { LIMITS } from "../protocol";

/** One log line, as Docker wrote it with `timestamps=1`. */
export interface LogLine {
  stream: "stdout" | "stderr";
  /** The RFC 3339 time Docker put in front of the line, unchanged. */
  ts: string;
  /** The line without its timestamp and its newline. */
  text: string;
  /**
   * Set when the line passed {@link HELD_BYTES} and its rest was left out: its end may hold the
   * start of a value the cap cut, which the redactor can no longer match.
   */
  capped?: true;
}

/** The multiplexed stream's types (stdin, 0, and Docker's own error, 3, are never lines). */
export const STDOUT = 1;
export const STDERR = 2;

const HEADER_BYTES = 8;

/** One frame of Docker's multiplexed stream: its type and its payload. */
export interface Frame {
  stream: number;
  payload: Buffer;
}

/**
 * Decodes Docker's multiplexed stream (a container without a TTY): frames of an 8-byte header,
 * `[STREAM_TYPE, 0, 0, 0, SIZE1…SIZE4]` with the size big-endian, then the payload. Bytes of a
 * frame not yet whole are kept until the next chunk.
 */
export class FrameDecoder {
  private pending: Buffer = Buffer.alloc(0);

  push(chunk: Uint8Array): Frame[] {
    this.pending =
      this.pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.pending, chunk]);
    const frames: Frame[] = [];
    let offset = 0;
    while (this.pending.length - offset >= HEADER_BYTES) {
      const size = this.pending.readUInt32BE(offset + 4);
      const end = offset + HEADER_BYTES + size;
      if (end > this.pending.length) break;
      frames.push({
        stream: this.pending[offset] ?? 0,
        payload: this.pending.subarray(offset + HEADER_BYTES, end),
      });
      offset = end;
    }
    this.pending = this.pending.subarray(offset);
    return frames;
  }
}

/**
 * The RFC 3339 time Docker writes in front of each line with `timestamps=1`, then a space: its
 * whole seconds, its fraction and its offset.
 */
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})$/;

/** Docker's RFC 3339 time in nanoseconds since the epoch, to order and count lines by it. */
export function tsNanos(ts: string): bigint {
  const match = ts.match(TIMESTAMP);
  if (match === null) return 0n;
  const wholeMs = Date.parse(`${match[1]}${match[3]}`);
  return BigInt(wholeMs) * 1_000_000n + BigInt((match[2] ?? "").slice(0, 9).padEnd(9, "0"));
}

/** How much of one line is held while Docker sends it in parts: twice the message limit. */
const HELD_BYTES = 2 * LIMITS.messageBytes;

const NEWLINE = 0x0a;
const SPACE = 0x20;

/** A line not ended yet: its first part's timestamp, its text's bytes so far, and the cap. */
interface Held {
  ts: string;
  bytes: Buffer;
  capped?: true;
}

/**
 * A container's lines from its stdout and stderr frames. Docker splits a line longer than 16 KiB
 * into parts, each in a frame of its own with its own timestamp, and only the last part ends with
 * a newline. A part is held, per stream, and the next parts' text (without their timestamps) is
 * joined to it, so the line is redacted and cut whole, with its first part's timestamp. A line is
 * held up to {@link HELD_BYTES}, cut at a character's start; the rest of it is left out, since no
 * more of it is sent, and the line is marked {@link LogLine.capped}.
 */
export class LineJoiner {
  private readonly held = new Map<"stdout" | "stderr", Held>();

  /** The lines `frame` ends, each split into its timestamp and its text. */
  push(frame: Frame): LogLine[] {
    const stream = frame.stream === STDOUT ? "stdout" : "stderr";
    const lines: LogLine[] = [];
    let start = 0;
    for (;;) {
      const end = frame.payload.indexOf(NEWLINE, start);
      const piece = parsePiece(frame.payload.subarray(start, end === -1 ? undefined : end));
      if (end === -1) {
        if (piece !== undefined) this.hold(stream, piece);
        return lines;
      }
      start = end + 1;
      if (piece === undefined) continue;
      const held = this.held.get(stream);
      this.held.delete(stream);
      lines.push(logLine(stream, held === undefined ? joined(piece) : joined(held, piece.bytes)));
    }
  }

  /** Docker ended the stream: the lines still held, as they are. */
  end(): LogLine[] {
    const lines = [...this.held].map(([stream, held]) => logLine(stream, held));
    this.held.clear();
    return lines;
  }

  private hold(stream: "stdout" | "stderr", piece: Held): void {
    const held = this.held.get(stream);
    this.held.set(stream, held === undefined ? joined(piece) : joined(held, piece.bytes));
  }
}

function logLine(stream: "stdout" | "stderr", held: Held): LogLine {
  return {
    stream,
    ts: held.ts,
    text: held.bytes.toString("utf8"),
    ...(held.capped && { capped: true }),
  };
}

/** `<timestamp> <text>` split in two; `undefined` for a piece without Docker's timestamp. */
function parsePiece(piece: Buffer): Held | undefined {
  const space = piece.indexOf(SPACE);
  const ts = (space === -1 ? piece : piece.subarray(0, space)).toString("latin1");
  if (!TIMESTAMP.test(ts)) return undefined;
  return { ts, bytes: space === -1 ? Buffer.alloc(0) : piece.subarray(space + 1) };
}

/**
 * `held` then `more`, up to {@link HELD_BYTES}, copied out of the frame. Past the cap, the rest
 * is left out from a character's start, so the line never ends in part of one.
 */
function joined(held: Held, more: Buffer = Buffer.alloc(0)): Held {
  if (held.capped) return held;
  const added = Buffer.concat([held.bytes, more]);
  if (added.length <= HELD_BYTES) return { ts: held.ts, bytes: added };
  let end = HELD_BYTES;
  while (end > 0 && ((added[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return { ts: held.ts, bytes: added.subarray(0, end), capped: true };
}
