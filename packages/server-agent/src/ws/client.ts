/**
 * The agent's one outbound WebSocket connection to the dashboard (ADR 0036, 4): it upgrades with
 * the token, answers pings at the frame level, hands each message to the session, and reconnects
 * with the backoff until the dashboard refuses the token.
 */
import type { Duplex } from "node:stream";
import { encodeClose, encodeFrame, FrameDecoder, OPCODE } from "./frames";
import { checkUpgrade, newKey, type UpgradeAnswer, upgradeHeaders } from "./handshake";

/** The contract's line for a token the dashboard refused (401 or 403). */
export const REFUSED_LOG =
  "The dashboard refused this agent's token; it waits for the next deploy.";

/** A connection lasting this long resets the backoff. */
const RESET_AFTER_MS = 60_000;
const MAX_DELAY_S = 60;
/** What the socket may hold unsent before the dashboard counts as stalled and the client closes. */
const MAX_UNSENT_BYTES = 4 * 1024 * 1024;
/** How long the dashboard has to close the TCP connection after the agent's close frame. */
const CLOSE_GRACE_MS = 5000;
/** Close codes that are never sent on the wire (RFC 6455, 7.4.1). */
const UNSENDABLE_CODES = [1004, 1005, 1006, 1015];

/**
 * The answer to the upgrade request. `socket` is there on a 101; any bytes Node read past the
 * answer's headers (`upgrade`'s `head`) must already be back in it (`socket.unshift(head)`).
 */
export interface Upgrade extends UpgradeAnswer {
  socket?: Duplex;
}

/**
 * Sends the upgrade request: `https.request` in the agent, in-memory streams in tests. Aborting
 * `signal` (the agent stopping) ends it at once, with an error.
 */
export type OpenUpgrade = (
  url: URL,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
) => Promise<Upgrade>;

/** An open connection, as the session sees it. Both calls do nothing once it is closed. */
export interface Connection {
  /**
   * Sends one text message. False when the connection now holds more than it sends at once (or is
   * closed): the session waits for {@link SessionHandlers.drained} before it sends more. Past
   * 4 MiB unsent, the dashboard counts as stalled: the client closes with 1001 and reconnects.
   */
  send(text: string): boolean;
  /** Closes the connection with `code`; the client then reconnects. */
  close(code: number): void;
}

/** A message from the dashboard: its text, or only the fact it was binary. */
export type Incoming = { kind: "text"; text: string } | { kind: "binary" };

/** What the session does with one connection. */
export interface SessionHandlers {
  message(message: Incoming): void;
  closed(): void;
  /** The connection sent what it held after a `send` answered false. */
  drained(): void;
}

export interface ClientDeps {
  /** `OPSCREW_AGENT_URL`. Only its origin is ever logged. */
  url: string;
  token: string;
  open: OpenUpgrade;
  now(): number;
  sleep(ms: number): Promise<void>;
  /** A number in [0, 1), for the jitter. */
  random(): number;
  randomBytes(size: number): Uint8Array;
  log(line: string): void;
  /** Calls `run` once after `ms` unless stopped first: the grace after the agent's close. */
  after(ms: number, run: () => void): () => void;
  /** Called on each new connection, before its first message. */
  connected(connection: Connection): SessionHandlers;
  /** Aborting it closes the connection with 1001 and ends the client. */
  signal?: AbortSignal;
}

type Attempt = { kind: "refused" } | { kind: "ended"; lastedMs: number; why: string };

/**
 * Connects and reconnects until the dashboard refuses the token (`refused`) or `signal` aborts
 * (`stopped`). After each failure or close it waits `min(60, 2^n) s × (0.5 + random/2)`, with `n`
 * the failures since the last connection that lasted 60 s.
 */
export async function runConnection(deps: ClientDeps): Promise<"refused" | "stopped"> {
  const target = new URL(deps.url);
  const where = `the dashboard at ${target.origin}`;
  let failures = 0;
  while (!deps.signal?.aborted) {
    const attempt = await connectOnce(deps, target, where);
    if (attempt.kind === "refused") {
      deps.log(REFUSED_LOG);
      return "refused";
    }
    if (deps.signal?.aborted) break;
    if (attempt.lastedMs >= RESET_AFTER_MS) failures = 0;
    const delay = Math.min(MAX_DELAY_S, 2 ** failures) * 1000 * (0.5 + deps.random() / 2);
    failures += 1;
    deps.log(`${attempt.why}; reconnecting in ${(delay / 1000).toFixed(1)} s.`);
    await pause(deps, delay);
  }
  return "stopped";
}

/** `deps.sleep`, cut short when `signal` aborts. */
function pause(deps: ClientDeps, ms: number): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      deps.signal?.removeEventListener("abort", done);
      resolve();
    };
    deps.signal?.addEventListener("abort", done, { once: true });
    void deps.sleep(ms).then(done);
  });
}

