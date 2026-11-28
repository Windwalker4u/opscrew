import { createHash } from "node:crypto";
import { fakeSecret } from "@opscrew/core/testing";
import { describe, expect, it } from "vitest";
import { acceptFor, checkUpgrade, newKey, upgradeHeaders } from "./handshake";

describe("the upgrade request", () => {
  it("sends the RFC 6455 headers and the token as a bearer", () => {
    const token = fakeSecret("generic-password");
    const key = newKey((size) => Uint8Array.from({ length: size }, (_, i) => i));
    expect(upgradeHeaders(token, key)).toEqual({
      Upgrade: "websocket",
      Connection: "Upgrade",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": key,
      Authorization: `Bearer ${token}`,
    });
  });

  it("makes the key from 16 random bytes, in base64", () => {
    const sizes: number[] = [];
    const key = newKey((size) => {
      sizes.push(size);
      return new Uint8Array(size).fill(7);
    });
    expect(sizes).toEqual([16]);
    expect(Buffer.from(key, "base64")).toEqual(Buffer.alloc(16, 7));
  });
});

describe("the answer", () => {
  const key = "dGhlIHNhbXBsZSBub25jZQ==";
  const upgraded = (accept: string) => ({
    status: 101,
    headers: { upgrade: "websocket", connection: "Upgrade", "sec-websocket-accept": accept },
  });

  it("computes the accept RFC 6455 4.2.2 gives for its sample key", () => {
    expect(acceptFor(key)).toBe("s3pPLMBiTxaQ9kYGzzhZRbK+xOo=");
    const digest = createHash("sha1")
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest("base64");
    expect(acceptFor(key)).toBe(digest);
  });

  it("opens only on a 101 with the right Sec-WebSocket-Accept", () => {
    expect(checkUpgrade(upgraded(acceptFor(key)), key)).toEqual({ kind: "open" });
  });

  it("fails on a wrong or missing accept", () => {
    expect(checkUpgrade(upgraded(acceptFor("b3RoZXIga2V5IGhlcmUhIQ==")), key)).toEqual({
      kind: "failed",
      reason: "a wrong Sec-WebSocket-Accept",
    });
    expect(checkUpgrade({ status: 101, headers: { upgrade: "websocket" } }, key)).toMatchObject({
      kind: "failed",
    });
  });

  it("fails on a 101 that isn't a WebSocket upgrade", () => {
    const answer = upgraded(acceptFor(key));
    expect(
      checkUpgrade({ ...answer, headers: { ...answer.headers, upgrade: "h2c" } }, key),
    ).toEqual({ kind: "failed", reason: "no WebSocket upgrade" });
  });

  it("is refused on 401 and 403", () => {
    expect(checkUpgrade({ status: 401, headers: {} }, key)).toEqual({
      kind: "refused",
      status: 401,
    });
    expect(checkUpgrade({ status: 403, headers: {} }, key)).toEqual({
      kind: "refused",
      status: 403,
    });
  });

  it("fails on any other status", () => {
    for (const status of [200, 400, 404, 500, 502, 503]) {
      expect(checkUpgrade({ status, headers: {} }, key)).toEqual({
        kind: "failed",
        reason: `HTTP ${status}`,
      });
    }
  });
});
