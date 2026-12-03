import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type DeployPlan,
  type ProjectFacts,
  ProjectFactsSchema,
  readArtifact,
} from "@opscrew/plan-schema";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { collectCodeChangeSignals, deriveCodeChanges } from "../design/code-changes";
import { ScriptedApprovalHandler } from "../testing";
import { createTestRepo, FakeGitHub, GIT, git } from "./__fixtures__/repo";
import { runAdapt } from "./run";
import {
  editDjangoTrustedProxy,
  editExpressTrustedProxy,
  editLaravelTrustedProxy,
  editUvicornTrustedProxy,
  trustedProxyEdit,
} from "./trusted-proxy";

const LITERAL_RANGES = "127.0.0.0/8,::1/128,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,fc00::/7";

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

    // Later wildcard call after a safe call must return manual (never hide the wildcard).
    const laterWildcard =
      'const app = express();\napp.set("trust proxy", ["loopback"]);\napp.set("trust proxy", true);\n';
    expect(editExpressTrustedProxy("src/server.js", laterWildcard).action).toBe("manual");

    // Commented-out wildcard calls are NOT rewritten inside the comment; an active call is added instead.
    const commentedEnable = 'const app = express();\n// app.enable("trust proxy");\n';
    const fixedCommentEnable = editExpressTrustedProxy("src/server.js", commentedEnable);
    expect(fixedCommentEnable.action).toBe("write");
    if (fixedCommentEnable.action === "write") {
      expect(fixedCommentEnable.content).toContain('// app.enable("trust proxy");');
      expect(fixedCommentEnable.content).toContain(
        'app.set("trust proxy", ["loopback", "uniquelocal"]);',
      );
    }

    const commentedSet = "const app = express();\n// app.set('trust proxy', true);\n";
    const fixedCommentSet = editExpressTrustedProxy("src/server.js", commentedSet);
    expect(fixedCommentSet.action).toBe("write");
    if (fixedCommentSet.action === "write") {
      expect(fixedCommentSet.content).toContain("// app.set('trust proxy', true);");
      expect(fixedCommentSet.content).toContain(
        'app.set("trust proxy", ["loopback", "uniquelocal"]);',
      );
    }

    // Dynamic expression returns manual instead of falsely reporting safe/none.
    const dynamicExpr = 'const app = express();\napp.set("trust proxy", isProd ? true : false);\n';
    expect(editExpressTrustedProxy("src/server.js", dynamicExpr).action).toBe("manual");
  });

  it("configures Laravel 11+ and Laravel 10 safely, replaces simple '*', and returns manual on unreplaceable wildcards", () => {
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
        "$middleware->trustProxies(at: ['127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']);",
      );
      expect(bootAdded.content).not.toContain("'*'");
      expect(editLaravelTrustedProxy("bootstrap/app.php", bootAdded.content).action).toBe("none");
    }

    const bootStar =
      "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withMiddleware(function (Middleware $middleware) {\n        $middleware->trustProxies(at: '*');\n    })\n    ->create();\n";
    const bootFixed = editLaravelTrustedProxy("bootstrap/app.php", bootStar);
    expect(bootFixed.action).toBe("write");
    if (bootFixed.action === "write") {
      expect(bootFixed.content).toContain("'127.0.0.0/8'");
      expect(bootFixed.content).toContain("'172.16.0.0/12'");
      expect(bootFixed.content).not.toContain("'*'");
    }

    // Surviving wildcard shapes must return `manual`, never insert a second call above them.
    const multiArgWildcard =
      "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withMiddleware(function (Middleware $middleware) {\n        $middleware->trustProxies(headers: Request::HEADER_X_FORWARDED_ALL, at: '*');\n    })\n    ->create();\n";
    expect(editLaravelTrustedProxy("bootstrap/app.php", multiArgWildcard).action).toBe("manual");

    const mixedArrayWildcard =
      "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withMiddleware(function (Middleware $middleware) {\n        $middleware->trustProxies(at: ['10.0.0.0/8', '*']);\n    })\n    ->create();\n";
    expect(editLaravelTrustedProxy("bootstrap/app.php", mixedArrayWildcard).action).toBe("manual");

    const laterWildcard =
      "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withMiddleware(function (Middleware $middleware) {\n        $middleware->trustProxies(at: ['10.0.0.0/8']);\n        $middleware->trustProxies(at: '*');\n    })\n    ->create();\n";
    expect(editLaravelTrustedProxy("bootstrap/app.php", laterWildcard).action).toBe("manual");

    // Commented-out trustProxies() is NOT edited in the comment; an active call is inserted instead.
    const commentedLaravel =
      "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withMiddleware(function (Middleware $middleware) {\n        // $middleware->trustProxies(at: '*');\n    })\n    ->create();\n";
    const fixedCommentLaravel = editLaravelTrustedProxy("bootstrap/app.php", commentedLaravel);
    expect(fixedCommentLaravel.action).toBe("write");
    if (fixedCommentLaravel.action === "write") {
      expect(fixedCommentLaravel.content).toContain("// $middleware->trustProxies(at: '*');");
      expect(fixedCommentLaravel.content).toContain(
        "$middleware->trustProxies(at: ['127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7']);",
      );
    }

    const legacyStar =
      "<?php\nclass TrustProxies extends Middleware\n{\n    protected $proxies = '*';\n}\n";
    const legacyFixed = editLaravelTrustedProxy("app/Http/Middleware/TrustProxies.php", legacyStar);
    expect(legacyFixed.action).toBe("write");
    if (legacyFixed.action === "write") {
      expect(legacyFixed.content).toContain(
        "protected $proxies = ['127.0.0.0/8', '::1/128', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', 'fc00::/7'];",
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

  it("configures uvicorn Dockerfiles via ENV FORWARDED_ALLOW_IPS (preserving CMD for uvicorn, sh -c, and gunicorn UvicornWorker) and uvicorn.run()", () => {
    const pyMissing = 'uvicorn.run(app, host="0.0.0.0", port=8000)\n';
    const pyAdded = editUvicornTrustedProxy("main.py", pyMissing);
    expect(pyAdded.action).toBe("write");
    if (pyAdded.action === "write") {
      expect(pyAdded.content).toContain(
        `proxy_headers=True, forwarded_allow_ips="${LITERAL_RANGES}"`,
      );
      expect(editUvicornTrustedProxy("main.py", pyAdded.content).action).toBe("none");
    }

    const pyStar =
      'uvicorn.run(app, host="0.0.0.0", port=8000, proxy_headers=True, forwarded_allow_ips="*")\n';
    const pyFixed = editUvicornTrustedProxy("main.py", pyStar);
    expect(pyFixed.action).toBe("write");
    if (pyFixed.action === "write") {
      expect(pyFixed.content).toContain(`forwarded_allow_ips="${LITERAL_RANGES}"`);
      expect(pyFixed.content).not.toContain('forwarded_allow_ips="*"');
    }

    // 1. Plain uvicorn exec CMD: inserts ENV line, leaves CMD intact.
    const dfUvicorn =
      'FROM python:3.12\nCMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]\n';
    const dfUvicornEdited = editUvicornTrustedProxy("Dockerfile", dfUvicorn);
    expect(dfUvicornEdited.action).toBe("write");
    if (dfUvicornEdited.action === "write") {
      expect(dfUvicornEdited.content).toBe(
        `FROM python:3.12\nENV FORWARDED_ALLOW_IPS="${LITERAL_RANGES}"\nCMD ["uvicorn", "main:app", "--host", "0.0.0.0", "--port", "8000"]\n`,
      );
      expect(editUvicornTrustedProxy("Dockerfile", dfUvicornEdited.content).action).toBe("none");
    }

    // 2. gunicorn with UvicornWorker: inserts ENV line, never appends uvicorn flags to gunicorn.
    const dfGunicorn =
      'FROM python:3.12\nCMD ["gunicorn", "main:app", "-k", "uvicorn.workers.UvicornWorker", "-b", "0.0.0.0:8000"]\n';
    const dfGunicornEdited = editUvicornTrustedProxy("Dockerfile", dfGunicorn);
    expect(dfGunicornEdited.action).toBe("write");
    if (dfGunicornEdited.action === "write") {
      expect(dfGunicornEdited.content).toBe(
        `FROM python:3.12\nENV FORWARDED_ALLOW_IPS="${LITERAL_RANGES}"\nCMD ["gunicorn", "main:app", "-k", "uvicorn.workers.UvicornWorker", "-b", "0.0.0.0:8000"]\n`,
      );
      expect(editUvicornTrustedProxy("Dockerfile", dfGunicornEdited.content).action).toBe("none");
    }

    // 3. sh -c wrapper: inserts ENV line, never appends flags after sh -c argument.
    const dfSh =
      // biome-ignore lint/suspicious/noTemplateCurlyInString: shell variable inside Dockerfile CMD.
      'FROM python:3.12\nCMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port ${PORT}"]\n';
    const dfShEdited = editUvicornTrustedProxy("Dockerfile", dfSh);
    expect(dfShEdited.action).toBe("write");
    if (dfShEdited.action === "write") {
      expect(dfShEdited.content).toBe(
        `FROM python:3.12\nENV FORWARDED_ALLOW_IPS="${LITERAL_RANGES}"\nCMD ["sh", "-c", "uvicorn main:app --host 0.0.0.0 --port \${PORT}"]\n`,
      );
      expect(editUvicornTrustedProxy("Dockerfile", dfShEdited.content).action).toBe("none");
    }

    // 4. Wildcard ENV + CLI flag replaced with literal safe ranges.
    const dfStar =
      'FROM python:3.12\nENV FORWARDED_ALLOW_IPS=*\nCMD ["uvicorn", "main:app", "--proxy-headers", "--forwarded-allow-ips", "*"]\n';
    const dfFixed = editUvicornTrustedProxy("Dockerfile", dfStar);
    expect(dfFixed.action).toBe("write");
    if (dfFixed.action === "write") {
      expect(dfFixed.content).toContain(`ENV FORWARDED_ALLOW_IPS="${LITERAL_RANGES}"`);
      expect(dfFixed.content).toContain(`"--forwarded-allow-ips", "${LITERAL_RANGES}"`);
      expect(dfFixed.content).not.toContain('"*"');
    }

    // 5. `--forwarded-allow-ips=*` inside JSON CMD preserves closing JSON quotes (valid JSON).
    const dfJsonEq = 'FROM python:3.12\nCMD ["uvicorn", "app:app", "--forwarded-allow-ips=*"]\n';
    const dfJsonEqEdited = editUvicornTrustedProxy("Dockerfile", dfJsonEq);
    expect(dfJsonEqEdited.action).toBe("write");
    if (dfJsonEqEdited.action === "write") {
      const cmdJson =
        dfJsonEqEdited.content
          .split("\n")
          .find((l) => l.startsWith("CMD "))
          ?.slice(4) ?? "";
      expect(JSON.parse(cmdJson)).toEqual([
        "uvicorn",
        "app:app",
        `--forwarded-allow-ips=${LITERAL_RANGES}`,
      ]);
    }

    const dfShEq =
      'FROM python:3.12\nCMD ["sh", "-c", "uvicorn app:app --forwarded-allow-ips=*"]\n';
    const dfShEqEdited = editUvicornTrustedProxy("Dockerfile", dfShEq);
    expect(dfShEqEdited.action).toBe("write");
    if (dfShEqEdited.action === "write") {
      const cmdJson =
        dfShEqEdited.content
          .split("\n")
          .find((l) => l.startsWith("CMD "))
          ?.slice(4) ?? "";
      expect(JSON.parse(cmdJson)).toEqual([
        "sh",
        "-c",
        `uvicorn app:app --forwarded-allow-ips=${LITERAL_RANGES}`,
      ]);
    }

    // 6. Nested parentheses in `uvicorn.run(...)` return `manual` instead of corrupting inner call.
    const pyNested = 'uvicorn.run(app, host="0.0.0.0", port=int(os.environ.get("PORT", "8000")))\n';
    expect(editUvicornTrustedProxy("main.py", pyNested).action).toBe("manual");

    // 7. Continued `\` CMD and split ENTRYPOINT/CMD Dockerfiles return `manual`.
    expect(
      editUvicornTrustedProxy(
        "Dockerfile",
        "FROM python:3.12\nCMD uvicorn app:app \\\n  --forwarded-allow-ips=10.0.0.1,*\n",
      ).action,
    ).toBe("manual");
    expect(
      editUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nENTRYPOINT ["uvicorn"]\nCMD ["app:app", "--forwarded-allow-ips", "10.0.0.1,*"]\n',
      ).action,
    ).toBe("manual");

    // 8. Escaped quotes in JSON `sh -c` CMD (`\"*\"`) and non-literal `uvicorn.run` return `manual`.
    expect(
      editUvicornTrustedProxy(
        "Dockerfile",
        'FROM python:3.12\nCMD ["sh","-c","uvicorn app:app --forwarded-allow-ips=\\"*\\""]\n',
      ).action,
    ).toBe("manual");
    expect(
      editUvicornTrustedProxy(
        "main.py",
        'uvicorn.run(app, forwarded_allow_ips=os.getenv("F", "*"))\n',
      ).action,
    ).toBe("manual");
    expect(
      editUvicornTrustedProxy("main.py", "uvicorn.run(app, forwarded_allow_ips=ALLOWED_IPS)\n")
        .action,
    ).toBe("manual");

    // 9. Laravel `'**'` is replaced in place in both bootstrap/app.php and TrustProxies.php.
    const laravelAppDoubleStar = editLaravelTrustedProxy(
      "bootstrap/app.php",
      "<?php\nreturn Application::configure()->withMiddleware(function (Middleware $middleware) {\n    $middleware->trustProxies(at: '**');\n})->create();\n",
    );
    expect(laravelAppDoubleStar.action).toBe("write");
    if (laravelAppDoubleStar.action === "write") {
      expect(laravelAppDoubleStar.content).toContain("'127.0.0.0/8'");
      expect(laravelAppDoubleStar.content).not.toContain("'**'");
    }
    const laravelLegacyDoubleStar = editLaravelTrustedProxy(
      "app/Http/Middleware/TrustProxies.php",
      "<?php\nclass TrustProxies extends Middleware {\n    protected $proxies = '**';\n}\n",
    );
    expect(laravelLegacyDoubleStar.action).toBe("write");
    if (laravelLegacyDoubleStar.action === "write") {
      expect(laravelLegacyDoubleStar.content).toContain("'127.0.0.0/8'");
      expect(laravelLegacyDoubleStar.content).not.toContain("'**'");
    }

    // 10. Multi-line `/* ... */` commented-out calls are never rewritten in Express or Laravel.
    const expressBlockComment = editExpressTrustedProxy(
      "src/server.ts",
      'const app = express();\n/*\napp.enable("trust proxy");\n*/\n',
    );
    expect(expressBlockComment.action).toBe("write");
    if (expressBlockComment.action === "write") {
      expect(expressBlockComment.content).toContain(
        'const app = express();\napp.set("trust proxy", ["loopback", "uniquelocal"]);',
      );
      expect(expressBlockComment.content).toContain('/*\napp.enable("trust proxy");\n*/');
    }
    const laravelBlockComment = editLaravelTrustedProxy(
      "bootstrap/app.php",
      "<?php\nreturn Application::configure()->withMiddleware(function (Middleware $middleware) {\n    /*\n    $middleware->trustProxies(at: '*');\n    */\n})->create();\n",
    );
    expect(laravelBlockComment.action).toBe("write");
    if (laravelBlockComment.action === "write") {
      expect(laravelBlockComment.content).toContain(
        "/*\n    $middleware->trustProxies(at: '*');\n    */",
      );
      expect(laravelBlockComment.content).toContain("trustProxies(at: ['127.0.0.0/8'");
    }
  });
});

