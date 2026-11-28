import { describe, expect, it } from "vitest";
import { encodeClose, encodeFrame, FrameDecoder, MAX_MESSAGE_BYTES, OPCODE } from "./frames";

/** A frame as the dashboard sends it: unmasked, with the length in the form asked for. */
function serverFrame(
  opcode: number,
  payload: Uint8Array,
  options: { fin?: boolean; length?: "7" | "16" | "64" } = {},
): Buffer {
  const fin = options.fin ?? true;
  const form =
    options.length ?? (payload.length < 126 ? "7" : payload.length < 65536 ? "16" : "64");
  const head = Buffer.alloc(form === "7" ? 2 : form === "16" ? 4 : 10);
  head[0] = (fin ? 0x80 : 0) | opcode;
  if (form === "7") head[1] = payload.length;
  else if (form === "16") {
    head[1] = 126;
    head.writeUInt16BE(payload.length, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([head, payload]);
}

const text = (s: string) => Buffer.from(s, "utf8");

describe("encodeFrame", () => {
  const mask = Uint8Array.from([1, 2, 3, 4]);

  it("masks a client's frame with the given key, with FIN set", () => {
    const frame = encodeFrame(OPCODE.text, text("hi"), mask);
    expect(frame[0]).toBe(0x81);
    expect(frame[1]).toBe(0x80 | 2);
    expect([...frame.subarray(2, 6)]).toEqual([1, 2, 3, 4]);
    expect([...frame.subarray(6)]).toEqual([0x68 ^ 1, 0x69 ^ 2]);
  });

  it("uses the 16-bit and 64-bit lengths", () => {
    const medium = encodeFrame(OPCODE.text, Buffer.alloc(300, 0x61), mask);
    expect(medium[1]).toBe(0x80 | 126);
    expect(medium.readUInt16BE(2)).toBe(300);
    expect(medium.length).toBe(2 + 2 + 4 + 300);
    const large = encodeFrame(OPCODE.text, Buffer.alloc(70_000, 0x61), mask);
    expect(large[1]).toBe(0x80 | 127);
    expect(large.readBigUInt64BE(2)).toBe(70_000n);
    expect(large.length).toBe(2 + 8 + 4 + 70_000);
  });

  it("writes a close frame with its code", () => {
    const frame = encodeClose(1009, mask);
    expect(frame[0]).toBe(0x88);
    expect(frame[1]).toBe(0x80 | 2);
    const code = Buffer.from([(frame[6] ?? 0) ^ 1, (frame[7] ?? 0) ^ 2]).readUInt16BE(0);
    expect(code).toBe(1009);
  });
});

describe("FrameDecoder", () => {
  it("decodes text, ping, pong and close frames", () => {
    const decoder = new FrameDecoder();
    const events = decoder.push(
      Buffer.concat([
        serverFrame(OPCODE.text, text("hello")),
        serverFrame(OPCODE.ping, text("p1")),
        serverFrame(OPCODE.pong, text("")),
        serverFrame(OPCODE.close, Buffer.from([0x03, 0xe8])),
      ]),
    );
    expect(events).toEqual([
      { type: "text", text: "hello" },
      { type: "ping", payload: text("p1") },
      { type: "pong" },
      { type: "close", code: 1000 },
    ]);
  });

  it("reads a close frame without a code", () => {
    expect(new FrameDecoder().push(serverFrame(OPCODE.close, Buffer.alloc(0)))).toEqual([
      { type: "close" },
    ]);
  });

  it("joins a text message from continuation frames, with a ping between them", () => {
    const events = new FrameDecoder().push(
      Buffer.concat([
        serverFrame(OPCODE.text, text("hel"), { fin: false }),
        serverFrame(OPCODE.ping, text("x")),
        serverFrame(OPCODE.continuation, text("lo "), { fin: false }),
        serverFrame(OPCODE.continuation, text("world")),
      ]),
    );
    expect(events).toEqual([
      { type: "ping", payload: text("x") },
      { type: "text", text: "hello world" },
    ]);
  });

  it("reads 7-, 16- and 64-bit lengths", () => {
    const decoder = new FrameDecoder();
    const short = "a".repeat(125);
    const medium = "b".repeat(126);
    const viaLong = "c".repeat(10);
    expect(
      decoder.push(
        Buffer.concat([
          serverFrame(OPCODE.text, text(short)),
          serverFrame(OPCODE.text, text(medium)),
          serverFrame(OPCODE.text, text(viaLong), { length: "64" }),
        ]),
      ),
    ).toEqual([
      { type: "text", text: short },
      { type: "text", text: medium },
      { type: "text", text: viaLong },
    ]);
  });

  it("takes a message of exactly 64 KiB, in a 64-bit length", () => {
    const full = "d".repeat(MAX_MESSAGE_BYTES);
    expect(new FrameDecoder().push(serverFrame(OPCODE.text, text(full)))).toEqual([
      { type: "text", text: full },
    ]);
  });

  it("fails with 1009 from the header of a message over 64 KiB, before its payload", () => {
    const frame = serverFrame(OPCODE.text, Buffer.alloc(MAX_MESSAGE_BYTES + 1, 0x61));
    const decoder = new FrameDecoder();
    expect(decoder.push(frame.subarray(0, 10))).toEqual([{ type: "fail", code: 1009 }]);
    expect(decoder.push(frame.subarray(10))).toEqual([]);
  });

  it("fails with 1009 when continuation frames pass 64 KiB together", () => {
    const half = Buffer.alloc(MAX_MESSAGE_BYTES / 2, 0x61);
    const decoder = new FrameDecoder();
    expect(decoder.push(serverFrame(OPCODE.text, half, { fin: false }))).toEqual([]);
    const second = serverFrame(OPCODE.continuation, Buffer.concat([half, text("!")]));
    expect(decoder.push(second.subarray(0, 4))).toEqual([{ type: "fail", code: 1009 }]);
  });

  it("fails with 1009 for a 64-bit length past what a number holds", () => {
    const head = Buffer.from([0x81, 127, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    expect(new FrameDecoder().push(head)).toEqual([{ type: "fail", code: 1009 }]);
  });

  it("reports a binary message without its content, and goes on", () => {
    const events = new FrameDecoder().push(
      Buffer.concat([
        serverFrame(OPCODE.binary, Buffer.from([1, 2]), { fin: false }),
        serverFrame(OPCODE.continuation, Buffer.from([3])),
        serverFrame(OPCODE.text, text("after")),
      ]),
    );
    expect(events).toEqual([{ type: "binary" }, { type: "text", text: "after" }]);
  });

  it("fails with 1002 on frames RFC 6455 forbids", () => {
    const masked = Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0x61]);
    const reserved = Buffer.from([0xc1, 0x00]);
    const unknownOpcode = Buffer.from([0x83, 0x00]);
    const longPing = serverFrame(OPCODE.ping, Buffer.alloc(126), { length: "16" });
    const fragmentedPing = serverFrame(OPCODE.ping, text("x"), { fin: false });
    const strayContinuation = serverFrame(OPCODE.continuation, text("x"));
    const textInsideText = Buffer.concat([
      serverFrame(OPCODE.text, text("a"), { fin: false }),
      serverFrame(OPCODE.text, text("b")),
    ]);
    for (const bytes of [
      masked,
      reserved,
      unknownOpcode,
      longPing,
      fragmentedPing,
      strayContinuation,
      textInsideText,
    ]) {
      expect(new FrameDecoder().push(bytes)).toEqual([{ type: "fail", code: 1002 }]);
    }
  });

  it("ignores everything after a close or a failure", () => {
    const decoder = new FrameDecoder();
    decoder.push(serverFrame(OPCODE.close, Buffer.alloc(0)));
    expect(decoder.push(serverFrame(OPCODE.text, text("late")))).toEqual([]);
  });

  describe("chunking", () => {
    const stream = Buffer.concat([
      serverFrame(OPCODE.text, text("héllo"), { fin: false }),
      serverFrame(OPCODE.ping, text("p")),
      serverFrame(OPCODE.continuation, text(" wörld")),
      serverFrame(OPCODE.text, text("m".repeat(300))),
      serverFrame(OPCODE.text, text("z".repeat(20)), { length: "64" }),
      serverFrame(OPCODE.binary, Buffer.from([9, 9, 9])),
      serverFrame(OPCODE.pong, Buffer.alloc(0)),
      serverFrame(OPCODE.text, Buffer.alloc(0)),
      serverFrame(OPCODE.close, Buffer.from([0x03, 0xe9])),
    ]);
    const whole = new FrameDecoder().push(stream);

    it("decodes the same whole as in pieces", () => {
      expect(whole).toEqual([
        { type: "ping", payload: text("p") },
        { type: "text", text: "héllo wörld" },
        { type: "text", text: "m".repeat(300) },
        { type: "text", text: "z".repeat(20) },
        { type: "binary" },
        { type: "pong" },
        { type: "text", text: "" },
        { type: "close", code: 1001 },
      ]);
    });

    it("decodes the same when split at every byte boundary", () => {
      for (let at = 0; at <= stream.length; at += 1) {
        const decoder = new FrameDecoder();
        const events = [
          ...decoder.push(stream.subarray(0, at)),
          ...decoder.push(stream.subarray(at)),
        ];
        expect(events, `split at ${at}`).toEqual(whole);
      }
    });

    it("decodes the same one byte at a time", () => {
      const decoder = new FrameDecoder();
      const events = [];
      for (let at = 0; at < stream.length; at += 1) {
        events.push(...decoder.push(stream.subarray(at, at + 1)));
      }
      expect(events).toEqual(whole);
    });

    it("fails with 1009 at the same point whatever the split", () => {
      const big = serverFrame(OPCODE.text, Buffer.alloc(MAX_MESSAGE_BYTES + 1, 0x61));
      for (let at = 0; at <= 10; at += 1) {
        const decoder = new FrameDecoder();
        const events = [...decoder.push(big.subarray(0, at)), ...decoder.push(big.subarray(at))];
        expect(events, `split at ${at}`).toEqual([{ type: "fail", code: 1009 }]);
      }
    });
  });
});