/** `code` when the agent may send it back in its close frame, else 1000. */
function echoable(code: number): number {
  return code >= 1000 && code <= 4999 && !UNSENDABLE_CODES.includes(code) ? code : 1000;
}

/** The `code` of a network error (`ECONNREFUSED`), never its message, which may hold the URL. */
function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === "string" && /^[A-Z0-9_]+$/.test(code) ? code : "a network error";
}

async function connectOnce(deps: ClientDeps, target: URL, where: string): Promise<Attempt> {
  const key = newKey(deps.randomBytes);
  let answer: Upgrade;
  try {
    answer = await deps.open(target, upgradeHeaders(deps.token, key), deps.signal);
  } catch (error) {
    return {
      kind: "ended",
      lastedMs: 0,
      why: `Could not connect to ${where} (${errorCode(error)})`,
    };
  }
  const result = checkUpgrade(answer, key);
  const socket = answer.socket;
  if (result.kind !== "open" || socket === undefined) {
    socket?.destroy();
    if (result.kind === "refused") return result;
    const reason = result.kind === "failed" ? result.reason : "no connection";
    return { kind: "ended", lastedMs: 0, why: `Could not connect to ${where} (${reason})` };
  }
  if (deps.signal?.aborted) {
    socket.destroy();
    return { kind: "ended", lastedMs: 0, why: "Stopped" };
  }
  const openedAt = deps.now();
  deps.log(`Connected to ${where}.`);
  return serve(deps, socket, where, openedAt);
}

function serve(
  deps: ClientDeps,
  socket: Duplex,
  where: string,
  openedAt: number,
): Promise<Attempt> {
  return new Promise((resolve) => {
    const decoder = new FrameDecoder();
    let open = true;
    const mask = () => deps.randomBytes(4);

    const finish = (why: string) => {
      if (!open) return;
      open = false;
      deps.signal?.removeEventListener("abort", stop);
      socket.off("data", read);
      socket.off("end", lost);
      socket.off("close", lost);
      socket.off("timeout", silent);
      socket.off("drain", drained);
      handlers.closed();
      resolve({ kind: "ended", lastedMs: deps.now() - openedAt, why });
    };
    /**
     * Sends a close frame and ends the stream; the dashboard closes the TCP connection, or the
     * agent destroys it after {@link CLOSE_GRACE_MS}.
     */
    const closeWith = (code: number, why: string) => {
      if (!open) return;
      socket.end(encodeClose(code, mask()));
      socket.once(
        "close",
        deps.after(CLOSE_GRACE_MS, () => socket.destroy()),
      );
      finish(why);
    };
    const connection: Connection = {
      send: (text) => {
        if (!open) return false;
        const more = socket.write(encodeFrame(OPCODE.text, Buffer.from(text, "utf8"), mask()));
        if (socket.writableLength <= MAX_UNSENT_BYTES) return more;
        closeWith(
          1001,
          `Closed the connection to ${where}: the dashboard stopped reading (code 1001)`,
        );
        return false;
      },
      close: (code) => closeWith(code, `Closed the connection to ${where} (code ${code})`),
    };
    const handlers = deps.connected(connection);

    const read = (chunk: Buffer) => {
      for (const event of decoder.push(chunk)) {
        if (!open) return;
        if (event.type === "text") handlers.message({ kind: "text", text: event.text });
        else if (event.type === "binary") handlers.message({ kind: "binary" });
        else if (event.type === "ping")
          socket.write(encodeFrame(OPCODE.pong, event.payload, mask()));
        else if (event.type === "close") {
          const code = event.code ?? 1000;
          closeWith(echoable(code), `The connection to ${where} closed (code ${code})`);
        } else if (event.type === "fail") {
          const why =
            event.code === 1009 ? "a message over 64 KiB" : "a frame WebSocket doesn't allow";
          closeWith(
            event.code,
            `Closed the connection to ${where} after ${why} (code ${event.code})`,
          );
        }
      }
    };
    /** The stream ended or failed. The error listener stays, so a late error never throws. */
    const lost = () => {
      socket.destroy();
      finish(`The connection to ${where} closed`);
    };
    /**
     * No byte either way for the socket's timeout (`main.ts` sets it): a NAT dropped the
     * connection without a reset, since the dashboard pings every 20 s.
     */
    const silent = () => {
      socket.destroy();
      finish(`The connection to ${where} went silent`);
    };
    const drained = () => handlers.drained();
    const stop = () => closeWith(1001, "Stopped");
    socket.on("data", read);
    socket.on("end", lost);
    socket.on("close", lost);
    socket.on("error", lost);
    socket.on("timeout", silent);
    socket.on("drain", drained);
    deps.signal?.addEventListener("abort", stop, { once: true });
  });
}
