import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { removeUnrendered } from "./managed-files";

const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("removeUnrendered", () => {
  it("removes only the files OpsCrew owns that this run did not render", async () => {
    const dir = await mkdtemp(
      path.join(process.env.OPSCREW_TEST_TMP ?? tmpdir(), "managed-files-"),
    );
    dirs.push(dir);
    for (const name of [
      "compute.tf",
      "custom-domain.tf",
      "edge.tf",
      "mine.tf",
      "terraform.tfstate",
    ]) {
      await writeFile(path.join(dir, name), "", "utf8");
    }
    const removed = await removeUnrendered(
      dir,
      ["compute.tf", "custom-domain.tf", "edge.tf"],
      ["compute.tf", "edge.tf"],
    );
    expect(removed).toEqual(["custom-domain.tf"]);
    expect((await readdir(dir)).sort()).toEqual([
      "compute.tf",
      "edge.tf",
      "mine.tf",
      "terraform.tfstate",
    ]);
  });
});
