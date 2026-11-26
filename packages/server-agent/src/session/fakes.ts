/**
 * Test doubles for the session: the agent's files under a temp folder, a clock moved by hand, and
 * a connection that records what it is sent.
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AgentMessage } from "../protocol";
import type { Connection } from "../ws/client";
import type { AgentFiles, Clock, StopTimer } from "./io";

const MOUNTS = "/run/opscrew/";

/** {@link AgentFiles} with every path it was asked for. */
export interface RecordingFiles extends AgentFiles {
  readonly opened: string[];
}

/** The agent's files, with `/run/opscrew/` read from `root`; it records every path asked for. */
export function filesUnder(root: string): RecordingFiles {
  const opened: string[] = [];
  const local = (path: string): string => {
    opened.push(path);
    if (!path.startsWith(MOUNTS)) throw new Error(`Not one of the agent's mounts: ${path}`);
    return join(root, ...path.slice(MOUNTS.length).split("/"));
  };
  return {
    opened,
    readdir: (path) => readdir(local(path)),
    stat: async (path) => {
      const found = await stat(local(path));
      return { mtimeMs: found.mtimeMs, size: found.size };
    },
    readFile: (path) => readFile(local(path), "utf8"),
  };
}

interface Timer {
  at: number;
  every?: number;
  run: () => void;
}

/** A {@link Clock} that moves only with {@link FakeClock.advance}. */
export class FakeClock implements Clock {
  private timers: Timer[] = [];

  constructor(public current = Date.parse("2026-11-26T10:00:00Z")) {}

  now(): number {
    return this.current;
  }

  every(ms: number, run: () => void): StopTimer {
    return this.add({ at: this.current + ms, every: ms, run });
  }

  after(ms: number, run: () => void): StopTimer {
    return this.add({ at: this.current + ms, run });
  }

  /** Timers still set. */
  get pending(): number {
    return this.timers.length;
  }

  /** Moves the time on by `ms`, running each timer that falls due, in order. */
  advance(ms: number): void {
    const end = this.current + ms;
    for (;;) {
      const next = this.timers.filter((timer) => timer.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      this.current = next.at;
      if (next.every === undefined) this.timers = this.timers.filter((timer) => timer !== next);
      else next.at += next.every;
      next.run();
    }
    this.current = end;
  }

  private add(timer: Timer): StopTimer {
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((t) => t !== timer);
    };
  }
}

/** A {@link Connection} that keeps every text it is sent and every close. */
export class FakeConnection implements Connection {
  readonly sent: string[] = [];
  readonly closes: number[] = [];
  /** Called after each text is kept, so a test can act between two sends. */
  onSend: ((text: string) => void) | undefined;
  /** While set, each send answers that the connection holds more than it can send at once. */
  full = false;

  send(text: string): boolean {
    this.sent.push(text);
    this.onSend?.(text);
    return !this.full;
  }

  close(code: number): void {
    this.closes.push(code);
  }

  /** The sent messages, parsed. */
  messages(): AgentMessage[] {
    return this.sent.map((text) => JSON.parse(text) as AgentMessage);
  }
}
