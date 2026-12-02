import { describe, expect, it } from "vitest";
import { FAKE_SECRET_KINDS, fakeSecret, fakeToken } from "./fake-secrets";

describe("fakeSecret", () => {
  it("makes an Azure DevOps PAT: 84 characters, FAKE first, AZDO after the first 76", () => {
    const pat = fakeSecret("azure-devops-token");
    expect(pat).toMatch(/^FAKE[A-Za-z0-9]{72}AZDO[A-Za-z0-9]{4}$/);
    expect(fakeSecret("azure-devops-token", "other")).not.toBe(pat);
  });
});

describe("fakeToken", () => {
  it.each([
    ["hex", /^[0-9a-f]{64}$/],
    ["alnum", /^FAKE[A-Za-z0-9]{60}$/],
    ["upper", /^FAKE[A-Z]{60}$/],
    ["digits", /^[0-9]{64}$/],
    ["base64url", /^FAKE[A-Za-z0-9_-]{60}$/],
  ])("fills {{%s:N}} with N characters of its alphabet", (kind, shape) => {
    expect(fakeToken(`{{${kind}:64}}`)).toMatch(shape);
  });

  it("keeps the text around the placeholders and fills each one", () => {
    const token = fakeToken("dop_v1_{{hex:64}}");
    expect(token).toMatch(/^dop_v1_[0-9a-f]{64}$/);
    const pair = fakeToken("id={{digits:6}}, key={{alnum:12}}!");
    expect(pair).toMatch(/^id=[0-9]{6}, key=FAKE[A-Za-z0-9]{8}!$/);
    expect(fakeToken("no placeholder")).toBe("no placeholder");
  });

  it("is deterministic per template and seed", () => {
    expect(fakeToken("x_{{alnum:40}}")).toBe(fakeToken("x_{{alnum:40}}"));
    expect(fakeToken("x_{{alnum:40}}", "other")).not.toBe(fakeToken("x_{{alnum:40}}"));
    expect(fakeToken("{{hex:32}}{{hex:32}}").slice(0, 32)).not.toBe(
      fakeToken("{{hex:32}}{{hex:32}}").slice(32),
    );
  });

  it("leaves fakeSecret's kinds as they are", () => {
    expect(FAKE_SECRET_KINDS).toContain("digitalocean-token");
    expect(fakeSecret("github-token")).toMatch(/^ghp_FAKE[A-Za-z0-9]{32}$/);
  });
});
