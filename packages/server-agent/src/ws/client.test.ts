import { type Duplex, duplexPair } from "node:stream";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import {
  type ClientDeps,
  type Connection,
  type Incoming,
  REFUSED_LOG,
  runConnection,
  type Upgrade,
} from "./client";
import { MAX_MESSAGE_BYTES, OPCODE } from "./frames";
import { acceptFor } from "./handshake";

/** A frame as the dashboard sends it: unmasked. */
function serverFrame(opcode: number, payload: Uint8Array, length?: number): Buffer {
  const size = length ?? payload.length;
  const head =
    size < 126
      ? Buffer.from([0x80 | opcode, size])
      : size < 65536
        ? Buffer.from([0x80 | opcode, 126, size >> 8, size & 0xff])
        : (() => {
            const h = Buffer.alloc(10);
            h[0] = 0x80 | opcode;
            h[1] = 127;
            h.writeBigUInt64BE(BigInt(size), 2);
            return h;
          })();
  return Buffer.concat([head, payload]);
}

interface ClientFrame {
  opcode: number;
  masked: boolean;
  mask: number[];
  payload: Buffer;
}

/** Parses the frames the agent sent (the dashboard's side), unmasking them. */
function clientFrames(bytes: Buffer): ClientFrame[] {
  const frames: ClientFrame[] = [];
  let at = 0;
  while (at + 2 <= bytes.length) {
    const b1 = bytes[at + 1] ?? 0;
    let size = b1 & 0x7f;
    let offset = at + 2;
    if (size === 126) {
      size = bytes.readUInt16BE(offset);
      offset += 2;
    } else if (size === 127) {
      size = Number(bytes.readBigUInt64BE(offset));
      offset += 8;
    }
    const masked = (b1 & 0x80) !== 0;
    const mask = masked ? [...bytes.subarray(offset, offset + 4)] : [0, 0, 0, 0];
    offset += masked ? 4 : 0;
    const payload = Buffer.from(bytes.subarray(offset, offset + size));
    for (let i = 0; i < payload.length; i += 1) payload[i] = (payload[i] ?? 0) ^ (mask[i % 4] ?? 0);
    frames.push({ opcode: (bytes[at] ?? 0) & 0x0f, masked, mask, payload });
    at = offset + size;
  }
  return frames;
}

/** What the first dashboard received, once the streams' events ran. */
async function sentFrames(h: Harness): Promise<ClientFrame[]> {
  await settle();
  return h.dashboards[0]?.frames() ?? [];
}

