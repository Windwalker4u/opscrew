/**
 * Deterministic trusted-proxy adaptation for Express, Laravel, Django, and uvicorn (Feature 064 /
 * Issue #78). Configures each framework to trust ONLY private/Docker proxy ranges (never wildcard
 * `"*"`), returning `manual` on unusual file shapes, commented-out calls, nested parentheses, or
 * unreplaceable wildcards so the Code-change agent or user can handle them safely.
 */
import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import {
  DJANGO_SETTINGS,
  EXPRESS_SAFE_TRUST_PROXY,
  extractBalancedParenArgs,
  inspectDjangoTrustedProxy,
  inspectExpressTrustedProxy,
  inspectLaravelTrustedProxy,
  inspectUvicornTrustedProxy,
  isDockerfilePath,
  SAFE_TRUSTED_PROXY_CIDRS,
  stripComments,
  UVICORN_SAFE_FORWARDED_ALLOW_IPS,
} from "@opscrew/detect";
import type { ProjectFacts } from "@opscrew/plan-schema";
import { normalized } from "./next-config";

export type TrustedProxyEdit =
  | { action: "write"; content: string; note: string }
  | { action: "none"; reason: string }
  | { action: "manual"; reason: string };

const LARAVEL_CIDR_ARRAY = `[${SAFE_TRUSTED_PROXY_CIDRS.map((cidr) => `'${cidr}'`).join(", ")}]`;
const DJANGO_HEADER_LINE = 'SECURE_PROXY_SSL_HEADER = ("HTTP_X_FORWARDED_PROTO", "https")';
const DJANGO_SETTINGS_PACKAGE = /(?:^|\/)settings\/[^/]+\.py$/;

const manual = (reason: string): TrustedProxyEdit => ({ action: "manual", reason });

/**
 * Replaces the first match on a non-comment portion of a line (ignoring both single-line and
 * multi-line block comments via `stripComments`). Returns `undefined` if no active line matched.
 */
function replaceOnActiveLine(
  text: string,
  style: "js" | "php" | "hash",
  pattern: RegExp,
  replacer: (...args: string[]) => string,
): string | undefined {
  const lines = text.split("\n");
  const activeLines = stripComments(text, style).split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const activeLine = activeLines[i] ?? "";
    const activeMatch = pattern.exec(activeLine);
    if (!activeMatch) continue;
    // Apply the replacement at the exact offset matched in the comment-stripped line (1:1 lengths).
    const before = line.slice(0, activeMatch.index);
    const after = line.slice(activeMatch.index + activeMatch[0].length);
    const replacement = activeMatch[0].replace(pattern, replacer);
    lines[i] = `${before}${replacement}${after}`;
    return lines.join("\n");
  }
  return undefined;
}

/** Counts matches of `pattern` across non-comment code (ignoring single- and multi-line comments). */
function countOnActiveLines(text: string, style: "js" | "php" | "hash", pattern: RegExp): number {
  return [...stripComments(text, style).matchAll(pattern)].length;
}

