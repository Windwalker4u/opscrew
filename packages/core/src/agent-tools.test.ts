import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { BuiltinTool, CommandResult, CommandRunner } from "@opscrew/contracts";
import { afterEach, describe, expect, it } from "vitest";
// Imported through core's public root on purpose: T5201 requires these to be exported from
// `@opscrew/core`, not only from `./agent-tools`.
import {
  builtinToolSchemas,
  executeBuiltinTool,
  resolveBashCommand,
  resolveGitBashWindows,
  type ToolExecResult,
  type ToolExecutionContext,
} from "./index";
import { fakeSecret } from "./testing";

const ALL_BUILTINS: readonly BuiltinTool[] = ["Read", "Glob", "Grep", "Edit", "Write", "Bash"];

const tempDirs: string[] = [];

async function makeTempProject(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "opscrew-core-agent-tools-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) await rm(dir, { recursive: true, force: true });
  }
});

type RunOpts = Parameters<CommandRunner["run"]>[2];

class RecordingRunner implements CommandRunner {
  calls: Array<{ command: string; args: string[]; options?: RunOpts }> = [];
  next: CommandResult = { exitCode: 0, stdout: "ok\n", stderr: "", timedOut: false };

  async run(command: string, args: string[], options?: RunOpts): Promise<CommandResult> {
    this.calls.push({ command, args, ...(options === undefined ? {} : { options }) });
    return this.next;
  }
}

function ctxFor(projectRoot: string, runner: CommandRunner): ToolExecutionContext {
  return { projectRoot, env: {}, runner };
}