/** Lets the streams' queued events run. */
async function settle(rounds = 20): Promise<void> {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

/** The dashboard's end of one accepted connection, and the agent's (`agent`). */
class Dashboard {
  received = Buffer.alloc(0);
  constructor(
    readonly side: Duplex,
    readonly agent: Duplex,
    reads = true,
  ) {
    if (reads) this.read();
  }
  /** Reads what the agent sends, from now on. */
  read(): void {
    this.side.on("data", (chunk: Buffer) => {
      this.received = Buffer.concat([this.received, chunk]);
    });
  }
  frames(): ClientFrame[] {
    return clientFrames(this.received);
  }
  send(bytes: Buffer): void {
    this.side.write(bytes);
  }
  end(): void {
    this.side.end();
  }
}

/**
 * `reads: false`: a dashboard that reads nothing until the test calls its `read`. `hang`: no
 * answer, until the upgrade's signal aborts it, as `https.request` does.
 */
type Step =
  | { status: number; accept?: "wrong" }
  | { error: Error }
  | { hang: true }
  | { serve: (dashboard: Dashboard) => Promise<void>; reads?: boolean };

interface Harness {
  deps: ClientDeps;
  clock: { now: number };
  sleeps: number[];
  logs: string[];
  opened: { url: URL; headers: Record<string, string> }[];
  messages: Incoming[];
  connections: Connection[];
  dashboards: Dashboard[];
  closed: number;
  /** How often the session heard that the socket drained. */
  drained: number;
  /** The timers the client set, which the test runs by hand. */
  timers: { ms: number; run: () => void; stopped: boolean }[];
  stop: AbortController;
}

const token = fakeSecret("generic-password");
const pathSecret = fakeSecret("github-token");
const querySecret = fakeSecret("cloudflare-token");
const userSecret = fakeSecret("hcloud-token");
const url = `wss://agent:${userSecret}@example.com/agent/${pathSecret}?key=${querySecret}`;

/** Runs the client over `steps`, one per connection attempt; it stops after the last. */
function harness(steps: Step[], random: () => number = () => 0.5): Harness {
  const h: Harness = {
    clock: { now: 0 },
    sleeps: [],
    logs: [],
    opened: [],
    messages: [],
    connections: [],
    dashboards: [],
    closed: 0,
    drained: 0,
    timers: [],
    stop: new AbortController(),
    deps: undefined as unknown as ClientDeps,
  };
  let counter = 0;
  h.deps = {
    url,
    token,
    random,
    randomBytes: (size) => Uint8Array.from({ length: size }, () => (counter++ % 250) + 1),
    now: () => h.clock.now,
    sleep: async (ms) => {
      h.sleeps.push(ms);
      h.clock.now += ms;
    },
    log: (line) => h.logs.push(line),
    after: (ms, run) => {
      const timer = { ms, run, stopped: false };
      h.timers.push(timer);
      return () => {
        timer.stopped = true;
      };
    },
    signal: h.stop.signal,
    open: async (target, headers, signal): Promise<Upgrade> => {
      h.opened.push({ url: target, headers });
      const step = steps.shift();
      if (step === undefined) {
        h.stop.abort();
        throw new Error("no more steps");
      }
      if ("error" in step) throw step.error;
      if ("hang" in step) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener(
            "abort",
            () =>
              reject(Object.assign(new Error("The operation was aborted"), { code: "ABORT_ERR" })),
            { once: true },
          );
        });
      }
      if ("status" in step) {
        const key = headers["Sec-WebSocket-Key"] ?? "";
        const accept = step.accept === "wrong" ? acceptFor(`${key}x`) : acceptFor(key);
        const [, socket] = duplexPair();
        return {
          status: step.status,
          headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-accept": accept },
          ...(step.status === 101 ? { socket } : {}),
        };
      }
      const [ours, theirs] = duplexPair();
      const dashboard = new Dashboard(theirs, ours, step.reads ?? true);
      h.dashboards.push(dashboard);
      void step.serve(dashboard);
      return {
        status: 101,
        headers: {
          upgrade: "websocket",
          connection: "Upgrade",
          "sec-websocket-accept": acceptFor(headers["Sec-WebSocket-Key"] ?? ""),
        },
        socket: ours,
      };
    },
    connected: (conn) => {
      h.connections.push(conn);
      return {
        message: (m) => h.messages.push(m),
        closed: () => {
          h.closed += 1;
        },
        drained: () => {
          h.drained += 1;
        },
      };
    },
  };
  return h;
}

/** The leak check: the logs hold the URL's origin, never its credentials, path, query or the token. */
function expectNoLeak(h: Harness): void {
  const all = h.logs.join("\n");
  for (const secret of [token, pathSecret, querySecret, userSecret, "/agent", "?key"]) {
    expect(all).not.toContain(secret);
  }
}

describe("runConnection: the upgrade", () => {
  it("sends the upgrade headers, a 16-byte key and the bearer token", async () => {
    const h = harness([{ status: 502 }]);
    await runConnection(h.deps);
    const first = h.opened[0];
    expect(first?.url.href).toBe(new URL(url).href);
    expect(first?.headers).toMatchObject({
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "13",
      Authorization: `Bearer ${token}`,
    });
    expect(Buffer.from(first?.headers["Sec-WebSocket-Key"] ?? "", "base64")).toHaveLength(16);
    expect(h.opened[1]?.headers["Sec-WebSocket-Key"]).not.toBe(first?.headers["Sec-WebSocket-Key"]);
    expectNoLeak(h);
  });

  it("does not open on a wrong Sec-WebSocket-Accept, and retries", async () => {
    const h = harness([{ status: 101, accept: "wrong" }]);
    expect(await runConnection(h.deps)).toBe("stopped");
    expect(h.connections).toHaveLength(0);
    expect(h.opened).toHaveLength(2);
    expect(h.logs.join("\n")).toContain("a wrong Sec-WebSocket-Accept");
    expectNoLeak(h);
  });

  for (const status of [401, 403]) {
    it(`stops for good on ${status}, and says the token was refused`, async () => {
      const h = harness([{ status }, { status: 502 }]);
      expect(await runConnection(h.deps)).toBe("refused");
      h.clock.now += 60 * 60 * 1000;
      await settle();
      expect(h.opened).toHaveLength(1);
      expect(h.sleeps).toEqual([]);
      expect(h.logs).toContain(REFUSED_LOG);
      expect(REFUSED_LOG).toBe(
        "The dashboard refused this agent's token; it waits for the next deploy.",
      );
      expectNoLeak(h);
    });
  }
});

