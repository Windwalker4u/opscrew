import type { EngineResponse, EngineTransport } from "./api";

/** One request the fake Engine API received. */
export interface FakeEngineCall {
  method: string;
  /** The path with its query, as sent. */
  path: string;
}

/** What the fake answers on one path: JSON, raw chunks, or a live log feed. */
export type FakeAnswer =
  | { status?: number; json: unknown }
  | { status?: number; chunks: Uint8Array[] }
  | FakeLogFeed;

/**
 * A fake Docker Engine API for tests: it answers by path (without the query) from `route`,
 * records every call, and fails on demand. An unrouted path answers 404, as Docker does for a
 * container it doesn't know.
 */
export interface FakeEngine extends EngineTransport {
  readonly calls: FakeEngineCall[];
  /** Sets the answer for `pathname` (`/containers/json`, `/containers/shop-app-1/logs`, …). */
  route(pathname: string, answer: FakeAnswer): void;
  /** `error`: the connection fails; `no-answer`: no reply until the request is aborted. */
  fail: "error" | "no-answer" | undefined;
}

export function fakeEngine(): FakeEngine {
  const routes = new Map<string, FakeAnswer>();
  const engine: FakeEngine = {
    calls: [],
    fail: undefined,
    route(pathname, answer) {
      routes.set(pathname, answer);
    },
    request(method, path, signal) {
      engine.calls.push({ method, path });
      if (engine.fail === "error") {
        return Promise.reject(new Error("connect ECONNREFUSED /run/opscrew-docker-ro/docker.sock"));
      }
      if (engine.fail === "no-answer") {
        return new Promise((_resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      const answer = routes.get(path.split("?")[0] ?? path);
      return Promise.resolve(answerOf(answer, signal));
    },
  };
  return engine;
}

function answerOf(answer: FakeAnswer | undefined, signal: AbortSignal): EngineResponse {
  if (!answer) return { status: 404, body: chunksOf([json({ message: "No such container" })]) };
  if (answer instanceof FakeLogFeed) return { status: 200, body: answer.read(signal) };
  if ("json" in answer)
    return { status: answer.status ?? 200, body: chunksOf([json(answer.json)]) };
  return { status: answer.status ?? 200, body: chunksOf(answer.chunks) };
}

function json(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value));
}

async function* chunksOf(chunks: Uint8Array[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) yield chunk;
}

/**
 * Docker's multiplexed log frame: an 8-byte header (the stream in byte 0, the payload's length
 * big-endian in bytes 4–7) and the payload, text as UTF-8 or bytes as they are. `stream` 1 is
 * stdout and 2 stderr.
 */
export function muxFrame(stream: 1 | 2 | 3, payload: string | Uint8Array): Uint8Array {
  const body = typeof payload === "string" ? Buffer.from(payload, "utf8") : Buffer.from(payload);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

/**
 * A followed log stream the test writes to while the reader reads it: it ends at `end()` (Docker
 * closing the stream) or fails as Node's request does when the request's signal aborts.
 */
export class FakeLogFeed {
  private readonly queue: Uint8Array[] = [];
  private ended = false;
  private wake: (() => void) | undefined;

  /** Writes one line as Docker does with `timestamps=1`: `<ts> <line>\n` in one frame. */
  line(stream: "stdout" | "stderr", ts: string, text: string): void {
    this.write(muxFrame(stream === "stdout" ? 1 : 2, `${ts} ${text}\n`));
  }

  /** Writes raw bytes, so a test can split frames anywhere. */
  write(chunk: Uint8Array): void {
    this.queue.push(chunk);
    this.wake?.();
  }

  /** Docker closes the stream (a tail is done, or the container stopped). */
  end(): void {
    this.ended = true;
    this.wake?.();
  }

  async *read(signal: AbortSignal): AsyncGenerator<Uint8Array> {
    const aborted = () => this.wake?.();
    signal.addEventListener("abort", aborted);
    try {
      for (;;) {
        if (signal.aborted) throw signal.reason;
        const chunk = this.queue.shift();
        if (chunk) {
          yield chunk;
          continue;
        }
        if (this.ended) return;
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        this.wake = undefined;
      }
    } finally {
      signal.removeEventListener("abort", aborted);
    }
  }
}
