import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { UVICORN_SAFE_FORWARDED_ALLOW_IPS } from "@opscrew/detect";
import { type ProjectFacts, ProjectFactsSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectCodeChangeSignals, deriveCodeChanges } from "../design/code-changes";
import {
  editDjangoTrustedProxy,
  editExpressTrustedProxy,
  editLaravelTrustedProxy,
  editUvicornTrustedProxy,
  trustedProxyEdit,
} from "./trusted-proxy";

function baseFacts(overrides: Partial<ProjectFacts> = {}): ProjectFacts {
  return ProjectFactsSchema.parse({
    name: "demo",
    appDir: ".",
    languages: ["typescript"],
    frameworks: [],
    packageManager: "npm",
    appKind: "api",
    platformExport: { platform: "none", evidence: [] },
    monorepo: false,
    services: [],
    envVars: [],
    build: {},
    docker: {},
    runtimeVersions: {},
    git: {},
    ...overrides,
  });
}

describe("trusted-proxy deterministic editors (never wildcard '*')", () => {
  it("configures Express when missing, replaces unsafe true/enable/'*', and is idempotent", () => {
    const missing =
      'import express from "express";\nconst app = express();\napp.get("/", () => {});\n';
    const added = editExpressTrustedProxy("src/server.ts", missing);
    expect(added.action).toBe("write");
    if (added.action === "write") {
      expect(added.content).toContain('app.set("trust proxy", ["loopback", "uniquelocal"]);');
      expect(added.content).not.toContain('"*"');
      expect(editExpressTrustedProxy("src/server.ts", added.content).action).toBe("none");
    }

    const unsafeTrue = 'const app = express();\napp.set("trust proxy", true);\n';
    const fixedTrue = editExpressTrustedProxy("src/server.js", unsafeTrue);
    expect(fixedTrue.action).toBe("write");
    if (fixedTrue.action === "write") {
      expect(fixedTrue.content).toBe(
        'const app = express();\napp.set("trust proxy", ["loopback", "uniquelocal"]);\n',
      );
    }

    const unsafeEnable = "const app = express();\napp.enable('trust proxy');\n";
    const fixedEnable = editExpressTrustedProxy("src/server.js", unsafeEnable);
    expect(fixedEnable.action).toBe("write");
    if (fixedEnable.action === "write") {
      expect(fixedEnable.content).toBe(
        `const app = express();\napp.set('trust proxy', ["loopback", "uniquelocal"]);\n`,
      );
    }

    const unsafeStar = 'const app = express();\napp.set("trust proxy", "*");\n';
    const fixedStar = editExpressTrustedProxy("src/server.js", unsafeStar);
    expect(fixedStar.action).toBe("write");
    if (fixedStar.action === "write") {
      expect(fixedStar.content).toBe(
        'const app = express();\napp.set("trust proxy", ["loopback", "uniquelocal"]);\n',
      );
    }
  });

  it("configures Laravel 11+ bootstrap/app.php and Laravel 10 TrustProxies.php safely and replaces '*'", () => {
    const bootMissing = [
      "<?php",
      "return Application::configure(basePath: dirname(__DIR__))",
      "    ->withMiddleware(function (Middleware $middleware) {",
      "        //",
      "    })",
      "    ->create();",
      "",
    ].join("\n");
    const bootAdded = editLaravelTrustedProxy("bootstrap/app.php", bootMissing);
    expect(bootAdded.action).toBe("write");
    if (bootAdded.action === "write") {
      expect(bootAdded.content).toContain(
        "$middleware->trustProxies(at: ['127.0.0.1/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']);",
      );
      expect(bootAdded.content).not.toContain("'*'");
      expect(editLaravelTrustedProxy("bootstrap/app.php", bootAdded.content).action).toBe("none");
    }

    const bootStar =
      "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withMiddleware(function (Middleware $middleware) {\n        $middleware->trustProxies(at: '*');\n    })\n    ->create();\n";
    const bootFixed = editLaravelTrustedProxy("bootstrap/app.php", bootStar);
    expect(bootFixed.action).toBe("write");
    if (bootFixed.action === "write") {
      expect(bootFixed.content).toContain("'172.16.0.0/12'");
      expect(bootFixed.content).not.toContain("'*'");
    }

    const legacyStar =
      "<?php\nclass TrustProxies extends Middleware\n{\n    protected $proxies = '*';\n}\n";
    const legacyFixed = editLaravelTrustedProxy("app/Http/Middleware/TrustProxies.php", legacyStar);
    expect(legacyFixed.action).toBe("write");
    if (legacyFixed.action === "write") {
      expect(legacyFixed.content).toContain(
        "protected $proxies = ['127.0.0.1/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'];",
      );
      expect(
        editLaravelTrustedProxy("app/Http/Middleware/TrustProxies.php", legacyFixed.content).action,
      ).toBe("none");
    }
  });

  it("configures Django SECURE_PROXY_SSL_HEADER when missing or None and is idempotent", () => {
    const missing = "DEBUG = False\nALLOWED_HOSTS = ['example.com']\n";
    const added = editDjangoTrustedProxy("proj/settings.py", missing);
    expect(added.action).toBe("write");
    if (added.action === "write") {
      expect(added.content).toContain(
        'SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")',
      );
      expect(editDjangoTrustedProxy("proj/settings.py", added.content).action).toBe("none");
    }

    const noneSetting = "SECURE_PROXY_SSL_HEADER = None\n";
    const replaced = editDjangoTrustedProxy("proj/settings.py", noneSetting);
    expect(replaced.action).toBe("write");
    if (replaced.action === "write") {
      expect(replaced.content).toBe(
        'SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")\n',
      );
    }
  });

  it("configures uvicorn in Python uvicorn.run() and Dockerfiles safely, replacing wildcard '*'", () => {
    const pyMissing = 'uvicorn.run(app, host="0.0.0.0", port=8000)\n';
    const pyAdded = editUvicornTrustedProxy("main.py", pyMissing);
    expect(pyAdded.action).toBe("write");
    if (pyAdded.action === "write") {
      expect(pyAdded.content).toContain(
        `proxy_headers=True, forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`,
      );
      expect(editUvicornTrustedProxy("main.py", pyAdded.content).action).toBe("none");
    }

    const pyStar =
      'uvicorn.run(app, host="0.0.0.0", port=8000, proxy_headers=True, forwarded_allow_ips="*")\n';
    const pyFixed = editUvicornTrustedProxy("main.py", pyStar);
    expect(pyFixed.action).toBe("write");
    if (pyFixed.action === "write") {
      expect(pyFixed.content).toContain(
        `forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`,
      );
      expect(pyFixed.content).not.toContain('forwarded_allow_ips="*"');
    }

    const dfMissing =
      'FROM python:3.12\nCMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]\n';
    const dfAdded = editUvicornTrustedProxy("Dockerfile", dfMissing);
    expect(dfAdded.action).toBe("write");
    if (dfAdded.action === "write") {
      expect(dfAdded.content).toContain(
        `"--proxy-headers", "--forwarded-allow-ips", "${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`,
      );
      expect(editUvicornTrustedProxy("Dockerfile", dfAdded.content).action).toBe("none");
    }

    const dfStar =
      'FROM python:3.12\nENV FORWARDED_ALLOW_IPS=*\nCMD ["uvicorn", "main:app", "--proxy-headers", "--forwarded-allow-ips", "*"]\n';
    const dfFixed = editUvicornTrustedProxy("Dockerfile", dfStar);
    expect(dfFixed.action).toBe("write");
    if (dfFixed.action === "write") {
      expect(dfFixed.content).toContain(
        `ENV FORWARDED_ALLOW_IPS=${UVICORN_SAFE_FORWARDED_ALLOW_IPS}`,
      );
      expect(dfFixed.content).toContain(
        `"--forwarded-allow-ips", "${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`,
      );
      expect(dfFixed.content).not.toContain('"*"');
    }
  });
});