describe("runConnection: a stop", () => {
  it("reaches the upgrade, so a stop while it connects ends the client at once", async () => {
    const h = harness([{ hang: true }]);
    const ran = runConnection(h.deps);
    await settle();
    expect(h.opened).toHaveLength(1);

    h.stop.abort();

    expect(await ran).toBe("stopped");
    expect(h.opened).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.connections).toHaveLength(0);
  });
});

describe("runConnection: the backoff", () => {
  it("retries after any other status, an error or a close, doubling up to 60 s", async () => {
    const steps: Step[] = [
      { status: 500 },
      { error: Object.assign(new Error(`connect ECONNREFUSED ${url}`), { code: "ECONNREFUSED" }) },
      { error: new Error(`something about ${url}`) },
      { serve: async (d) => d.end() },
      { status: 404 },
      { status: 502 },
      { status: 503 },
      { status: 200 },
      { status: 502 },
    ];
    const h = harness(steps, () => 0.5);
    await runConnection(h.deps);
    // min(60, 2^n) s × (0.5 + 0.5/2)
    expect(h.sleeps).toEqual([750, 1500, 3000, 6000, 12000, 24000, 45000, 45000, 45000]);
    expect(h.logs.join("\n")).toContain("ECONNREFUSED");
    expectNoLeak(h);
  });

  it("puts the jitter between half and the whole of the delay", async () => {
    const low = harness([{ status: 502 }, { status: 502 }], () => 0);
    await runConnection(low.deps);
    expect(low.sleeps).toEqual([500, 1000]);
    const high = harness([{ status: 502 }, { status: 502 }], () => 0.999);
    await runConnection(high.deps);
    expect(high.sleeps.map(Math.round)).toEqual([1000, 1999]);
  });

  it("starts again from 1 s after a connection that lasted 60 s", async () => {
    let h: Harness | undefined;
    const lasting = (ms: number): Step => ({
      serve: async (d) => {
        await settle();
        if (h) h.clock.now += ms;
        d.end();
      },
    });
    h = harness([{ status: 502 }, { status: 502 }, lasting(60_000), { status: 502 }], () => 0);
    await runConnection(h.deps);
    expect(h.sleeps).toEqual([500, 1000, 500, 1000]);
  });

  it("does not start again after a connection shorter than 60 s", async () => {
    let h: Harness | undefined;
    const lasting = (ms: number): Step => ({
      serve: async (d) => {
        await settle();
        if (h) h.clock.now += ms;
        d.end();
      },
    });
    h = harness([{ status: 502 }, { status: 502 }, lasting(59_999)], () => 0);
    await runConnection(h.deps);
    expect(h.sleeps).toEqual([500, 1000, 2000]);
  });
});

