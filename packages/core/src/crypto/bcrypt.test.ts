import { describe, expect, it } from "vitest";
import {
  formatHtpasswdLine,
  hashBasicAuthPassword,
  isBcryptHash,
  verifyBcryptHash,
} from "./bcrypt";

describe("bcrypt (055 HTTP Basic Auth)", () => {
  // Official OpenBSD / crypt_blowfish test vectors (Provos & Mazières).
  const OPENBSD_VECTORS: readonly [string, string][] = [
    ["", "$2a$06$DCq7YPn5Rq63x1Lad4cll.TV4S6ytwfsfvkgY8jIucDrjc8deX1s."],
    ["a", "$2a$06$m0CrhHm10qJ3lXRY.5zDGO3rS2KdeeWLuGmsfGlMfOxih58VYVfxe"],
    ["abc", "$2a$06$If6bvum7DFjUnE9p2uDeDu0YHzrHM6tf.iqN8.yx.jNN1ILEf7h0i"],
    ["abcdefghijklmnopqrstuvwxyz", "$2a$06$.rCVZVOThsIa97pEDOxvGuRRgzG64bvtJ0938xuqzv18d3ZpQhstC"],
    [
      "~!@#$%^&*()      ~!@#$%^&*()PNBFRD",
      "$2a$06$fPIsBO8qRqkjj273rfaOI.HtSV9jLDpTbZn782DC6/t7qT67P6FfO",
    ],
    ["U*U", "$2a$05$CCCCCCCCCCCCCCCCCCCCC.E5YPO9kmyuRGyh0XouQYb4YMJKvyOeW"],
    ["U*U*", "$2a$05$CCCCCCCCCCCCCCCCCCCCC.VGOzA784oUp/Z0DY336zx7pLYAy0lwK"],
    ["U*U*U", "$2a$05$XXXXXXXXXXXXXXXXXXXXXOAcXxm9kjPGEMsLznoKqmqw7tc8WCx4a"],
    ["", "$2a$05$CCCCCCCCCCCCCCCCCCCCC.7uG0VCzI2bS7j6ymqJi9CdcdxiRTWNy"],
    ["ππππππππ", "$2b$10$.TtQJ4Jr6isd4Hp.mVfZeuh6Gws4rOQ/vdBczhDx.19NFK0Y84Dle"],
  ];

  it("matches official OpenBSD / crypt_blowfish bcrypt test vectors", () => {
    for (const [password, expected] of OPENBSD_VECTORS) {
      expect(verifyBcryptHash(password, expected), `vector for ${JSON.stringify(password)}`).toBe(
        true,
      );
      expect(verifyBcryptHash(`${password}!`, expected)).toBe(false);
    }
  });

  it("generates valid $2b$ hashes locally and verifies them", () => {
    const hash = hashBasicAuthPassword("correct-horse-battery-staple", { cost: 10 });
    expect(hash).toMatch(/^\$2b\$10\$[./A-Za-z0-9]{53}$/);
    expect(hash).toHaveLength(60);
    expect(isBcryptHash(hash)).toBe(true);
    expect(verifyBcryptHash("correct-horse-battery-staple", hash)).toBe(true);
    expect(verifyBcryptHash("wrong-password", hash)).toBe(false);
  });

  it("produces deterministic output when given a fixed 16-byte salt", () => {
    const salt = new Uint8Array(16).fill(0x42);
    const a = hashBasicAuthPassword("preview-pass", { cost: 10, salt });
    const b = hashBasicAuthPassword("preview-pass", { cost: 10, salt });
    expect(a).toBe(b);
    expect(verifyBcryptHash("preview-pass", a)).toBe(true);
  });

  it("rejects empty passwords, >72-byte passwords, and out-of-range costs", () => {
    expect(() => hashBasicAuthPassword("")).toThrow(/must not be empty/);
    expect(() => hashBasicAuthPassword("a".repeat(73))).toThrow(/72 bytes/);
    expect(() => hashBasicAuthPassword("valid-pass", { cost: 9 })).toThrow(/10 to 14/);
    expect(() => hashBasicAuthPassword("valid-pass", { cost: 15 })).toThrow(/10 to 14/);
  });

  it("isBcryptHash rejects plaintext, APR1-MD5, and weak bcrypt costs (<10)", () => {
    expect(isBcryptHash("plaintext")).toBe(false);
    expect(isBcryptHash("$apr1$xyz$abcdef")).toBe(false);
    expect(isBcryptHash("$2a$06$DCq7YPn5Rq63x1Lad4cll.TV4S6ytwfsfvkgY8jIucDrjc8deX1s.")).toBe(
      false,
    );
    expect(isBcryptHash("$2b$10$nOUIs5kJ7naTuTFkBy1veuK0kSxUFXfuaOKdOKf9xYT0KKIGSJwFa")).toBe(true);
    expect(isBcryptHash("$2y$12$nOUIs5kJ7naTuTFkBy1veuK0kSxUFXfuaOKdOKf9xYT0KKIGSJwFa")).toBe(true);
  });

  it("formatHtpasswdLine validates username and bcrypt hash", () => {
    const hash = "$2b$10$nOUIs5kJ7naTuTFkBy1veuK0kSxUFXfuaOKdOKf9xYT0KKIGSJwFa";
    expect(formatHtpasswdLine("preview", hash)).toBe(`preview:${hash}\n`);
    expect(() => formatHtpasswdLine("bad:user", hash)).toThrow(/Invalid HTTP Basic Auth username/);
    expect(() => formatHtpasswdLine("preview", "not-a-hash")).toThrow(/bcrypt password hash/);
  });
});
