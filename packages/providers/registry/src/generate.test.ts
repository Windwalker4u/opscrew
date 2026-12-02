import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { CloudProviderDeclaration } from "@opscrew/contracts";
import { afterAll, describe, expect, it } from "vitest";
import {
  collectDeclarations,
  GENERATED,
  listProviderDirs,
  registryDependencies,
  renderContractsList,
  renderRegistryList,
} from "../../../../scripts/gen-providers";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const FIXTURE = join(ROOT, "scripts", "__fixtures__", "provider-fixture");
const PROVIDERS = join(ROOT, "packages", "providers");
const STALE = "run `pnpm gen:providers`";

const read = (path: string) => readFileSync(path, "utf8");
const slash = (path: string) => path.split(sep).join("/");

const tmp = mkdtempSync(join(tmpdir(), "opscrew-gen-providers-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

let copies = 0;

/**
 * A copy of the files of the fixture package the generator reads (`package.json` and
 * `src/declaration.ts`) in a new temporary folder, with either edited.
 */
function copyFixture(edit: {
  declaration?: (text: string) => string;
  packageJson?: (pkg: Record<string, unknown>) => Record<string, unknown>;
}): string {
  copies += 1;
  const dir = join(tmp, `provider-${copies}`);
  mkdirSync(join(dir, "src"), { recursive: true });
  const declaration = read(join(FIXTURE, "src", "declaration.ts"));
  writeFileSync(join(dir, "src", "declaration.ts"), edit.declaration?.(declaration) ?? declaration);
  const pkg = JSON.parse(read(join(FIXTURE, "package.json"))) as Record<string, unknown>;
  writeFileSync(
    join(dir, "package.json"),
    `${JSON.stringify(edit.packageJson?.(pkg) ?? pkg, null, 2)}\n`,
  );
  return dir;
}

/** A fixture copy whose declaration has `id` and `order`, and whose package is named to match. */
function copyAs(id: string, order = 9000): string {
  return copyFixture({
    declaration: (text) =>
      text.replace('id: "fixturecloud"', `id: "${id}"`).replace("order: 9000", `order: ${order}`),
    packageJson: (pkg) => ({ ...pkg, name: `@opscrew/provider-${id}` }),
  });
}

/** The error `collectDeclarations(dirs)` refuses them with. */
async function refusal(dirs: string[]): Promise<string> {
  try {
    await collectDeclarations(dirs);
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("collectDeclarations accepted the folders");
}

describe("collectDeclarations", () => {
  it("collects the fixture provider's declaration as plain data", async () => {
    const [declaration, ...rest] = await collectDeclarations([FIXTURE]);
    expect(rest).toEqual([]);
    expect(declaration).toMatchObject({
      contractVersion: 1,
      id: "fixturecloud",
      order: 9000,
      credentials: { envPrefixes: ["FIXTURECLOUD"] },
    });
    expect(declaration?.credentials.redaction[0]?.pattern).toBeInstanceOf(RegExp);
  });

  it("skips a folder without src/declaration.ts (the registry, the managed clouds)", async () => {
    const declarations = await collectDeclarations([
      join(PROVIDERS, "registry"),
      join(PROVIDERS, "aws"),
      FIXTURE,
    ]);
    expect(declarations.map(({ id }) => id)).toEqual(["fixturecloud"]);
  });

  it("lists every provider folder but the registry", () => {
    const dirs = listProviderDirs(PROVIDERS);
    expect(dirs).toContain(join(PROVIDERS, "aws"));
    expect(dirs).not.toContain(join(PROVIDERS, "registry"));
    expect(dirs).toEqual([...dirs].sort());
  });

  it("sorts the providers by order, then id", async () => {
    const early = copyAs("earlycloud", 5);
    const forward = await collectDeclarations([FIXTURE, early]);
    const backward = await collectDeclarations([early, FIXTURE]);
    expect(forward.map(({ id }) => id)).toEqual(["earlycloud", "fixturecloud"]);
    expect(backward).toEqual(forward);
  });

  describe("refuses, naming the folder and the fix", () => {
    it.each([
      ["upper case", "Fixturecloud"],
      ["a dash", "fixture-cloud"],
      ["one letter", "f"],
      ["a leading digit", "9cloud"],
      ["over 31 characters", `f${"x".repeat(31)}`],
    ])("an id with %s", async (_what, id) => {
      const dir = copyAs(id);
      const message = await refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain(`"${id}"`);
      expect(message).toContain("lower-case letters and digits");
      expect(message).toContain("Fix:");
    });

    it.each([
      "own",
      "portainer",
      "localhost",
      "hosting",
      "aws",
      "azure",
      "gcp",
      "cloudflare",
      "github",
    ])("the reserved id %s", async (id) => {
      const dir = copyAs(id);
      const message = await refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain(`"${id}" is reserved`);
      expect(message).toContain("Fix:");
    });

    it("two packages with the same id", async () => {
      const first = copyAs("twincloud", 9001);
      const second = copyAs("twincloud", 9002);
      const message = await refusal([first, second]);
      expect(message).toContain(
        `${slash(first)} and ${slash(second)} both declare the id "twincloud"`,
      );
      expect(message).toContain("Fix:");
    });

    it("two providers with the same order", async () => {
      const other = copyAs("othercloud", 9000);
      const message = await refusal([FIXTURE, other]);
      // A folder inside the repository is named from its root.
      expect(message).toContain(
        `scripts/__fixtures__/provider-fixture and ${slash(other)} both have order 9000`,
      );
      expect(message).toContain("Fix:");
    });

    it.each(["0", "-1", "1.5"])("the order %s", async (order) => {
      const dir = copyFixture({
        declaration: (text) => text.replace("order: 9000", `order: ${order}`),
      });
      const message = await refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain(`order ${order} must be a positive integer`);
      expect(message).toContain("Fix:");
    });

    it("a package that isn't private", async () => {
      const dir = copyFixture({ packageJson: ({ private: _, ...pkg }) => pkg });
      const message = await refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain('"private": true');
      expect(message).toContain("Fix:");
    });

    it("a package name that doesn't match the id", async () => {
      const dir = copyFixture({
        packageJson: (pkg) => ({ ...pkg, name: "@opscrew/provider-othercloud" }),
      });
      const message = await refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain('"@opscrew/provider-othercloud"');
      expect(message).toContain('name it "@opscrew/provider-fixturecloud"');
    });

    it("a prefix that isn't upper case", async () => {
      const dir = copyFixture({
        declaration: (text) =>
          text.replace('envPrefixes: ["FIXTURECLOUD"]', 'envPrefixes: ["Fixturecloud"]'),
      });
      const message = await refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain('"Fixturecloud" must be upper case');
      expect(message).toContain("Fix:");
    });

    it("a redaction pattern without the g flag", async () => {
      const dir = copyFixture({
        declaration: (text) => text.replace("{40}\\b/g,", "{40}\\b/,"),
      });
      const message = await refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain("fixturecloud-token");
      expect(message).toContain("g flag");
    });

    it.each([
      ['import { writeFileSync } from "node:fs";', "a named import"],
      ['import "node:fs";', "a side-effect import"],
      ['import fs from "node:fs";', "a default import"],
      ['import * as fs from "node:fs";', "a namespace import"],
      ['import { type ProviderSamples } from "@opscrew/contracts";', "an inline type import"],
      ['export { definition } from "./definition";', "a re-export"],
      ['export * from "./definition";', "a star re-export"],
      ['const fs = await import("node:fs");', "a dynamic import"],
      ['const fs = require("node:fs");', "a require"],
    ])("a runtime import in declaration.ts: %s (%s)", async (line) => {
      const dir = copyFixture({ declaration: (text) => `${line}\n${text}` });
      const message = await refusal([dir]);
      expect(message).toContain(slash(dir));
      expect(message).toContain("`import type` only");
      expect(message).toContain(line);
      expect(message).toContain("Fix:");
    });

    it("a runtime import without running it", async () => {
      const marker = join(tmp, "ran.txt");
      const dir = copyFixture({
        declaration: (text) =>
          `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(marker)}, "ran");\n${text}`,
      });
      await refusal([dir]);
      expect(existsSync(marker)).toBe(false);
    });

    it("every problem at once", async () => {
      const bad = copyAs("Bad", 9001);
      const reserved = copyAs("own", 9002);
      const message = await refusal([bad, reserved]);
      expect(message).toContain(slash(bad));
      expect(message).toContain(slash(reserved));
    });
  });

  it("accepts comments that mention imports", async () => {
    const dir = copyFixture({
      declaration: (text) => `// import { x } from "y";\n/* require("z") */\n${text}`,
    });
    await expect(collectDeclarations([dir])).resolves.toHaveLength(1);
  });
});

describe("the rendered outputs", () => {
  it("name the fixture provider in each one", async () => {
    const declarations = await collectDeclarations([FIXTURE]);
    const contracts = renderContractsList(declarations);
    expect(contracts).toContain(
      'export const CLOUD_PROVIDER_IDS = [\n  "fixturecloud",\n] as const;',
    );
    expect(contracts).toContain('id: "fixturecloud",');
    expect(contracts).toContain('sample: "fxc_{{alnum:40}}",');

    const registry = renderRegistryList(declarations);
    expect(registry).toContain(
      'import { definition as fixturecloudDefinition } from "@opscrew/provider-fixturecloud";',
    );
    expect(registry).toContain("  fixturecloudDefinition,\n");

    const pkg = JSON.parse(read(join(PROVIDERS, "registry", "package.json")));
    const { dependencies } = registryDependencies(declarations, pkg);
    expect(dependencies?.["@opscrew/provider-fixturecloud"]).toBe("workspace:*");
  });

  it("write the contracts list as a module whose data equals the declarations", async () => {
    const declarations = await collectDeclarations([FIXTURE, copyAs("earlycloud", 5)]);
    // Its one import is `import type`, so the module loads without the contracts beside it.
    const dir = join(tmp, "contracts", "generated");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "cloud-providers.ts");
    writeFileSync(file, renderContractsList(declarations));
    const list = (await import(pathToFileURL(file).href)) as {
      CLOUD_PROVIDER_IDS: readonly string[];
      CLOUD_PROVIDER_DECLARATIONS: readonly CloudProviderDeclaration[];
    };
    expect(list.CLOUD_PROVIDER_IDS).toEqual(["earlycloud", "fixturecloud"]);
    expect(list.CLOUD_PROVIDER_DECLARATIONS).toEqual(declarations);
  });

  it("keep the registry's other dependencies and drop removed providers", async () => {
    const declarations = await collectDeclarations([FIXTURE]);
    const pkg = {
      name: "@opscrew/providers",
      dependencies: {
        zod: "^4",
        "@opscrew/provider-gonecloud": "workspace:*",
        "@opscrew/core": "workspace:*",
      },
      devDependencies: { vitest: "^5" },
    };
    const updated = registryDependencies(declarations, pkg);
    expect(Object.keys(updated)).toEqual(["name", "dependencies", "devDependencies"]);
    expect(updated.dependencies).toEqual({
      "@opscrew/core": "workspace:*",
      "@opscrew/provider-fixturecloud": "workspace:*",
      zod: "^4",
    });
    expect(Object.keys(updated.dependencies ?? {})).toEqual([
      "@opscrew/core",
      "@opscrew/provider-fixturecloud",
      "zod",
    ]);
    expect(pkg.dependencies).toHaveProperty("@opscrew/provider-gonecloud");
  });

  it("leave the registry's package.json as it is for the providers it names", () => {
    const file = join(PROVIDERS, "registry", "package.json");
    const pkg = JSON.parse(read(file)) as { dependencies: Record<string, string> };
    const declarations = Object.keys(pkg.dependencies)
      .filter((name) => name.startsWith("@opscrew/provider-"))
      .map((name, index) => ({
        contractVersion: 1 as const,
        id: name.slice("@opscrew/provider-".length),
        order: (index + 1) * 10,
        defaultImage: "ubuntu",
        credentials: { envPrefixes: [], redaction: [] },
        agentPolicy: { commands: [], configDirs: [] },
      }));
    expect(`${JSON.stringify(registryDependencies(declarations, pkg), null, 2)}\n`).toBe(
      read(file),
    );
  });

  it("are the same bytes on every run, with LF line endings", async () => {
    const declarations = await collectDeclarations([FIXTURE, copyAs("earlycloud", 5)]);
    const again = await collectDeclarations([copyAs("earlycloud", 5), FIXTURE]);
    for (const render of [renderContractsList, renderRegistryList]) {
      expect(render(again)).toBe(render(declarations));
      expect(render(declarations)).not.toContain("\r");
    }
    expect(renderContractsList([...declarations].reverse())).toBe(
      renderContractsList(declarations),
    );
  });

  it("write a regular expression as its literal", async () => {
    const [declaration] = await collectDeclarations([FIXTURE]);
    const pattern = declaration?.credentials.redaction[0]?.pattern;
    expect(renderContractsList(declaration ? [declaration] : [])).toContain(
      `pattern: ${pattern?.toString()},`,
    );
  });
});

const committed = [GENERATED.contracts, GENERATED.registry].map((path) => join(ROOT, path));

describe("the committed generated files", () => {
  it.skipIf(!committed.every((file) => existsSync(file)))(
    "equal the rendering of the real providers, without the fixture",
    async () => {
      const declarations = await collectDeclarations(listProviderDirs(PROVIDERS));
      const [contracts = "", registry = ""] = committed;
      expect(renderContractsList(declarations), STALE).toBe(read(contracts));
      expect(renderRegistryList(declarations), STALE).toBe(read(registry));
      const packageFile = join(ROOT, GENERATED.registryPackage);
      const pkg = JSON.parse(read(packageFile));
      expect(`${JSON.stringify(registryDependencies(declarations, pkg), null, 2)}\n`, STALE).toBe(
        read(packageFile),
      );
    },
  );
});
