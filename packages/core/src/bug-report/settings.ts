import { mkdir, rename, writeFile } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { readTextIfExists } from "../paths";

/** Valid GitHub.com username (1–39 alphanumeric or single-hyphen characters, never leading/trailing hyphen). */
export const GITHUB_USERNAME_PATTERN = /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/;

export const UserSettingsSchema = z.object({
  schemaVersion: z.literal(1).default(1),
  bugReport: z
    .object({
      githubAccount: z.string().regex(GITHUB_USERNAME_PATTERN).optional(),
    })
    .strict()
    .optional(),
});

export type UserSettings = z.infer<typeof UserSettingsSchema>;

export interface UserSettingsOptions {
  /** Environment used for `OPSCREW_HOME`. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** User home directory. Defaults to `os.homedir()`. */
  homedir?: string;
}

/** Resolves OpsCrew's local per-user directory (`OPSCREW_HOME` or `<homedir>/.opscrew`). */
export function resolveOpsCrewHomeDir(options: UserSettingsOptions = {}): string {
  const env = options.env ?? process.env;
  const override = env.OPSCREW_HOME?.trim();
  if (override) return path.resolve(override);
  return path.join(path.resolve(options.homedir ?? osHomedir()), ".opscrew");
}

/** Local per-user OpsCrew settings file shared across plugins on this machine (`<homeDir>/settings.json`). */
export function userSettingsFile(options: UserSettingsOptions = {}): string {
  return path.join(resolveOpsCrewHomeDir(options), "settings.json");
}

/** Reads per-user OpsCrew settings; returns empty default settings when missing or malformed. */
export async function readUserSettings(options: UserSettingsOptions = {}): Promise<UserSettings> {
  const raw = await readTextIfExists(userSettingsFile(options));
  if (raw === undefined) return { schemaVersion: 1 };
  try {
    const parsed = UserSettingsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : { schemaVersion: 1 };
  } catch {
    return { schemaVersion: 1 };
  }
}

/** Atomically writes validated per-user OpsCrew settings (never stores credentials or tokens). */
export async function writeUserSettings(
  settings: UserSettings,
  options: UserSettingsOptions = {},
): Promise<string> {
  const validated = UserSettingsSchema.parse(settings);
  const file = userSettingsFile(options);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temp, `${JSON.stringify(validated, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  await rename(temp, file);
  return file;
}

/** Reads the remembered GitHub.com bug-reporting username, or `undefined` when none is saved. */
export async function readSavedBugReportAccount(
  options: UserSettingsOptions = {},
): Promise<string | undefined> {
  const settings = await readUserSettings(options);
  return settings.bugReport?.githubAccount;
}

/** Saves only the GitHub.com posting username in local per-user OpsCrew settings. */
export async function saveBugReportAccount(
  username: string,
  options: UserSettingsOptions = {},
): Promise<string> {
  const clean = username.trim();
  if (!GITHUB_USERNAME_PATTERN.test(clean)) {
    throw new Error(`Invalid GitHub.com username "${clean}".`);
  }
  const current = await readUserSettings(options);
  return writeUserSettings(
    {
      ...current,
      schemaVersion: 1,
      bugReport: {
        ...current.bugReport,
        githubAccount: clean,
      },
    },
    options,
  );
}

/** Clears any remembered GitHub.com bug-reporting username from local per-user OpsCrew settings. */
export async function clearBugReportAccount(options: UserSettingsOptions = {}): Promise<void> {
  const current = await readUserSettings(options);
  if (current.bugReport?.githubAccount === undefined) return;
  const { githubAccount: _removed, ...restBugReport } = current.bugReport;
  const next: UserSettings =
    Object.keys(restBugReport).length > 0
      ? { ...current, schemaVersion: 1, bugReport: restBugReport }
      : { schemaVersion: 1 };
  await writeUserSettings(next, options);
}
