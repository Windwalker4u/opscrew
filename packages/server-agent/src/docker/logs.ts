/** One log line, as Docker wrote it with `timestamps=1`. */
export interface LogLine {
  stream: "stdout" | "stderr";
  /** The RFC 3339 time Docker put in front of the line, unchanged. */
  ts: string;
  /** The line without its timestamp and its newline. */
  text: string;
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

/** `<RFC 3339 time> <text>`, the way Docker writes a line with `timestamps=1`. */
const TIMESTAMPED = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})) ?(.*)$/s;

/** A stdout or stderr frame's lines, each split into its timestamp and its text. */
export function frameLines(frame: Frame): LogLine[] {
  const stream = frame.stream === STDOUT ? "stdout" : "stderr";
  const pieces = frame.payload.toString("utf8").split("\n");
  if (pieces.at(-1) === "") pieces.pop();
  return pieces.flatMap((piece) => {
    const match = piece.match(TIMESTAMPED);
    return match ? [{ stream, ts: match[1] ?? "", text: match[2] ?? "" }] : [];
  });
}
