import { Redactor } from "@opscrew/core";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it, vi } from "vitest";
import { type AgentMessage, AgentMessageSchema, LIMITS } from "../protocol";
import { FakeConnection } from "./fakes";
import { CUT_MARK, encodeMessage, Outbox } from "./send";

const secret = fakeSecret("generic-password", "send");
const redactor = new Redactor();
redactor.addLiteral(secret, "SESSION_SIGNING");
const redact = redactor.redact;
const TS = "2026-11-26T10:00:00.123456789Z";

function log(line: string, id = "r1"): Extract<AgentMessage, { type: "log" }> {
  return { v: 1, type: "log", id, service: "app", ts: TS, stream: "stdout", line };
}

function bytes(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

/** The leak check over every text sent. */
function expectNoLeak(texts: readonly (string | undefined)[]): void {
  for (const text of texts) expect(text ?? "").not.toContain(secret);
}

describe("encodeMessage", () => {
  it("redacts a log's line, an error's message and a status's container fields", () => {
    const texts = [
      encodeMessage(log(`token ${secret}`), redact),
      encodeMessage(
        { v: 1, type: "error", id: "r1", code: "unavailable", message: `bad ${secret}` },
        redact,
      ),
      encodeMessage(
        {
          v: 1,
          type: "status",
          id: "r2",
          services: [
            {
              name: "app",
              state: `running ${secret}`,
              health: secret,
              restarts: 0,
              memoryMb: 1,
              image: `ghcr.io/example/shop:${secret}`,
            },
          ],
        },
        redact,
      ),
    ];
    expect(texts.every((text) => text?.includes("[REDACTED:SESSION_SIGNING]"))).toBe(true);
    expectNoLeak(texts);
  });

  it("cuts a line that would pass 64 KiB at a character boundary, ending with …", () => {
    for (const unit of ["x", "é", "😀", '"', "\u0001", `${secret} `]) {
      const text = encodeMessage(log(unit.repeat(70_000)), redact) ?? "";
      expect(bytes(text)).toBeLessThanOrEqual(LIMITS.messageBytes);
      // As long as it can be: one more character would not fit.
      expect(bytes(text)).toBeGreaterThan(
        LIMITS.messageBytes - 2 * bytes(JSON.stringify(unit)) - 8,
      );
      const message = AgentMessageSchema.parse(JSON.parse(text));
      if (message.type !== "log") throw new Error("not a log");
      expect(message.line.endsWith(CUT_MARK)).toBe(true);
      expect(message.line).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expectNoLeak([text]);
    }
  });

  it("keeps a line that fits as it is", () => {
    const line = `${"y".repeat(60_000)} ${secret}`;
    const text = encodeMessage(log(line), redact) ?? "";
    expect(JSON.parse(text).line).toBe(`${"y".repeat(60_000)} [REDACTED:SESSION_SIGNING]`);
    expectNoLeak([text]);
  });

  it("sends nothing it can't fit or that fails the schema", () => {
    const texts = [
      encodeMessage(log(secret, "i".repeat(LIMITS.messageBytes)), redact),
      encodeMessage({ v: 1, type: "pong", id: "i".repeat(LIMITS.messageBytes) }, redact),
      encodeMessage({ ...log(secret), ts: "yesterday" }, redact),
    ];
    expect(texts).toEqual([undefined, undefined, undefined]);
    expectNoLeak(texts);
  });
});

describe("Outbox", () => {
  it("sends now ahead of what is queued, and the queue in order", async () => {
    const connection = new FakeConnection();
    const outbox = new Outbox(connection, redact);
    for (let i = 0; i < 120; i += 1) outbox.push(log(`line ${i} ${secret}`));
    outbox.sendNow({ v: 1, type: "pong", id: "p1" });

    await vi.waitFor(() => expect(connection.sent).toHaveLength(121));
    const messages = connection.messages();
    expect(messages[0]).toEqual({ v: 1, type: "pong", id: "p1" });
    expect(messages.slice(1).map((m) => (m.type === "log" ? m.line : ""))).toEqual(
      Array.from({ length: 120 }, (_, i) => `line ${i} [REDACTED:SESSION_SIGNING]`),
    );
    expectNoLeak(connection.sent);
  });

  it("sends nothing once closed, and drops what was queued", async () => {
    const connection = new FakeConnection();
    const outbox = new Outbox(connection, redact);
    outbox.push(log("queued"));
    outbox.close();
    outbox.push(log("late"));
    outbox.sendNow({ v: 1, type: "pong", id: "p1" });

    await new Promise((resolve) => setImmediate(resolve));
    expect(connection.sent).toEqual([]);
    expectNoLeak(connection.sent);
  });
});