describe("design + adapt trusted-proxy target gating and runAdapt integration", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "opscrew-adapt-proxy-"));
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("derives trusted-proxy only for OpsCrew-edge targets and never for managed, serverless, or hosting targets", async () => {
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(
      path.join(root, "src", "index.ts"),
      'import express from "express";\nconst app = express();\napp.set("trust proxy", true);\n',
      "utf8",
    );
    const facts = baseFacts({ frameworks: [{ name: "express", path: "." }] });
    const signals = await collectCodeChangeSignals(root, facts);

    const edgeTargets: DeployPlan["target"]["provider"][] = [
      "hetzner",
      "own",
      "portainer",
      "localhost",
    ];
    for (const edgeTarget of edgeTargets) {
      const changes = deriveCodeChanges(
        facts,
        "generated-dockerfile",
        undefined,
        signals,
        edgeTarget,
      );
      expect(
        changes.find((c) => c.kind === "trusted-proxy"),
        edgeTarget,
      ).toMatchObject({ id: "trusted-proxy", kind: "trusted-proxy", path: "src/index.ts" });
    }

    const nonEdgeTargets: DeployPlan["target"]["provider"][] = [
      "aws",
      "azure",
      "gcp",
      "cloudflare-workers",
      "github-pages",
      "hosting",
    ];
    for (const nonEdge of nonEdgeTargets) {
      const changes = deriveCodeChanges(
        facts,
        nonEdge === "cloudflare-workers" || nonEdge === "github-pages" || nonEdge === "hosting"
          ? undefined
          : "generated-dockerfile",
        undefined,
        signals,
        nonEdge,
      );
      expect(
        changes.find((c) => c.kind === "trusted-proxy"),
        nonEdge,
      ).toBeUndefined();
    }

    // Omitting targetProvider fails closed (never assumes an OpsCrew edge).
    expect(
      deriveCodeChanges(facts, "generated-dockerfile", undefined, signals).find(
        (c) => c.kind === "trusted-proxy",
      ),
    ).toBeUndefined();

    // Applying the edit makes re-inspection safe so design no longer derives a change.
    const edit = await trustedProxyEdit(root, "src/index.ts", facts);
    expect(edit.action).toBe("write");
    if (edit.action === "write") {
      await writeFile(path.join(root, "src", "index.ts"), edit.content, "utf8");
    }
    const afterSignals = await collectCodeChangeSignals(root, facts);
    expect(
      deriveCodeChanges(facts, "generated-dockerfile", undefined, afterSignals, "hetzner").find(
        (c) => c.kind === "trusted-proxy",
      ),
    ).toBeUndefined();
  });

  it("drops uvicorn .py edits under generated-dockerfile (kept for railpack/buildpacks) and returns manual for Django settings/__init__.py", async () => {
    // 1. FastAPI with Procfile `web: python main.py`: generated Dockerfile runs uvicorn CLI with
    // ENV FORWARDED_ALLOW_IPS, so generated-dockerfile must not emit a dead main.py edit.
    const fastapiDir = path.join(root, "fastapi-procfile");
    await mkdir(fastapiDir, { recursive: true });
    await writeFile(
      path.join(fastapiDir, "main.py"),
      'from fastapi import FastAPI\nimport uvicorn\napp = FastAPI()\nif __name__ == "__main__":\n    uvicorn.run(app, host="0.0.0.0", port=8000)\n',
      "utf8",
    );
    const fastapiFacts = baseFacts({
      languages: ["python"],
      frameworks: [{ name: "fastapi", path: "." }],
      build: { startCommand: "python main.py" },
    });
    const fastapiSignals = await collectCodeChangeSignals(fastapiDir, fastapiFacts);
    expect(
      deriveCodeChanges(
        fastapiFacts,
        "generated-dockerfile",
        undefined,
        fastapiSignals,
        "hetzner",
      ).find((c) => c.kind === "trusted-proxy"),
    ).toBeUndefined();
    expect(
      deriveCodeChanges(fastapiFacts, "railpack", undefined, fastapiSignals, "hetzner").find(
        (c) => c.kind === "trusted-proxy",
      ),
    ).toMatchObject({ kind: "trusted-proxy", path: "main.py" });

    // 1b. FastAPI with uvicorn wildcard in startCommand (Procfile finding): filtered out under
    // generated-dockerfile (which strips wildcard flags in CMD) and kept under railpack.
    const procfileSignals = {
      ...fastapiSignals,
      trustedProxy: [
        {
          framework: "uvicorn" as const,
          path: "Procfile",
          state: "unsafe-wildcard" as const,
          detail: 'start command passes wildcard "*" to --forwarded-allow-ips',
        },
      ],
    };
    expect(
      deriveCodeChanges(
        fastapiFacts,
        "generated-dockerfile",
        undefined,
        procfileSignals,
        "hetzner",
      ).find((c) => c.kind === "trusted-proxy"),
    ).toBeUndefined();
    expect(
      deriveCodeChanges(fastapiFacts, "railpack", undefined, procfileSignals, "hetzner").find(
        (c) => c.kind === "trusted-proxy",
      ),
    ).toMatchObject({ kind: "trusted-proxy", path: "Procfile" });

    // 2. Django settings/ package layout tested end-to-end through collectCodeChangeSignals:
    // __init__.py is not edited silently because DJANGO_SETTINGS_MODULE points at production.py.
    const djangoDir = path.join(root, "django-pkg");
    await mkdir(path.join(djangoDir, "proj", "settings"), { recursive: true });
    await writeFile(path.join(djangoDir, "proj", "settings", "__init__.py"), "", "utf8");
    await writeFile(
      path.join(djangoDir, "proj", "settings", "base.py"),
      "DEBUG = False\nALLOWED_HOSTS = ['example.com']\n",
      "utf8",
    );
    await writeFile(
      path.join(djangoDir, "proj", "settings", "production.py"),
      "from .base import *\n",
      "utf8",
    );
    const djangoFacts = baseFacts({
      languages: ["python"],
      frameworks: [{ name: "django", path: "." }],
    });
    const djangoSignals = await collectCodeChangeSignals(djangoDir, djangoFacts);
    const djangoChange = deriveCodeChanges(
      djangoFacts,
      "generated-dockerfile",
      undefined,
      djangoSignals,
      "hetzner",
    ).find((c) => c.kind === "trusted-proxy");
    expect(djangoChange?.path).toBe("proj/settings/__init__.py");
    const djangoEdit = await trustedProxyEdit(
      djangoDir,
      djangoChange?.path ?? "proj/settings/__init__.py",
      djangoFacts,
    );
    expect(djangoEdit.action).toBe("manual");

    // 3. Django settings/ package WITHOUT __init__.py also returns manual (never guesses development.py).
    const djangoNoInitDir = path.join(root, "django-pkg-no-init");
    await mkdir(path.join(djangoNoInitDir, "proj", "settings"), { recursive: true });
    await writeFile(
      path.join(djangoNoInitDir, "proj", "settings", "development.py"),
      "DEBUG = True\n",
      "utf8",
    );
    await writeFile(
      path.join(djangoNoInitDir, "proj", "settings", "production.py"),
      "DEBUG = False\n",
      "utf8",
    );
    const noInitSignals = await collectCodeChangeSignals(djangoNoInitDir, djangoFacts);
    const noInitChange = deriveCodeChanges(
      djangoFacts,
      "generated-dockerfile",
      undefined,
      noInitSignals,
      "hetzner",
    ).find((c) => c.kind === "trusted-proxy");
    expect(noInitChange?.path).toBe("proj/settings/development.py");
    expect(
      (await trustedProxyEdit(djangoNoInitDir, noInitChange?.path ?? "", djangoFacts)).action,
    ).toBe("manual");
  });

  it.skipIf(GIT === undefined)(
    "runs trusted-proxy through runAdapt: applied (in commit), skipped (already safe), and manual (surviving Laravel wildcard)",
    async () => {
      // 1. Applied: Express unsafe `trust proxy: true` edited and included in commit.
      const expressRepo = await createTestRepo({
        facts: baseFacts({ frameworks: [{ name: "express", path: "." }] }),
        files: {
          "src/server.ts":
            'import express from "express";\nconst app = express();\napp.set("trust proxy", true);\n',
        },
        changes: [
          {
            id: "trusted-proxy",
            kind: "trusted-proxy",
            path: "src/server.ts",
            reason: "Replace unsafe trust proxy: true.",
            status: "pending",
          },
        ],
        depsOptions: { approvalHandler: new ScriptedApprovalHandler(() => true) },
      });
      const applied = await runAdapt(expressRepo.deps, {
        push: false,
        github: new FakeGitHub(),
      });
      expect(applied.committed).toBe(true);
      expect(applied.editedFiles).toContain("src/server.ts");
      expect(
        (await readArtifact("plan", expressRepo.deps.paths.files.plan)).codeChanges,
      ).toMatchObject([{ id: "trusted-proxy", status: "applied" }]);
      expect(await readFile(path.join(expressRepo.root, "src", "server.ts"), "utf8")).toContain(
        'app.set("trust proxy", ["loopback", "uniquelocal"]);',
      );
      const committedFiles = await git(
        expressRepo.env,
        expressRepo.root,
        "show",
        "--name-only",
        "--pretty=format:",
        "HEAD",
      );
      expect(committedFiles).toContain("src/server.ts");

      // 2. Skipped: already-safe Express config needs no edit.
      const safeRepo = await createTestRepo({
        facts: baseFacts({ frameworks: [{ name: "express", path: "." }] }),
        files: {
          "src/server.ts":
            'import express from "express";\nconst app = express();\napp.set("trust proxy", ["loopback", "uniquelocal"]);\n',
        },
        changes: [
          {
            id: "trusted-proxy",
            kind: "trusted-proxy",
            path: "src/server.ts",
            reason: "Check trusted proxy.",
            status: "pending",
          },
        ],
        depsOptions: { approvalHandler: new ScriptedApprovalHandler(() => true) },
      });
      const skipped = await runAdapt(safeRepo.deps, { push: false, github: new FakeGitHub() });
      expect(skipped.editedFiles).toEqual([]);
      expect(
        (await readArtifact("plan", safeRepo.deps.paths.files.plan)).codeChanges,
      ).toMatchObject([{ id: "trusted-proxy", status: "skipped" }]);

      // 3. Manual: surviving Laravel multi-arg wildcard without AI runtime stays untouched and manual.
      const laravelBoot =
        "<?php\nreturn Application::configure(basePath: dirname(__DIR__))\n    ->withMiddleware(function (Middleware $middleware) {\n        $middleware->trustProxies(headers: Request::HEADER_X_FORWARDED_ALL, at: '*');\n    })\n    ->create();\n";
      const manualRepo = await createTestRepo({
        facts: baseFacts({ languages: ["php"], frameworks: [{ name: "laravel", path: "." }] }),
        files: { "bootstrap/app.php": laravelBoot },
        changes: [
          {
            id: "trusted-proxy",
            kind: "trusted-proxy",
            path: "bootstrap/app.php",
            reason: "Replace wildcard trustProxies.",
            status: "pending",
          },
        ],
        depsOptions: { approvalHandler: new ScriptedApprovalHandler(() => true) },
      });
      const manualRes = await runAdapt(manualRepo.deps, {
        push: false,
        github: new FakeGitHub(),
      });
      expect(manualRes.editedFiles).toEqual([]);
      expect(manualRes.manual.map((m) => m.change.id)).toContain("trusted-proxy");
      expect(
        (await readArtifact("plan", manualRepo.deps.paths.files.plan)).codeChanges,
      ).toMatchObject([{ id: "trusted-proxy", status: "pending" }]);
      expect(await readFile(path.join(manualRepo.root, "bootstrap/app.php"), "utf8")).toBe(
        laravelBoot,
      );
    },
  );
});
