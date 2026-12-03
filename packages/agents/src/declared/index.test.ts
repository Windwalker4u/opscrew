import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tempDir } from "@opscrew/core/testing";
import { ArtifactError } from "@opscrew/plan-schema";
import { describe, expect, it } from "vitest";
import { readDeclared } from "./index";

describe("readDeclared", () => {
  async function fragment(text?: string): Promise<string> {
    const dir = await tempDir("opscrew-declared-");
    const file = join(dir, "opscrew", "declared.yaml");
    if (text !== undefined) {
      await mkdir(join(dir, "opscrew"), { recursive: true });
      await writeFile(file, text);
    }
    return file;
  }

  it("is undefined without the file", async () => {
    expect(await readDeclared({ declared: await fragment() })).toBeUndefined();
  });

  it("reads the fragment", async () => {
    const file = await fragment("schemaVersion: 1\napp:\n  port: 8080\n");
    expect(await readDeclared({ declared: file })).toEqual({
      schemaVersion: 1,
      app: { port: 8080 },
    });
  });

  it("refuses an invalid fragment with the file, the field and what to do", async () => {
    const file = await fragment("schemaVersion: 1\napp:\n  prot: 8080\ntarget: {}\n");
    const error = await readDeclared({ declared: file }).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ArtifactError);
    expect((error as ArtifactError).message).toContain(`${file} is not valid:`);
    expect((error as ArtifactError).issues).toEqual([
      { path: "app.prot", message: "is not a known field (check the spelling or remove it)" },
      { path: "target", message: "is set by design, not declared; remove it" },
    ]);
    expect((error as ArtifactError).hint).toContain("Fix the field shown above");
  });
});
