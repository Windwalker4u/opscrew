/**
 * Deterministic trusted-proxy adaptation for Express, Laravel, Django, and uvicorn (Feature 064 /
 * Issue #78). Configures each framework to trust ONLY private/Docker proxy ranges (never wildcard
 * `"*"`), returning `manual` on unusual file shapes or unreplaceable wildcards so the Code-change
 * agent or user can handle them safely.
 */
import { join } from "node:path";
import { readTextIfExists } from "@opscrew/core";
import {
  DJANGO_SETTINGS,
  EXPRESS_SAFE_TRUST_PROXY,
  inspectDjangoTrustedProxy,
  inspectExpressTrustedProxy,
  inspectLaravelTrustedProxy,
  inspectUvicornTrustedProxy,
  isDockerfilePath,
  SAFE_TRUSTED_PROXY_CIDRS,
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

const manual = (reason: string): TrustedProxyEdit => ({ action: "manual", reason });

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

  // Never rewrite only one call when multiple `trust proxy` calls exist (e.g. a safe setting
  // followed by a later wildcard call): leave it for manual review so no wildcard is hidden.
  const expressTrustCalls =
    [...text.matchAll(/\.enable\(\s*["'`]trust proxy["'`]\s*\)/g)].length +
    [...text.matchAll(/\.set\(\s*["'`]trust proxy["'`]\s*,/g)].length;
  if (expressTrustCalls > 1) {
    return manual(
      `${filePath} calls "trust proxy" multiple times; consolidate them into a single app.set("trust proxy", ${EXPRESS_SAFE_TRUST_PROXY}) manually.`,
    );
  }

  // 1. Replace unsafe `app.enable("trust proxy")`.
  const enablePattern = /(\b[A-Za-z_$][\w$]*)\.enable\(\s*(["'`])trust proxy\2\s*\)/;
  if (enablePattern.test(text)) {
    const edited = text.replace(
      enablePattern,
      (_m, appVar: string, quote: string) =>
        `${appVar}.set(${quote}trust proxy${quote}, ${EXPRESS_SAFE_TRUST_PROXY})`,
    );
    return {
      action: "write",
      content: restore(edited),
      note: `Replaced unsafe enable("trust proxy") with private/Docker ranges (${EXPRESS_SAFE_TRUST_PROXY}) in ${filePath}.`,
    };
  }

  // 2. Replace unsafe `app.set("trust proxy", true | "*" | false)`.
  const setPattern =
    /(\b[A-Za-z_$][\w$]*\.set\(\s*(["'`])trust proxy\2\s*,\s*)(true|false|["'`]\s*\*\s*["'`])(\s*\))/;
  if (setPattern.test(text)) {
    const edited = text.replace(setPattern, `$1${EXPRESS_SAFE_TRUST_PROXY}$4`);
    return {
      action: "write",
      content: restore(edited),
      note: `Updated "trust proxy" in ${filePath} to trust only private/Docker proxy ranges (${EXPRESS_SAFE_TRUST_PROXY}).`,
    };
  }

  // Never insert a second call that leaves an unreplaced wildcard setting intact.
  if (inspected.state === "unsafe-wildcard") {
    return manual(
      `${filePath} configures an unsafe wildcard "trust proxy" in a custom shape; replace it with app.set("trust proxy", ${EXPRESS_SAFE_TRUST_PROXY}) manually.`,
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
    // Never rewrite only one call when multiple trustProxies() calls exist (e.g. a safe call
    // followed by a later wildcard call).
    const trustCalls = [...text.matchAll(/->trustProxies\s*\(/g)].length;
    if (trustCalls > 1) {
      return manual(
        `${filePath} calls trustProxies() multiple times; consolidate them into a single $middleware->trustProxies(at: ${LARAVEL_CIDR_ARRAY}); manually.`,
      );
    }

    // Replace simple wildcard or null/empty `trustProxies(at: ...)` call in place.
    const existingCall =
      /(->trustProxies\(\s*(?:at\s*:\s*)?)(?:['"]\*['"]|\[\s*['"]\*['"]\s*\]|null|\[\s*\])(\s*\))/i;
    if (existingCall.test(text)) {
      const edited = text.replace(existingCall, `$1${LARAVEL_CIDR_ARRAY}$2`);
      return {
        action: "write",
        content: restore(edited),
        note: `Updated Laravel trustProxies() in ${filePath} to trust only private/Docker CIDR ranges (removed wildcard/empty setting).`,
      };
    }

    // Never insert a second trustProxies() call above an unreplaced wildcard or custom call
    // (the later wildcard call would still win at runtime and be hidden from re-inspection).
    if (inspected.state === "unsafe-wildcard" || /->trustProxies\s*\(/.test(text)) {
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
    /(protected\s+\$proxies)(?:\s*=\s*(?:null|\[\s*\]|['"]\*['"]|\[\s*['"]\*['"]\s*\]))?\s*;/i;
  if (!propPattern.test(text)) {
    return manual(
      `${filePath} declares $proxies in a custom shape; set protected $proxies = ${LARAVEL_CIDR_ARRAY}; manually.`,
    );
  }
  const edited = text.replace(propPattern, `$1 = ${LARAVEL_CIDR_ARRAY};`);
  return {
    action: "write",
    content: restore(edited),
    note: `Configured Laravel TrustProxies::$proxies for private/Docker CIDR ranges in ${filePath}.`,
  };
}

/** Deterministic Django `SECURE_PROXY_SSL_HEADER` edit in `settings.py`. */
export function editDjangoTrustedProxy(filePath: string, source: string): TrustedProxyEdit {
  const inspected = inspectDjangoTrustedProxy(source);
  if (inspected.state === "safe") {
    return { action: "none", reason: `${inspected.detail}.` };
  }
  if (filePath === "settings/__init__.py" || filePath.endsWith("/settings/__init__.py")) {
    return manual(
      `${filePath} is a Django settings/ package initializer; add ${DJANGO_HEADER_LINE} to your active settings module (for example base.py or production.py) manually so DJANGO_SETTINGS_MODULE reads it.`,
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
    let edited = text;
    let changed = false;

    // 1. Replace wildcard `ENV FORWARDED_ALLOW_IPS=*` / `"*"`.
    const envWildcard = /^([ \t]*ENV\s+FORWARDED_ALLOW_IPS(?:\s*=\s*|\s+))["']?\*["']?[ \t]*$/im;
    if (envWildcard.test(edited)) {
      edited = edited.replace(envWildcard, `$1"${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`);
      changed = true;
    }

    // 2. Replace explicit wildcard `--forwarded-allow-ips "*"` / `=*` / `"--forwarded-allow-ips", "*"`
    // so a CLI flag does not override `ENV FORWARDED_ALLOW_IPS`.
    const jsonWildcard = /("--forwarded-allow-ips"\s*,\s*)"\*"/;
    const flagWildcard = /(--forwarded-allow-ips(?:=|\s+))["']?\*["']?/;
    if (jsonWildcard.test(edited)) {
      edited = edited.replace(jsonWildcard, `$1"${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`);
      changed = true;
    } else if (flagWildcard.test(edited)) {
      edited = edited.replace(flagWildcard, `$1${UVICORN_SAFE_FORWARDED_ALLOW_IPS}`);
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
    // This avoids breaking `gunicorn -k uvicorn.workers.UvicornWorker` or `CMD ["sh", "-c", ...]`.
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

    if (!changed || inspectUvicornTrustedProxy(filePath, edited)?.state !== "safe") {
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

  // Python source file with `uvicorn.run(...)`
  let edited = text;
  let changed = false;
  if (/forwarded_allow_ips\s*=\s*(["'])\s*\*\s*\1/.test(edited)) {
    edited = edited.replace(
      /(forwarded_allow_ips\s*=\s*)(["'])\s*\*\s*\2/,
      `$1$2${UVICORN_SAFE_FORWARDED_ALLOW_IPS}$2`,
    );
    changed = true;
  }
  if (/proxy_headers\s*=\s*False\b/.test(edited)) {
    edited = edited.replace(/proxy_headers\s*=\s*False\b/, "proxy_headers=True");
    changed = true;
  }
  if (inspected.state === "unsafe-wildcard" && !changed) {
    return manual(
      `${filePath} sets a wildcard forwarded_allow_ips in uvicorn.run(); replace it with "${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" manually.`,
    );
  }
  if (inspectUvicornTrustedProxy(filePath, edited)?.state !== "safe") {
    const singleLine = /(\buvicorn\.run\([^)\n]+?)(\s*\))/;
    if (singleLine.test(edited)) {
      edited = edited.replace(singleLine, (_m, head: string, close: string) => {
        const hasProxy = /\bproxy_headers\s*=/.test(head);
        const comma = head.trimEnd().endsWith(",") ? " " : ", ";
        const extra = hasProxy
          ? `${comma}forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`
          : `${comma}proxy_headers=True, forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}"`;
        return `${head}${extra}${close}`;
      });
      changed = true;
    }
  }
  if (!changed || inspectUvicornTrustedProxy(filePath, edited)?.state !== "safe") {
    return manual(
      `${filePath} calls uvicorn.run() across multiple lines; add proxy_headers=True and forwarded_allow_ips="${UVICORN_SAFE_FORWARDED_ALLOW_IPS}" manually.`,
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