describe("design + adapt trusted-proxy pipeline integration", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "opscrew-adapt-proxy-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("derives trusted-proxy change for unsafe Express and skips already-safe Express", async () => {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(
      path.join(root, "src", "index.ts"),
      'import express from "express";\nconst app = express();\napp.set("trust proxy", true);\n',
      "utf8",
    );
    const facts = baseFacts({ frameworks: [{ name: "express", path: "." }] });
    const signals = await collectCodeChangeSignals(root, facts);
    const changes = deriveCodeChanges(facts, "generated-dockerfile", undefined, signals);
    const proxyChange = changes.find((c) => c.kind === "trusted-proxy");
    expect(proxyChange).toMatchObject({
      id: "trusted-proxy",
      kind: "trusted-proxy",
      path: "src/index.ts",
    });
    expect(proxyChange?.reason).toContain('never wildcard "*"');

    const edit = await trustedProxyEdit(root, "src/index.ts", facts);
    expect(edit.action).toBe("write");
    if (edit.action === "write") {
      await writeFile(path.join(root, "src", "index.ts"), edit.content, "utf8");
    }

    const afterSignals = await collectCodeChangeSignals(root, facts);
    const afterChanges = deriveCodeChanges(facts, "generated-dockerfile", undefined, afterSignals);
    expect(afterChanges.find((c) => c.kind === "trusted-proxy")).toBeUndefined();
  });
});
