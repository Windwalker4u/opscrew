import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { type ProjectFacts, ProjectFactsSchema } from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  detectTrustedProxy,
  inspectDjangoTrustedProxy,
  inspectExpressTrustedProxy,
  inspectLaravelTrustedProxy,
  inspectUvicornTrustedProxy,
  UVICORN_SAFE_FORWARDED_ALLOW_IPS,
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

describe("trusted-proxy inspectors (already configured vs missing vs unsafe wildcard)", () => {
  it("inspects Express trust proxy states accurately", () => {
    expect(
      inspectExpressTrustedProxy('import express from "express";\nconst app = express();\n'),
    ).toMatchObject({
      state: "missing",
    });
    expect(
      inspectExpressTrustedProxy('const app = express();\napp.set("trust proxy", true);\n'),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectExpressTrustedProxy('const app = express();\napp.enable("trust proxy");\n'),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectExpressTrustedProxy('const app = express();\napp.set("trust proxy", "*");\n'),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectExpressTrustedProxy(
        'const app = express();\napp.set("trust proxy", ["loopback", "uniquelocal"]);\n',
      ),
    ).toMatchObject({ state: "safe" });
    expect(
      inspectExpressTrustedProxy('const app = express();\napp.set("trust proxy", 1);\n'),
    ).toMatchObject({ state: "safe" });
  });

  it("inspects Laravel 11+ bootstrap/app.php and legacy TrustProxies.php", () => {
    const bootMissing = `<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n  })\n  ->create();\n`;
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", bootMissing)).toMatchObject({
      state: "missing",
    });

    const bootWildcard = `<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n    $middleware->trustProxies(at: '*');\n  })\n  ->create();\n`;
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", bootWildcard)).toMatchObject({
      state: "unsafe-wildcard",
    });

    const bootSafe = `<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n    $middleware->trustProxies(at: ['172.16.0.0/12']);\n  })\n  ->create();\n`;
    expect(inspectLaravelTrustedProxy("bootstrap/app.php", bootSafe)).toMatchObject({
      state: "safe",
    });

    expect(
      inspectLaravelTrustedProxy(
        "app/Http/Middleware/TrustProxies.php",
        "<?php\nclass TrustProxies extends Middleware { protected $proxies = '*'; }\n",
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectLaravelTrustedProxy(
        "app/Http/Middleware/TrustProxies.php",
        "<?php\nclass TrustProxies extends Middleware { protected $proxies; }\n",
      ),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectLaravelTrustedProxy(
        "app/Http/Middleware/TrustProxies.php",
        "<?php\nclass TrustProxies extends Middleware { protected $proxies = ['10.0.0.0/8']; }\n",
      ),
    ).toMatchObject({ state: "safe" });
  });

  it("inspects Django SECURE_PROXY_SSL_HEADER", () => {
    expect(inspectDjangoTrustedProxy("DEBUG = False\n")).toMatchObject({ state: "missing" });
    expect(inspectDjangoTrustedProxy("SECURE_PROXY_SSL_HEADER = None\n")).toMatchObject({
      state: "missing",
    });
    expect(
      inspectDjangoTrustedProxy('SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")\n'),
    ).toMatchObject({ state: "safe" });
  });

  it("inspects uvicorn in Python entrypoints and Dockerfiles", () => {
    expect(
      inspectUvicornTrustedProxy("main.py", 'uvicorn.run(app, host="0.0.0.0", port=8000)\n'),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectUvicornTrustedProxy(
        "main.py",
        'uvicorn.run(app, host="0.0.0.0", port=8000, proxy_headers=True, forwarded_allow_ips="*")\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectUvicornTrustedProxy(
        "main.py",
        `uvicorn.run(app, host="0.0.0.0", port=8000, proxy_headers=True, forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}")\n`,
      ),
    ).toMatchObject({ state: "safe" });

    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nCMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]\n',
      ),
    ).toMatchObject({ state: "missing" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nCMD ["uvicorn", "main:app", "--proxy-headers", "--forwarded-allow-ips", "*"]\n',
      ),
    ).toMatchObject({ state: "unsafe-wildcard" });
    expect(
      inspectUvicornTrustedProxy(
        "Dockerfile",
        `FROM python:3.12\nCMD ["uvicorn", "main:app", "--proxy-headers", "--forwarded-allow-ips", "${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"]\n`,
      ),
    ).toMatchObject({ state: "safe" });
  });
});

describe("detectTrustedProxy across repository fixtures", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "opscrew-trusted-proxy-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  async function writeFixture(files: Record<string, string>) {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, ...rel.split("/"));
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, body, "utf8");
    }
    return Object.keys(files);
  }

  it("detects unsafe wildcard Express and missing Django/Laravel/uvicorn in real files", async () => {
    const expressFiles = await writeFixture({
      "src/server.ts":
        'import express from "express";\nconst app = express();\napp.set("trust proxy", true);\n',
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({ frameworks: [{ name: "express", path: "." }] }),
        expressFiles,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "express",
        path: "src/server.ts",
        state: "unsafe-wildcard",
      }),
    ]);

    const laravelFiles = await writeFixture({
      "bootstrap/app.php":
        "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n  ->withMiddleware(function (Middleware $middleware) {\n  })\n  ->create();\n",
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({ languages: ["php"], frameworks: [{ name: "laravel", path: "." }] }),
        laravelFiles,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "laravel",
        path: "bootstrap/app.php",
        state: "missing",
      }),
    ]);

    const djangoFiles = await writeFixture({
      "proj/settings.py": "DEBUG = False\nALLOWED_HOSTS = ['example.com']\n",
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({ languages: ["python"], frameworks: [{ name: "django", path: "." }] }),
        djangoFiles,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "django",
        path: "proj/settings.py",
        state: "missing",
      }),
    ]);

    const fastapiFiles = await writeFixture({
      "main.py":
        'from fastapi import FastAPI\nimport uvicorn\napp = FastAPI()\nif __name__ == "__main__":\n    uvicorn.run(app, host="0.0.0.0", port=8000)\n',
    });
    expect(
      await detectTrustedProxy(
        root,
        baseFacts({
          languages: ["python"],
          frameworks: [{ name: "fastapi", path: "." }],
          build: { startCommand: "uvicorn main:app --host 0.0.0.0 --port 8000" },
        }),
        fastapiFiles,
      ),
    ).toEqual([
      expect.objectContaining({
        framework: "uvicorn",
        path: "main.py",
        state: "missing",
      }),
    ]);
  });
});