describe("runConnection: frames", () => {
  it("hands text and binary messages to the session, and keeps the connection", async () => {
    let dashboard: Dashboard | undefined;
    const h = harness([
      {
        serve: async (d) => {
          dashboard = d;
          d.send(serverFrame(OPCODE.text, Buffer.from('{"v":1}')));
          d.send(serverFrame(OPCODE.binary, Buffer.from([1, 2, 3])));
          d.send(serverFrame(OPCODE.text, Buffer.from("x".repeat(70)), undefined));
          d.send(serverFrame(OPCODE.pong, Buffer.alloc(0)));
          d.send(serverFrame(OPCODE.text, Buffer.from("y".repeat(MAX_MESSAGE_BYTES))));
          await settle();
          d.end();
        },
      },
    ]);
    await runConnection(h.deps);
    expect(h.messages).toEqual([
      { kind: "text", text: '{"v":1}' },
      { kind: "binary" },
      { kind: "text", text: "x".repeat(70) },
      { kind: "text", text: "y".repeat(MAX_MESSAGE_BYTES) },
    ]);
    expect(h.closed).toBe(1);
    expect(dashboard?.frames()).toEqual([]);
  });

  it("sends the session's text masked, and answers a ping with a pong at once", async () => {
    let frames: ClientFrame[] = [];
    const h = harness([
      {
        serve: async (d) => {
          await settle();
          h.connections[0]?.send("é".repeat(100));
          d.send(serverFrame(OPCODE.ping, Buffer.from("beat")));
          await settle();
          frames = d.frames();
          d.end();
        },
      },
    ]);
    await runConnection(h.deps);
    expect(frames.map((f) => [f.opcode, f.payload.toString("utf8")])).toEqual([
      [OPCODE.text, "é".repeat(100)],
      [OPCODE.pong, "beat"],
    ]);
    for (const frame of frames) {
      expect(frame.masked).toBe(true);
      expect(frame.mask).not.toEqual([0, 0, 0, 0]);
    }
  });

  it("answers a close with the same code, then reconnects", async () => {
    const h = harness([
      { serve: async (d) => d.send(serverFrame(OPCODE.close, Buffer.from([0x03, 0xe9]))) },
    ]);
    expect(await runConnection(h.deps)).toBe("stopped");
    expect((await sentFrames(h)).map((f) => [f.opcode, f.payload.readUInt16BE(0)])).toEqual([
      [OPCODE.close, 1001],
    ]);
    expect(h.closed).toBe(1);
    expect(h.opened).toHaveLength(2);
    expect(h.sleeps).toHaveLength(1);
  });

  it.each([
    [1000, 1000],
    [1001, 1001],
    [1003, 1003],
    [1011, 1011],
    [3000, 3000],
    [4999, 4999],
    [0, 1000],
    [999, 1000],
    [1004, 1000],
    [1005, 1000],
    [1006, 1000],
    [1015, 1000],
    [5000, 1000],
    [65535, 1000],
  ])("answers a close with code %i with %i", async (code, answer) => {
    const payload = Buffer.alloc(2);
    payload.writeUInt16BE(code);
    const h = harness([{ serve: async (d) => d.send(serverFrame(OPCODE.close, payload)) }]);
    await runConnection(h.deps);
    expect((await sentFrames(h)).map((f) => [f.opcode, f.payload.readUInt16BE(0)])).toEqual([
      [OPCODE.close, answer],
    ]);
  });

  it("destroys the socket 5 s after its close when the dashboard never closes it", async () => {
    const h = harness([
      { serve: async (d) => d.send(serverFrame(OPCODE.close, Buffer.from([0x03, 0xe8]))) },
    ]);
    await runConnection(h.deps);
    await settle();
    const agent = h.dashboards[0]?.agent;
    expect(h.timers.map((t) => [t.ms, t.stopped])).toEqual([[5000, false]]);
    expect(agent?.destroyed).toBe(false);

    h.timers[0]?.run();
    expect(agent?.destroyed).toBe(true);
  });

  it("forgets the 5 s once the dashboard closed the connection", async () => {
    const h = harness([
      {
        serve: async (d) => {
          d.send(serverFrame(OPCODE.close, Buffer.from([0x03, 0xe8])));
          await settle();
          d.end();
        },
      },
    ]);
    await runConnection(h.deps);
    await settle();
    expect(h.dashboards[0]?.agent.destroyed).toBe(true);
    expect(h.timers.map((t) => [t.ms, t.stopped])).toEqual([[5000, true]]);
  });

  it("closes with 1009 on a message over 64 KiB, from its header, and reconnects with the backoff", async () => {
    const big = serverFrame(OPCODE.text, Buffer.alloc(0), MAX_MESSAGE_BYTES + 1);
    const h = harness([{ serve: async (d) => d.send(big) }], () => 0);
    await runConnection(h.deps);
    expect((await sentFrames(h)).map((f) => [f.opcode, f.payload.readUInt16BE(0)])).toEqual([
      [OPCODE.close, 1009],
    ]);
    expect(h.messages).toEqual([]);
    expect(h.closed).toBe(1);
    expect(h.sleeps).toEqual([500]);
    expect(h.logs.join("\n")).toContain("1009");
    expectNoLeak(h);
  });

  it("takes a socket gone silent (its timeout) as a lost connection, and reconnects", async () => {
    const h = harness([
      {
        serve: async (d) => {
          await settle();
          d.agent.emit("timeout");
        },
      },
    ]);
    expect(await runConnection(h.deps)).toBe("stopped");
    const agent = h.dashboards[0]?.agent;
    expect(agent?.destroyed).toBe(true);
    expect(agent?.listenerCount("timeout")).toBe(0);
    expect(h.closed).toBe(1);
    expect(h.opened).toHaveLength(2);
    expect(h.sleeps).toHaveLength(1);
    expect(h.logs.join("\n")).toContain("went silent");
    expectNoLeak(h);
  });

  it("closes with 1001 once the dashboard leaves 4 MiB unread, and reconnects", async () => {
    const text = "x".repeat(60_000);
    const frameBytes = text.length + 8; // the header with a 16-bit length, and the mask
    const answers: boolean[] = [];
    const h = harness([
      {
        reads: false,
        serve: async () => {
          await settle();
          const connection = h.connections[0];
          while (h.closed === 0 && answers.length < 200)
            answers.push(connection?.send(text) ?? true);
        },
      },
    ]);
    expect(await runConnection(h.deps)).toBe("stopped");

    expect(answers.at(-1)).toBe(false);
    expect(answers.length * frameBytes).toBeGreaterThan(4 * 1024 * 1024);
    expect((answers.length - 1) * frameBytes).toBeLessThanOrEqual(4 * 1024 * 1024);
    expect(h.closed).toBe(1);
    expect(h.opened).toHaveLength(2);
    expect(h.sleeps).toHaveLength(1);
    expect(h.logs.join("\n")).toContain("stopped reading");
    // What it held goes out before the close, once the dashboard reads.
    h.dashboards[0]?.read();
    const frames = await sentFrames(h);
    expect(frames.filter((f) => f.opcode === OPCODE.text)).toHaveLength(answers.length);
    expect(frames.at(-1)?.opcode).toBe(OPCODE.close);
    expect(frames.at(-1)?.payload.readUInt16BE(0)).toBe(1001);
    expectNoLeak(h);
  });

  it("answers false for a send the socket can't take at once, and says when it drained", async () => {
    const seen: { answer?: boolean; drainedBefore?: number } = {};
    const h = harness([
      {
        reads: false,
        serve: async (d) => {
          await settle();
          seen.answer = h.connections[0]?.send("x".repeat(70_000));
          await settle();
          seen.drainedBefore = h.drained;
          d.read();
          await settle();
          d.end();
        },
      },
    ]);
    await runConnection(h.deps);

    expect(seen).toEqual({ answer: false, drainedBefore: 0 });
    expect(h.drained).toBe(1);
  });

  it("ignores what the session sends after the connection closed", async () => {
    const h = harness([{ serve: async (d) => d.end() }]);
    await runConnection(h.deps);
    expect(() => h.connections[0]?.send("late")).not.toThrow();
  });

  it("closes with 1001 and stops when its signal aborts", async () => {
    const h = harness([
      {
        serve: async () => {
          await settle();
          h.stop.abort();
        },
      },
    ]);
    expect(await runConnection(h.deps)).toBe("stopped");
    expect((await sentFrames(h)).map((f) => [f.opcode, f.payload.readUInt16BE(0)])).toEqual([
      [OPCODE.close, 1001],
    ]);
    expect(h.opened).toHaveLength(1);
    expect(h.closed).toBe(1);
  });
});

describe("runConnection: the log", () => {
  it("names only the URL's origin, across connects, failures and refusals", async () => {
    const h = harness([
      { error: Object.assign(new Error(`getaddrinfo ENOTFOUND ${url}`), { code: "ENOTFOUND" }) },
      { status: 502 },
      { serve: async (d) => d.end() },
      { status: 401 },
    ]);
    expect(await runConnection(h.deps)).toBe("refused");
    expect(h.logs.some((line) => line.includes("wss://example.com"))).toBe(true);
    expect(h.logs.some((line) => line.startsWith("Connected"))).toBe(true);
    expectNoLeak(h);
  });
});
