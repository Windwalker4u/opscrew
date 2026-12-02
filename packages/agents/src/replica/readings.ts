/**
 * The replication readings (feature 057, plan.md design 3. and 6.): one psql session on the
 * primary and one on the standby, each a fixed script of `SELECT`s with a mark after each query's
 * rows, read-only and bounded as advise's database check is. The answers are parsed by fixed
 * formats: a line that doesn't match refuses the whole reading with a plain error, so nothing
 * unexpected is ever read as healthy (callers show the replica as unknown).
 */
import type { CommandResult } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { PGOPTIONS } from "../advise/database";
import { psqlCommand, type ReplicaDatabase } from "./commands";

/** What psql prints after a query's rows: the query read in full. */
export const READING_MARK = "==opscrew-replica:";

/** The primary's fixed queries, in the order {@link primaryScript} runs them. */
export const PRIMARY_QUERIES = Object.freeze({
  /** Every connected standby: its name, state, replay lag (seconds) and bytes not yet replayed. */
  replication:
    "SELECT application_name, state, extract(epoch FROM replay_lag), pg_wal_lsn_diff(pg_current_wal_lsn(), replay_lsn)::bigint FROM pg_stat_replication;",
  /** The physical slots: whether in use, how safe their WAL is, and the bytes they keep. */
  slots:
    "SELECT slot_name, active, wal_status, safe_wal_size, pg_wal_lsn_diff(pg_current_wal_lsn(), restart_lsn)::bigint FROM pg_replication_slots WHERE slot_type = 'physical';",
  /** The app's database's size: the first copy's. */
  size: "SELECT pg_database_size('app');",
  /** The WAL written since the statistics' reset, and when that was (seconds since 1970). */
  wal: "SELECT wal_bytes, extract(epoch FROM stats_reset) FROM pg_stat_wal;",
});

/** The standby's fixed query. */
export const STANDBY_QUERIES = Object.freeze({
  /** Whether it is in recovery, and the commit time of the last transaction it replayed. */
  recovery: "SELECT pg_is_in_recovery(), extract(epoch FROM pg_last_xact_replay_timestamp());",
});

function script(queries: Readonly<Record<string, string>>): string {
  return [
    ...Object.entries(queries).flatMap(([name, text]) => [text, `\\echo ${READING_MARK}${name}`]),
    "",
  ].join("\n");
}

/** The primary's psql script ({@link PRIMARY_QUERIES}), for {@link readingCommand}'s input. */
export function primaryScript(): string {
  return script(PRIMARY_QUERIES);
}

/** The standby's psql script ({@link STANDBY_QUERIES}), for {@link readingCommand}'s input. */
export function standbyScript(): string {
  return script(STANDBY_QUERIES);
}

/**
 * The command either script runs through, on its standard input: psql in the database's container
 * in the app's folder, read-only, with advise's statement and lock limits.
 * @throws OpsCrewError `INVALID_INPUT` on a name that fails its check.
 */
export function readingCommand(target: ReplicaDatabase): string {
  return psqlCommand(target, PGOPTIONS);
}

/** A standby's state in `pg_stat_replication`. */
export type ReplicationState = "startup" | "catchup" | "streaming" | "backup" | "stopping";

/** A slot's `wal_status`: `lost` needs a rebuild. */
export type WalStatus = "reserved" | "extended" | "unreserved" | "lost";

/** The standby as the primary sees it. */
export type StandbyConnection =
  | { state: "notConnected" }
  | {
      state: ReplicationState;
      /** `replay_lag` in seconds; 0 when idle (NULL). */
      replayLagSec: number;
      /** The WAL bytes between the primary's position and the standby's replay; 0 when NULL. */
      lagBytes: number;
    };

/** OpsCrew's slot for the standby. */
export interface SlotReading {
  active: boolean;
  walStatus: WalStatus;
  /** `safe_wal_size`: bytes that can still be written before the slot is in danger. */
  safeWalBytes?: number;
  /** The WAL bytes the slot keeps on the primary. */
  retainedBytes?: number;
}

/** What {@link parsePrimaryReading} reads. */
export interface PrimaryReading {
  standby: StandbyConnection;
  /** Absent when the primary has no slot of that name. */
  slot?: SlotReading;
  /** `pg_database_size('app')`. */
  databaseBytes: number;
  /** `pg_stat_wal.wal_bytes`. */
  walBytes: number;
  /** `pg_stat_wal.stats_reset` (ISO), the start of {@link walBytes}; absent when NULL. */
  walSince?: string;
}

/** What {@link parseStandbyReading} reads. */
export interface StandbyReading {
  inRecovery: boolean;
  /** `pg_last_xact_replay_timestamp()` (ISO); absent when nothing was replayed. */
  lastReplayAt?: string;
}

const Int = z
  .string()
  .regex(/^-?\d+$/)
  .transform(Number);
const Num = z
  .string()
  .regex(/^-?\d+(\.\d+)?$/)
  .transform(Number);
