/**
 * The redactor every message passes (ADR 0036, 3; FR-4011): the core's `Redactor`, loaded with
 * the agent's token and the values of every env file mounted in `/run/opscrew/env/` (`app.env`
 * and each service's), read again when a file changes.
 */
import { Redactor } from "@opscrew/core/redact";
import { type AgentFiles, ENV_DIR } from "./io";

/**
 * The app's own address: the host lists and `APP_URL`, which hold no secret and which the
 * deploy's masking file for Grafana Alloy leaves alone too. Masking them would hide the app's
 * domain in every line.
 */
const ADDRESS_VARIABLE = /^(?:.+_)?(?:ALLOWED_HOSTS|CSRF_TRUSTED_ORIGINS)$|^APP_URL$/;

/**
 * Every value of the env files, not only those with a secret's name (`registerEnvSecrets`): the
 * agent has no plan to tell a secret from a setting, and a framework's key, such as Rails'
 * `SECRET_KEY_BASE` or Laravel's `APP_KEY`, has no secret's name. Values under 8 characters are
 * left out, as the redactor does. Values once read stay masked after the file changes, since
 * older lines can still hold them.
 */
export class EnvRedaction {
  private readonly redactor = new Redactor();
  /** Each file read, with the modification time and size it had. */
  private readonly versions = new Map<string, string>();

  constructor(
    private readonly files: AgentFiles,
    token: string,
  ) {
    this.redactor.addLiteral(token, "OPSCREW_AGENT_TOKEN");
  }

  /** `text` with every registered value and the core's patterns masked. */
  readonly redact = (text: string): string => this.redactor.redact(text);

  /**
   * Reads each env file that is new or changed since the last call. Throws, after reading the
   * others, when the folder or a file can't be read.
   */
  async refresh(): Promise<void> {
    let names: string[];
    try {
      names = (await this.files.readdir(ENV_DIR)).filter((name) => name.endsWith(".env"));
    } catch {
      throw new Error(
        `OpsCrew's agent can't read its env files in ${ENV_DIR}; check the agent's volumes in compose.yaml, then deploy again.`,
      );
    }
    let unread: string | undefined;
    for (const name of names.sort()) {
      const path = `${ENV_DIR}/${name}`;
      try {
        const { mtimeMs, size } = await this.files.stat(path);
        const version = `${mtimeMs}:${size}`;
        if (this.versions.get(path) === version) continue;
        this.register(await this.files.readFile(path));
        this.versions.set(path, version);
      } catch {
        unread ??= name;
      }
    }
    if (unread !== undefined) {
      throw new Error(
        `OpsCrew's agent can't read ${unread} among its env files; check that the deploy wrote it and that the deploy user can read it.`,
      );
    }
  }

  private register(text: string): void {
    for (const [name, value] of envEntries(text)) {
      if (ADDRESS_VARIABLE.test(name)) continue;
      // A value printed over several lines reaches the dashboard one line at a time.
      for (const part of new Set([value, ...value.split("\n")])) {
        this.redactor.addLiteral(part, name);
      }
    }
  }
}

/** Each `NAME=value` line of an env file, its value as Compose reads it. */
function envEntries(text: string): [string, string][] {
  const entries: [string, string][] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      entries.push([match[1], unquote(match[2])]);
    }
  }
  return entries;
}

/**
 * A value without its quotes: single quotes keep it as it is; double quotes undo `\\`, `\"`, `\n`
 * and `$$`, as OpsCrew writes them (`dotenvLine`).
 */
function unquote(value: string): string {
  if (value.length < 2) return value;
  if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1);
  if (value.startsWith('"') && value.endsWith('"')) {
    return value
      .slice(1, -1)
      .replace(/\\(["\\n])|\$\$/g, (_, escaped?: string) =>
        escaped === undefined ? "$" : escaped === "n" ? "\n" : escaped,
      );
  }
  return value;
}
