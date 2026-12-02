import { describe, expect, it } from "vitest";
import { isLocalUrl } from "./local-url";

describe("isLocalUrl", () => {
  it.each([
    "http://localhost:11434/v1",
    "http://LOCALHOST:1234/v1",
    "http://127.0.0.1:8000/v1",
    "http://127.5.6.7/v1",
    "http://10.1.2.3:8080/v1",
    "http://172.16.0.1/v1",
    "http://172.31.255.255/v1",
    "http://192.168.1.10:11434/v1",
    "http://[::1]:8000/v1",
    "http://[fc00::1]/v1",
    "http://[fd12:3456::1]/v1",
    "http://2130706433/v1",
  ])("treats %s as local", (url) => {
    expect(isLocalUrl(new URL(url))).toBe(true);
  });

  it.each([
    "https://openrouter.ai/api/v1",
    "https://api.example.com/v1",
    "http://8.8.8.8/v1",
    "http://11.0.0.1/v1",
    "http://172.15.255.255/v1",
    "http://172.32.0.1/v1",
    "http://192.169.0.1/v1",
    "http://[2001:db8::1]/v1",
    "http://[fe80::1]/v1",
    "http://localhost.example.com/v1",
    "http://127.0.0.1.nip.io/v1",
  ])("treats %s as not local", (url) => {
    expect(isLocalUrl(new URL(url))).toBe(false);
  });
});