const Null = z.literal("").transform(() => undefined);
/** A lag: `NULL` on an idle, fully replayed database, so zero. */
const Lag = z.union([z.literal("").transform(() => 0), Num]);
const Bool = z.enum(["t", "f"]).transform((v) => v === "t");
const Epoch = z.union([Null, Num.transform((sec) => new Date(sec * 1000).toISOString())]);

const ReplicationRow = z.tuple([
  z.string(),
  z.enum(["startup", "catchup", "streaming", "backup", "stopping"]),
  Lag,
  Lag,
]);
const SlotRow = z.tuple([
  z.string(),
  Bool,
  z.enum(["reserved", "extended", "unreserved", "lost"]),
  z.union([Null, Int]),
  z.union([Null, Int]),
]);
const OneRow = <T extends z.ZodType>(row: T) => z.tuple([row]);

/** Refuses a reading, plainly: callers show the replica as unknown. */
function unread(why: string): never {
  throw new OpsCrewError(
    "COMMAND_FAILED",
    `OpsCrew could not read the replication state: ${why}.`,
    {
      hint: "Check that the database runs on its server (`docker compose ps` in the app's folder), then try again.",
    },
  );
}

/** Each query's rows by the mark after them, refusing a failed session or a missing mark. */
function marked(result: CommandResult, names: readonly string[]): Map<string, string[][]> {
  if (result.timedOut === true) unread("psql did not answer in time");
  if (result.exitCode !== 0) unread(`psql failed (exit code ${result.exitCode})`);
  const found = new Map<string, string[][]>();
  let rows: string[][] = [];
  for (const line of result.stdout.split("\n")) {
    if (line === "") continue;
    if (line.startsWith(READING_MARK) && !line.includes("\0")) {
      found.set(line.slice(READING_MARK.length), rows);
      rows = [];
    } else {
      rows.push(line.split("\0"));
    }
  }
  for (const name of names) {
    if (!found.has(name)) unread(`psql stopped before the ${name} query's answer`);
  }
  return found;
}

/** `rows` of the query `name`, each as `schema` parses it, or the reading refused. */
function parsed<T extends z.ZodType>(
  found: Map<string, string[][]>,
  name: string,
  schema: T,
): z.output<T>[] {
  return (found.get(name) ?? []).map((row) => {
    const result = schema.safeParse(row);
    return result.success ? result.data : unread(`a line of the ${name} query is not as expected`);
  });
}

/** The single row of the query `name`, or the reading refused. */
function single<T extends z.ZodType>(
  found: Map<string, string[][]>,
  name: string,
  schema: T,
): z.output<T> {
  const rows = parsed(found, name, schema);
  const [row] = rows;
  if (rows.length !== 1 || row === undefined) unread(`the ${name} query has not one row`);
  return row;
}

/**
 * The primary's answer to {@link primaryScript}: the standby named `server` (its
 * `application_name`; its streaming row when the copy's backup has the same name, else its first),
 * `notConnected` when no row has that name; the slot `slot`; the size and the WAL written.
 * @throws OpsCrewError `COMMAND_FAILED` when psql failed or a line doesn't match its format.
 */
export function parsePrimaryReading(
  result: CommandResult,
  standby: { server: string; slot: string },
): PrimaryReading {
  const found = marked(result, Object.keys(PRIMARY_QUERIES));
  const replication = parsed(found, "replication", ReplicationRow).filter(
    ([name]) => name === standby.server,
  );
  const row = replication.find(([, state]) => state === "streaming") ?? replication[0];
  const slot = parsed(found, "slots", SlotRow).find(([name]) => name === standby.slot);
  const [databaseBytes] = single(found, "size", OneRow(Int));
  const [walBytes, walSince] = single(found, "wal", z.tuple([Int, Epoch]));
  return {
    standby:
      row === undefined
        ? { state: "notConnected" }
        : { state: row[1], replayLagSec: row[2], lagBytes: row[3] },
    ...(slot === undefined
      ? {}
      : {
          slot: {
            active: slot[1],
            walStatus: slot[2],
            ...(slot[3] === undefined ? {} : { safeWalBytes: slot[3] }),
            ...(slot[4] === undefined ? {} : { retainedBytes: slot[4] }),
          },
        }),
    databaseBytes,
    walBytes,
    ...(walSince === undefined ? {} : { walSince }),
  };
}

/**
 * The standby's answer to {@link standbyScript}.
 * @throws OpsCrewError `COMMAND_FAILED` when psql failed or a line doesn't match its format.
 */
export function parseStandbyReading(result: CommandResult): StandbyReading {
  const found = marked(result, Object.keys(STANDBY_QUERIES));
  const [inRecovery, lastReplayAt] = single(found, "recovery", z.tuple([Bool, Epoch]));
  return { inRecovery, ...(lastReplayAt === undefined ? {} : { lastReplayAt }) };
}