/** Deterministic Express `trust proxy` edit using `["loopback", "uniquelocal"]` (never `true` or `"*"`). */
export function editExpressTrustedProxy(filePath: string, source: string): TrustedProxyEdit {
  const inspected = inspectExpressTrustedProxy(source);
  if (!inspected) {
    return manual(`${filePath} does not create an Express app OpsCrew can edit automatically.`);
  }
  if (inspected.state === "safe") {
    return { action: "none", reason: `${filePath} ${inspected.detail}.` };
  }
  if (/\r(?!\n)/.test(source)) return manual(`${filePath} has unusual line endings.`);
  const { text, restore } = normalized(source);

  // Never rewrite only one call when multiple active `trust proxy` calls exist.
  const expressTrustCalls =
    countOnActiveLines(text, "js", /\.enable\(\s*["'`]trust proxy["'`]\s*\)/g) +
    countOnActiveLines(text, "js", /\.set\(\s*["'`]trust proxy["'`]\s*,/g);
  if (expressTrustCalls > 1) {
    return manual(
      `${filePath} calls "trust proxy" multiple times; consolidate them into a single app.set("trust proxy", ${EXPRESS_SAFE_TRUST_PROXY}) manually.`,
    );
  }

  // 1. Replace unsafe `app.enable("trust proxy")` on an active (non-comment) line.
  const enablePattern = /(\b[A-Za-z_$][\w$]*)\.enable\(\s*(["'`])trust proxy\2\s*\)/;
  const enableEdited = replaceOnActiveLine(
    text,
    "js",
    enablePattern,
    (_m, appVar = "app", quote = '"') =>
      `${appVar}.set(${quote}trust proxy${quote}, ${EXPRESS_SAFE_TRUST_PROXY})`,
  );
  if (enableEdited !== undefined) {
    return {
      action: "write",
      content: restore(enableEdited),
      note: `Replaced unsafe enable("trust proxy") with private/Docker ranges (${EXPRESS_SAFE_TRUST_PROXY}) in ${filePath}.`,
    };
  }

  // 2. Replace unsafe `app.set("trust proxy", true | "*" | false)` on an active line.
  const setPattern =
    /(\b[A-Za-z_$][\w$]*\.set\(\s*(["'`])trust proxy\2\s*,\s*)(true|false|["'`]\s*\*\s*["'`])(\s*\))/;
  const setEdited = replaceOnActiveLine(
    text,
    "js",
    setPattern,
    (_m, prefix = "", _q = "", _val = "", suffix = "") =>
      `${prefix}${EXPRESS_SAFE_TRUST_PROXY}${suffix}`,
  );
  if (setEdited !== undefined) {
    return {
      action: "write",
      content: restore(setEdited),
      note: `Updated "trust proxy" in ${filePath} to trust only private/Docker proxy ranges (${EXPRESS_SAFE_TRUST_PROXY}).`,
    };
  }

  // Never insert a second call that leaves an unreplaced wildcard or dynamic expression intact.
  if (inspected.state === "unsafe-wildcard" || expressTrustCalls > 0) {
    return manual(
      `${filePath} configures "trust proxy" in a custom or dynamic shape; replace it with app.set("trust proxy", ${EXPRESS_SAFE_TRUST_PROXY}) manually.`,
    );
  }

  // 3. Insert right after `const <app> = express()`.
  const createMatch =
    /^([ \t]*)(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*express\(\s*\)\s*;?[ \t]*$/m.exec(
      text,
    );
  if (!createMatch?.[2]) {
    return manual(
      `${filePath} initializes express() in a non-standard shape; add app.set("trust proxy", ${EXPRESS_SAFE_TRUST_PROXY}) manually.`,
    );
  }
  const indent = createMatch[1] ?? "";
  const appVar = createMatch[2];
  const hasSemi = createMatch[0].trimEnd().endsWith(";");
  const lineEnd = createMatch.index + createMatch[0].length;
  const inserted = `\n${indent}${appVar}.set("trust proxy", ${EXPRESS_SAFE_TRUST_PROXY})${hasSemi ? ";" : ""}`;
  const edited = `${text.slice(0, lineEnd)}${inserted}${text.slice(lineEnd)}`;
  return {
    action: "write",
    content: restore(edited),
    note: `Configured Express "trust proxy" for private/Docker proxy ranges (${EXPRESS_SAFE_TRUST_PROXY}) in ${filePath}.`,
  };
}

/** Deterministic Laravel trusted-proxy edit for `bootstrap/app.php` (11+) or `TrustProxies.php` (10). */
export function editLaravelTrustedProxy(filePath: string, source: string): TrustedProxyEdit {
  const inspected = inspectLaravelTrustedProxy(filePath, source);
  if (!inspected) {
    return manual(
      `${filePath} does not match a Laravel trusted-proxy configuration OpsCrew can edit.`,
    );
  }
  if (inspected.state === "safe") {
    return { action: "none", reason: `${inspected.detail}.` };
  }
  if (/\r(?!\n)/.test(source)) return manual(`${filePath} has unusual line endings.`);
  const { text, restore } = normalized(source);

  if (filePath.endsWith("bootstrap/app.php")) {
    // Count only active (non-comment) trustProxies() calls.
    const trustCalls = countOnActiveLines(text, "php", /->trustProxies\s*\(/g);
    if (trustCalls > 1) {
      return manual(
        `${filePath} calls trustProxies() multiple times; consolidate them into a single $middleware->trustProxies(at: ${LARAVEL_CIDR_ARRAY}); manually.`,
      );
    }

    // Replace simple wildcard (`'*'` / `'**'`) or null/empty `trustProxies(at: ...)` call on an active line.
    const existingCall =
      /(->trustProxies\(\s*(?:at\s*:\s*)?)(?:['"]\*{1,2}['"]|\[\s*['"]\*{1,2}['"]\s*\]|null|\[\s*\])(\s*\))/i;
    const replaced = replaceOnActiveLine(
      text,
      "php",
      existingCall,
      (_m, prefix = "", suffix = "") => `${prefix}${LARAVEL_CIDR_ARRAY}${suffix}`,
    );
    if (replaced !== undefined) {
      return {
        action: "write",
        content: restore(replaced),
        note: `Updated Laravel trustProxies() in ${filePath} to trust only private/Docker CIDR ranges (removed wildcard/empty setting).`,
      };
    }

    // Never insert a second trustProxies() call above an unreplaced active wildcard or custom call.
    if (inspected.state === "unsafe-wildcard" || trustCalls > 0) {
      return manual(
        `${filePath} already calls trustProxies() with a custom or wildcard argument; replace its \`at:\` value with ${LARAVEL_CIDR_ARRAY} manually.`,
      );
    }

    const mwMatch =
      /([ \t]*)->withMiddleware\s*\(\s*function\s*\(\s*Middleware\s+\$([A-Za-z_]\w*)\s*\)\s*(?::\s*void\s*)?\{\s*\n/.exec(
        text,
      );
    if (!mwMatch?.[2]) {
      return manual(
        `${filePath} uses a non-standard withMiddleware() closure; add $middleware->trustProxies(at: ${LARAVEL_CIDR_ARRAY}); manually.`,
      );
    }
    const baseIndent = mwMatch[1] ?? "";
    const mwVar = mwMatch[2];
    const insertAt = mwMatch.index + mwMatch[0].length;
    const line = `${baseIndent}    $${mwVar}->trustProxies(at: ${LARAVEL_CIDR_ARRAY});\n`;
    const edited = `${text.slice(0, insertAt)}${line}${text.slice(insertAt)}`;
    return {
      action: "write",
      content: restore(edited),
      note: `Configured Laravel trustProxies() for private/Docker CIDR ranges in ${filePath}.`,
    };
  }

  // Legacy app/Http/Middleware/TrustProxies.php (Laravel 10 and earlier)
  const propPattern =
    /(protected\s+\$proxies)(?:\s*=\s*(?:null|\[\s*\]|['"]\*{1,2}['"]|\[\s*['"]\*{1,2}['"]\s*\]))?\s*;/i;
  const edited = replaceOnActiveLine(
    text,
    "php",
    propPattern,
    (_m, decl = "") => `${decl} = ${LARAVEL_CIDR_ARRAY};`,
  );
  if (edited === undefined) {
    return manual(
      `${filePath} declares $proxies in a custom shape; set protected $proxies = ${LARAVEL_CIDR_ARRAY}; manually.`,
    );
  }
  return {
    action: "write",
    content: restore(edited),
    note: `Configured Laravel TrustProxies::$proxies for private/Docker CIDR ranges in ${filePath}.`,
  };
}

/** Deterministic Django `SECURE_PROXY_SSL_HEADER` edit in a standalone `settings.py`. */
export function editDjangoTrustedProxy(filePath: string, source: string): TrustedProxyEdit {
  const inspected = inspectDjangoTrustedProxy(source);
  if (inspected.state === "safe") {
    return { action: "none", reason: `${inspected.detail}.` };
  }
  // Never guess which module inside a `settings/` package DJANGO_SETTINGS_MODULE loads at runtime.
  if (DJANGO_SETTINGS_PACKAGE.test(filePath)) {
    return manual(
      `${filePath} is inside a Django settings/ package; add ${DJANGO_HEADER_LINE} to your active production settings module manually so DJANGO_SETTINGS_MODULE reads it.`,
    );
  }
  if (/\r(?!\n)/.test(source)) return manual(`${filePath} has unusual line endings.`);
  const { text, restore } = normalized(source);

  const nonePattern = /^([ \t]*)SECURE_PROXY_SSL_HEADER\s*=\s*None[ \t]*$/m;
  if (nonePattern.test(text)) {
    const edited = text.replace(nonePattern, `$1${DJANGO_HEADER_LINE}`);
    return {
      action: "write",
      content: restore(edited),
      note: `Set ${DJANGO_HEADER_LINE} in ${filePath} so Django recognizes HTTPS behind OpsCrew's reverse proxy.`,
    };
  }

  const trailingNewline = text.endsWith("\n") ? "" : "\n";
  const separator = text.trim().length === 0 ? "" : "\n";
  const addition = `${trailingNewline}${separator}# Trust X-Forwarded-Proto behind OpsCrew's reverse proxy on the private Docker network.\n${DJANGO_HEADER_LINE}\n`;
  return {
    action: "write",
    content: restore(`${text}${addition}`),
    note: `Added ${DJANGO_HEADER_LINE} to ${filePath} so Django recognizes HTTPS behind OpsCrew's reverse proxy.`,
  };
}

/** Validates that every JSON-exec `CMD [...]` / `ENTRYPOINT [...]` line in `content` parses as JSON. */
function allDockerfileJsonExecLinesValid(content: string): boolean {
  for (const line of content.split("\n")) {
    const match = /^\s*(?:CMD|ENTRYPOINT)\s+(\[.*)$/i.exec(line);
    if (!match?.[1]) continue;
    try {
      const parsed = JSON.parse(match[1].trim());
      if (!Array.isArray(parsed)) return false;
    } catch {
      return false;
    }
  }
  return true;
}

/**
 * Deterministic uvicorn trusted-proxy edit for user `Dockerfile` (`ENV FORWARDED_ALLOW_IPS=...`,
 * working uniformly for uvicorn CLI, `sh -c`, and gunicorn `UvicornWorker`) or Python
 * `uvicorn.run(...)` when the app starts Python directly.
 */
export function editUvicornTrustedProxy(filePath: string, source: string): TrustedProxyEdit {
  const inspected = inspectUvicornTrustedProxy(filePath, source);
  if (!inspected) {
    return manual(
      `${filePath} does not contain a uvicorn invocation OpsCrew can edit automatically.`,
    );
  }
  if (inspected.state === "safe") {
    return { action: "none", reason: `${inspected.detail}.` };
  }
  if (/\r(?!\n)/.test(source)) return manual(`${filePath} has unusual line endings.`);
  const { text, restore } = normalized(source);

  if (isDockerfilePath(filePath)) {
    const rawLines = text.split("\n");
    const cmdLines = rawLines.filter((l) => /^\s*(?:CMD|ENTRYPOINT)\s+/i.test(l));
    const hasContinuedRuntime = cmdLines.some((l) => /\\[ \t]*$/.test(l));
    const hasBothEntrypointAndCmd =
      cmdLines.some((l) => /^\s*ENTRYPOINT\s+/i.test(l)) &&
      cmdLines.some((l) => /^\s*CMD\s+/i.test(l));
    if (hasContinuedRuntime || hasBothEntrypointAndCmd) {
      return manual(
        `${filePath} uses a multi-line or split ENTRYPOINT/CMD uvicorn invocation; configure ENV FORWARDED_ALLOW_IPS="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" and remove any wildcard --forwarded-allow-ips flag manually.`,
      );
    }

    let edited = text;
    let changed = false;

    // 1. Replace wildcard `ENV FORWARDED_ALLOW_IPS=*` / `"*"`.
    const envWildcard = /^([ \t]*ENV\s+FORWARDED_ALLOW_IPS(?:\s*=\s*|\s+))["']?\*["']?[ \t]*$/im;
    if (envWildcard.test(edited)) {
      edited = edited.replace(envWildcard, `$1"${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`);
      changed = true;
    }

    // 2. Replace explicit wildcard `--forwarded-allow-ips` in JSON-array or shell form, preserving
    // paired quotes so `"--forwarded-allow-ips=*"` keeps its closing JSON quote intact.
    const jsonWildcard = /("--forwarded-allow-ips"\s*,\s*)"\*"/;
    const flagWildcard = /(--forwarded-allow-ips(?:=|\s+))(["']?)\*\2(?=(?:[\s"'\]]|$))/;
    if (jsonWildcard.test(edited)) {
      edited = edited.replace(jsonWildcard, `$1"${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`);
      changed = true;
    } else if (flagWildcard.test(edited)) {
      edited = edited.replace(flagWildcard, `$1$2${UVICORN_SAFE_FORWARDED_ALLOW_IPS}$2`);
      changed = true;
    }

    // 3. Re-enable proxy headers if `--no-proxy-headers` was explicitly passed.
    if (/--no-proxy-headers\b/.test(edited)) {
      edited = edited.replace(/--no-proxy-headers\b/, "--proxy-headers");
      changed = true;
    }

    // Never hide a surviving wildcard we couldn't replace.
    if (inspected.state === "unsafe-wildcard" && !changed) {
      return manual(
        `${filePath} sets a wildcard forwarded_allow_ips in a custom format; replace it with ENV FORWARDED_ALLOW_IPS="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" manually.`,
      );
    }

    // 4. If `FORWARDED_ALLOW_IPS` / `--forwarded-allow-ips` is still absent, insert a single
    // `ENV FORWARDED_ALLOW_IPS="..."` line right before the uvicorn `CMD` / `ENTRYPOINT` line.
    if (inspectUvicornTrustedProxy(filePath, edited)?.state !== "safe") {
      const cmdMatch = /^([ \t]*)(?:CMD|ENTRYPOINT)\s+.*(?:\buvicorn\b|UvicornWorker\b).*$/im.exec(
        edited,
      );
      if (cmdMatch) {
        const indent = cmdMatch[1] ?? "";
        const envLine = `${indent}ENV FORWARDED_ALLOW_IPS="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"\n`;
        edited = `${edited.slice(0, cmdMatch.index)}${envLine}${edited.slice(cmdMatch.index)}`;
        changed = true;
      }
    }

    if (
      !changed ||
      !allDockerfileJsonExecLinesValid(edited) ||
      inspectUvicornTrustedProxy(filePath, edited)?.state !== "safe"
    ) {
      return manual(
        `${filePath} starts uvicorn in a custom format; add ENV FORWARDED_ALLOW_IPS="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" manually.`,
      );
    }
    return {
      action: "write",
      content: restore(edited),
      note: `Configured uvicorn in ${filePath} via ENV FORWARDED_ALLOW_IPS="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}".`,
    };
  }

  // Python source file with `uvicorn.run(...)`: only edit a single, one-line, active call with no
  // nested parentheses so we never inject arguments into a nested call such as `int(os.environ.get(...))`.
  const activeCallCount = countOnActiveLines(text, "hash", /\buvicorn\.run\s*\(/g);
  if (activeCallCount !== 1) {
    return manual(
      `${filePath} has ${activeCallCount} active uvicorn.run() calls; add proxy_headers=True and forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" manually.`,
    );
  }
  const lines = text.split("\n");
  const activeLines = stripComments(text, "hash").split("\n");
  const lineIdx = activeLines.findIndex((line) => /\buvicorn\.run\s*\(/.test(line));
  const targetLine = lineIdx >= 0 ? (lines[lineIdx] ?? "") : "";
  const match = /\buvicorn\.run\s*\(/.exec(targetLine);
  const openIdx = match ? match.index + match[0].length - 1 : -1;
  const extracted = openIdx >= 0 ? extractBalancedParenArgs(targetLine, openIdx) : undefined;
  if (!extracted || extracted.hasNestedParens || extracted.args.includes("\n")) {
    return manual(
      `${filePath} calls uvicorn.run() with nested calls or across multiple lines; add proxy_headers=True and forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" manually.`,
    );
  }

  let updatedArgs = extracted.args;
  let changed = false;
  if (/forwarded_allow_ips\s*=\s*(["'])\s*\*\s*\1/.test(updatedArgs)) {
    updatedArgs = updatedArgs.replace(
      /(forwarded_allow_ips\s*=\s*)(["'])\s*\*\s*\2/,
      `$1$2${UVICORN_SAFE_FORWARDED_ALLOW_IPS}$2`,
    );
    changed = true;
  }
  if (/proxy_headers\s*=\s*False\b/.test(updatedArgs)) {
    updatedArgs = updatedArgs.replace(/proxy_headers\s*=\s*False\b/, "proxy_headers=True");
    changed = true;
  }
  if (inspected.state === "unsafe-wildcard" && !changed) {
    return manual(
      `${filePath} sets a wildcard forwarded_allow_ips in uvicorn.run(); replace it with "${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" manually.`,
    );
  }
  if (!/\bforwarded_allow_ips\s*=/.test(updatedArgs)) {
    const hasProxy = /\bproxy_headers\s*=/.test(updatedArgs);
    const trimmed = updatedArgs.trimEnd();
    const comma = trimmed.length === 0 ? "" : trimmed.endsWith(",") ? " " : ", ";
    const extra = hasProxy
      ? `${comma}forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`
      : `${comma}proxy_headers=True, forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`;
    updatedArgs = `${trimmed}${extra}`;
    changed = true;
  }

  lines[lineIdx] =
    `${targetLine.slice(0, openIdx + 1)}${updatedArgs}${targetLine.slice(extracted.endIndex)}`;
  const edited = lines.join("\n");
  if (!changed || inspectUvicornTrustedProxy(filePath, edited)?.state !== "safe") {
    return manual(
      `${filePath} calls uvicorn.run() in a custom shape; add proxy_headers=True and forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" manually.`,
    );
  }
  return {
    action: "write",
    content: restore(edited),
    note: `Configured uvicorn.run() in ${filePath} to trust only private/Docker proxy ranges (${UVICORN_SAFE_FORWARDED_ALLOW_IPS}).`,
  };
}

/** Picks the right deterministic trusted-proxy editor for `filePath` and `facts`. */
export async function trustedProxyEdit(
  root: string,
  filePath: string,
  facts: ProjectFacts,
): Promise<TrustedProxyEdit> {
  const source = await readTextIfExists(join(root, ...filePath.split("/")));
  if (source === undefined) {
    return manual(
      `${filePath} does not exist, so OpsCrew did not configure trusted-proxy settings.`,
    );
  }
  const has = (name: string) => facts.frameworks.some((f) => f.name.toLowerCase() === name);

  if (filePath.endsWith("bootstrap/app.php") || filePath.endsWith("TrustProxies.php")) {
    return editLaravelTrustedProxy(filePath, source);
  }
  if (DJANGO_SETTINGS.test(filePath) && has("django")) {
    return editDjangoTrustedProxy(filePath, source);
  }
  if (
    isDockerfilePath(filePath) ||
    (filePath.endsWith(".py") && /\buvicorn\.run\s*\(/.test(source))
  ) {
    return editUvicornTrustedProxy(filePath, source);
  }
  if (/\.(?:[cm]?[jt]sx?)$/.test(filePath) && (has("express") || /\bexpress\(\s*\)/.test(source))) {
    return editExpressTrustedProxy(filePath, source);
  }
  return manual(
    `OpsCrew has no deterministic trusted-proxy editor for ${filePath}; configure trusted proxies for private/Docker CIDR ranges only (never "*").`,
  );
}