describe("builtinToolSchemas", () => {
  it("returns neutral schemas (name, description, JSON schema) in the requested order", () => {
    const schemas = builtinToolSchemas(ALL_BUILTINS);
    expect(schemas.map((s) => s.name)).toEqual(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    for (const schema of schemas) {
      // Neutral: no wire-format fields such as OpenAI's `type: "function"` or `strict`.
      expect(Object.keys(schema).sort()).toEqual(["description", "name", "parameters"]);
      expect(typeof schema.description).toBe("string");
      expect(schema.description.length).toBeGreaterThan(0);
      expect(schema.parameters.type).toBe("object");
      expect(schema.parameters.additionalProperties).toBe(false);
      // Every required field is a declared property.
      const props = Object.keys(schema.parameters.properties as Record<string, unknown>);
      for (const req of schema.parameters.required as string[]) {
        expect(props).toContain(req);
      }
      // Plain JSON so each runtime can map it to its own wire format.
      expect(JSON.parse(JSON.stringify(schema))).toEqual(schema);
    }
  });

  it("uses DefaultToolPolicy parameter names", () => {
    const byName = Object.fromEntries(
      builtinToolSchemas(ALL_BUILTINS).map((s) => [s.name, s.parameters]),
    );
    expect(byName.Read?.required).toEqual(["file_path"]);
    expect(byName.Write?.required).toEqual(["file_path", "content"]);
    expect(byName.Edit?.required).toEqual(["file_path", "old_string", "new_string"]);
    expect(byName.Glob?.required).toEqual(["pattern"]);
    expect(byName.Grep?.required).toEqual(["pattern"]);
    expect(byName.Bash?.required).toEqual(["command"]);
    expect(Object.keys(byName.Read?.properties as object)).toEqual([
      "file_path",
      "offset",
      "limit",
    ]);
    expect(Object.keys(byName.Grep?.properties as object)).toEqual([
      "pattern",
      "path",
      "glob",
      "ignore_case",
    ]);
    expect(Object.keys(byName.Edit?.properties as object)).toContain("replace_all");
    expect(Object.keys(byName.Bash?.properties as object)).toEqual(["command", "timeout_ms"]);
  });

  it("returns only the enabled built-ins (read-only analyze subset)", () => {
    const schemas = builtinToolSchemas(["Read", "Glob", "Grep"]);
    expect(schemas.map((s) => s.name)).toEqual(["Read", "Glob", "Grep"]);
    expect(builtinToolSchemas([])).toEqual([]);
  });
});

describe("resolveBashCommand", () => {
  it("runs bash (never /bin/sh) on POSIX platforms", () => {
    const resolved = resolveBashCommand(
      "echo $'hello'",
      { PATH: "/usr/bin" },
      "linux",
      () => true,
      (name) => (name === "bash" ? "/usr/bin/bash" : undefined),
    );
    expect(resolved).toEqual({ ok: true, command: "/usr/bin/bash", args: ["-c", "echo $'hello'"] });

    const fallbackName = resolveBashCommand(
      "echo ok",
      {},
      "darwin",
      () => false,
      () => undefined,
    );
    expect(fallbackName).toEqual({ ok: true, command: "bash", args: ["-c", "echo ok"] });
  });

  it("uses CLAUDE_CODE_GIT_BASH_PATH or Git for Windows bin\\bash.exe on Windows", () => {
    const fromEnv = resolveBashCommand(
      "ls",
      { CLAUDE_CODE_GIT_BASH_PATH: "C:\\Program Files\\Git\\bin\\bash.exe" },
      "win32",
      (p) => p === "C:\\Program Files\\Git\\bin\\bash.exe",
      () => undefined,
    );
    expect(fromEnv).toEqual({
      ok: true,
      command: "C:\\Program Files\\Git\\bin\\bash.exe",
      args: ["-c", "ls"],
    });

    const besideGit = resolveBashCommand(
      "ls",
      {},
      "win32",
      (p) => p === "C:\\Program Files\\Git\\bin\\bash.exe",
      (name) => (name === "git" ? "C:\\Program Files\\Git\\cmd\\git.exe" : undefined),
    );
    expect(besideGit).toEqual({
      ok: true,
      command: "C:\\Program Files\\Git\\bin\\bash.exe",
      args: ["-c", "ls"],
    });

    // Inside a Git Bash terminal, PATH puts Git\mingw64\bin\git.exe first.
    const existing = new Set([
      "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
      "C:\\Program Files\\Git\\cmd\\git.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
    ]);
    const findOnWinPath = (name: string, env: Record<string, string | undefined>) => {
      for (const dir of (env.PATH ?? "").split(";")) {
        const candidate = path.win32.join(dir, `${name}.exe`);
        if (existing.has(candidate)) return candidate;
      }
      return undefined;
    };
    const fromMingwPath = resolveBashCommand(
      "ls",
      { PATH: "C:\\Program Files\\Git\\mingw64\\bin;C:\\Program Files\\Git\\cmd" },
      "win32",
      (p) => existing.has(p),
      findOnWinPath,
    );
    expect(fromMingwPath).toEqual({
      ok: true,
      command: "C:\\Program Files\\Git\\bin\\bash.exe",
      args: ["-c", "ls"],
    });
  });

  it("rejects System32/WindowsApps bash and never falls back to cmd.exe on Windows", () => {
    const wslOnly = resolveBashCommand(
      "cat 'a & echo X %SECRET% & '",
      {
        CLAUDE_CODE_GIT_BASH_PATH: "C:\\WINDOWS\\System32\\bash.exe",
        ComSpec: "C:\\WINDOWS\\System32\\cmd.exe",
      },
      "win32",
      () => true,
      (name) => (name === "bash" ? "C:\\WINDOWS\\System32\\bash.exe" : undefined),
    );
    expect(wslOnly.ok).toBe(false);
    if (!wslOnly.ok) expect(wslOnly.reason).toContain("Git for Windows");

    const storeApp = resolveBashCommand(
      "ls",
      {
        CLAUDE_CODE_GIT_BASH_PATH:
          "C:\\Users\\dev\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe",
      },
      "win32",
      () => true,
      () => undefined,
    );
    expect(storeApp.ok).toBe(false);
  });
});

describe("resolveGitBashWindows", () => {
  it("finds bash.exe next to Git's mingw64 git.exe and ignores System32 git", () => {
    const existing = new Set([
      "C:\\Program Files\\Git\\mingw64\\bin\\git.exe",
      "C:\\Program Files\\Git\\bin\\bash.exe",
    ]);
    expect(
      resolveGitBashWindows(
        {},
        (p) => existing.has(p),
        (name) => (name === "git" ? "C:\\Program Files\\Git\\mingw64\\bin\\git.exe" : undefined),
      ),
    ).toBe("C:\\Program Files\\Git\\bin\\bash.exe");

    expect(
      resolveGitBashWindows(
        {},
        () => true,
        (name) => (name === "git" ? "C:\\WINDOWS\\System32\\git.exe" : undefined),
      ),
    ).toBeUndefined();
  });
});

describe("executeBuiltinTool", () => {
  it("reads files with 1-based offset and limit, and refuses secrets or root escapes", async () => {
    const root = await makeTempProject();
    await writeFile(path.join(root, "app.ts"), "line1\nline2\nline3\nline4\n");
    await writeFile(path.join(root, ".env"), "SECRET=value\n");
    const runner = new RecordingRunner();

    const read: ToolExecResult = await executeBuiltinTool(
      "Read",
      { file_path: "app.ts", offset: 2, limit: 2 },
      ctxFor(root, runner),
    );
    expect(read.ok).toBe(true);
    expect(read.output).toContain("2\tline2");
    expect(read.output).toContain("3\tline3");
    expect(read.output).not.toContain("line1");
    expect(read.output).not.toContain("line4");

    const secret = await executeBuiltinTool("Read", { file_path: ".env" }, ctxFor(root, runner));
    expect(secret.ok).toBe(false);
    expect(secret.output).toContain("secrets");
    expect(secret.output).not.toContain("SECRET=value");

    const escaped = await executeBuiltinTool(
      "Read",
      { file_path: "../outside.txt" },
      ctxFor(root, runner),
    );
    expect(escaped.ok).toBe(false);
    expect(escaped.output).toContain("outside");

    const missingArg = await executeBuiltinTool("Read", {}, ctxFor(root, runner));
    expect(missingArg.ok).toBe(false);
  });

  it("writes and edits files inside projectRoot and rejects non-unique edits unless replace_all", async () => {
    const root = await makeTempProject();
    const runner = new RecordingRunner();

    const written = await executeBuiltinTool(
      "Write",
      { file_path: "src/server.ts", content: "const a = 1;\nconst b = 1;\n" },
      ctxFor(root, runner),
    );
    expect(written.ok).toBe(true);
    expect(await readFile(path.join(root, "src/server.ts"), "utf8")).toBe(
      "const a = 1;\nconst b = 1;\n",
    );

    const ambiguous = await executeBuiltinTool(
      "Edit",
      { file_path: "src/server.ts", old_string: "= 1", new_string: "= 2" },
      ctxFor(root, runner),
    );
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.output).toContain("2 times");

    const notFound = await executeBuiltinTool(
      "Edit",
      { file_path: "src/server.ts", old_string: "absent", new_string: "x" },
      ctxFor(root, runner),
    );
    expect(notFound.ok).toBe(false);
    expect(notFound.output).toContain("not found");

    const all = await executeBuiltinTool(
      "Edit",
      { file_path: "src/server.ts", old_string: "= 1", new_string: "= 2", replace_all: true },
      ctxFor(root, runner),
    );
    expect(all.ok).toBe(true);
    expect(await readFile(path.join(root, "src/server.ts"), "utf8")).toBe(
      "const a = 2;\nconst b = 2;\n",
    );

    const secretWrite = await executeBuiltinTool(
      "Write",
      { file_path: ".env", content: "X=1\n" },
      ctxFor(root, runner),
    );
    expect(secretWrite.ok).toBe(false);
    expect(secretWrite.output).toContain("secrets");
  });

  it("blocks symlink escapes during Read and Write as defense in depth", async () => {
    const outer = await makeTempProject();
    const root = path.join(outer, "app");
    await mkdir(root, { recursive: true });
    const outsideFile = path.join(outer, "outside.txt");
    await writeFile(outsideFile, "outside-data");
    const linkPath = path.join(root, "escape.txt");
    try {
      await symlink(outsideFile, linkPath);
    } catch {
      // Skip on Windows environments without symlink privileges.
      return;
    }
    const runner = new RecordingRunner();
    const read = await executeBuiltinTool(
      "Read",
      { file_path: "escape.txt" },
      ctxFor(root, runner),
    );
    expect(read.ok).toBe(false);

    const write = await executeBuiltinTool(
      "Write",
      { file_path: "escape.txt", content: "overwrite" },
      ctxFor(root, runner),
    );
    expect(write.ok).toBe(false);
    expect(await readFile(outsideFile, "utf8")).toBe("outside-data");
  });

  it("globs and greps files while always skipping secret files", async () => {
    const root = await makeTempProject();
    await mkdir(path.join(root, "src"), { recursive: true });
    await writeFile(path.join(root, "src/index.ts"), "export const PORT = 3000;\n");
    await writeFile(path.join(root, "src/health.ts"), "export const route = '/health';\n");
    await writeFile(path.join(root, ".env"), "PORT=3000\nAPI_SECRET=do-not-leak\n");
    await writeFile(path.join(root, "server.key"), "PORT=3000\n");
    const runner = new RecordingRunner();

    const globbed = await executeBuiltinTool("Glob", { pattern: "**/*" }, ctxFor(root, runner));
    expect(globbed.ok).toBe(true);
    expect(globbed.output).toContain("src/index.ts");
    expect(globbed.output).toContain("src/health.ts");
    expect(globbed.output).not.toContain(".env");
    expect(globbed.output).not.toContain("server.key");

    const grepped = await executeBuiltinTool(
      "Grep",
      { pattern: "PORT", glob: "*.ts" },
      ctxFor(root, runner),
    );
    expect(grepped.ok).toBe(true);
    expect(grepped.output).toContain("src/index.ts:1:export const PORT = 3000;");
    expect(grepped.output).not.toContain(".env");
    expect(grepped.output).not.toContain("server.key");
    expect(grepped.output).not.toContain("do-not-leak");

    const unfilteredGrep = await executeBuiltinTool(
      "Grep",
      { pattern: "do-not-leak" },
      ctxFor(root, runner),
    );
    expect(unfilteredGrep.ok).toBe(true);
    expect(unfilteredGrep.output).not.toContain("do-not-leak");

    const badRegex = await executeBuiltinTool("Grep", { pattern: "(" }, ctxFor(root, runner));
    expect(badRegex.ok).toBe(false);
    expect(badRegex.output).toContain("Invalid regular expression");
  });

  it("runs Bash with a sanitized environment and denies when Git Bash is unavailable on Windows", async () => {
    const root = await makeTempProject();
    const runner = new RecordingRunner();
    runner.next = { exitCode: 0, stdout: "node v22\n", stderr: "", timedOut: false };

    const env = {
      PATH: "/usr/bin",
      OPENAI_API_KEY: fakeSecret("openai-key"),
      ANTHROPIC_API_KEY: fakeSecret("anthropic-key"),
      ANTHROPIC_AUTH_TOKEN: fakeSecret("anthropic-key"),
      CLAUDE_CODE_USE_BEDROCK: "1",
      AWS_SECRET_ACCESS_KEY: fakeSecret("aws-secret-access-key"),
      CLAUDE_CODE_USE_VERTEX: "1",
      GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp.json",
      CLAUDE_CODE_USE_FOUNDRY: "1",
      AZURE_CLIENT_SECRET: fakeSecret("generic-password"),
      ANTHROPIC_FOUNDRY_API_KEY: fakeSecret("anthropic-key"),
      HCLOUD_TOKEN: fakeSecret("hcloud-token"),
      CLOUDFLARE_API_TOKEN: fakeSecret("cloudflare-token"),
      NODE_ENV: "test",
    };

    const res = await executeBuiltinTool(
      "Bash",
      { command: "node -v" },
      {
        projectRoot: root,
        env,
        runner,
        platform: "linux",
        findBin: (name) => (name === "bash" ? "/usr/bin/bash" : undefined),
      },
    );
    expect(res.ok).toBe(true);
    expect(res.output).toContain("node v22");
    expect(runner.calls).toHaveLength(1);
    expect(runner.calls[0]?.command).toBe("/usr/bin/bash");
    expect(runner.calls[0]?.args).toEqual(["-c", "node -v"]);
    expect(runner.calls[0]?.options?.cwd).toBe(root);
    // As runtime-openai's former sanitizeOpenAiBashEnv: no model or provider credentials.
    expect(runner.calls[0]?.options?.env).toEqual({ PATH: "/usr/bin", NODE_ENV: "test" });

    const noGitBash = await executeBuiltinTool(
      "Bash",
      { command: "node -v" },
      {
        projectRoot: root,
        env,
        runner,
        platform: "win32",
        fileExists: () => false,
        findBin: () => undefined,
      },
    );
    expect(noGitBash.ok).toBe(false);
    expect(noGitBash.output).toContain("Git for Windows");
    expect(runner.calls).toHaveLength(1); // runner was never invoked
  });

  it("reports a non-zero exit and clamps the Bash timeout", async () => {
    const root = await makeTempProject();
    const runner = new RecordingRunner();
    runner.next = { exitCode: 2, stdout: "", stderr: "boom\n", timedOut: false };
    const bashCtx: ToolExecutionContext = {
      projectRoot: root,
      env: { PATH: "/usr/bin" },
      runner,
      platform: "linux",
      findBin: (name) => (name === "bash" ? "/usr/bin/bash" : undefined),
    };

    const failed = await executeBuiltinTool(
      "Bash",
      { command: "false", timeout_ms: 10_000_000 },
      bashCtx,
    );
    expect(failed.ok).toBe(false);
    expect(failed.output).toContain("Exit code 2");
    expect(failed.output).toContain("stderr:\nboom");
    expect(runner.calls[0]?.options?.timeoutMs).toBe(300_000);

    const empty = await executeBuiltinTool("Bash", { command: "  " }, bashCtx);
    expect(empty.ok).toBe(false);
    expect(runner.calls).toHaveLength(1);
  });
});
