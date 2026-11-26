/**
 * One connection's session (contract, "Requests" and "Deploy progress"): `hello` first, then the
 * dashboard's requests, the deploy's progress, and nothing once the connection closes.
 */
import type { DockerApi } from "../docker/api";
import { PROTOCOL_VERSION, parseDashboardMessage } from "../protocol";
import type { Connection, Incoming, SessionHandlers } from "../ws/client";
import type { AgentConfig } from "./env";
import type { AgentFiles, Clock } from "./io";
import { ProgressFollower } from "./progress";
import type { EnvRedaction } from "./redaction";
import { Requests } from "./requests";
import { Outbox } from "./send";

/** How often `.deploy-progress` is checked. */
const PROGRESS_POLL_MS = 1000;

/** The answer to a binary message. */
export const BINARY_REFUSAL = "That message is binary; send one JSON object as a text message.";

export interface SessionDeps {
  config: Pick<AgentConfig, "app" | "environment" | "opscrew" | "project" | "services">;
  /** `hello.agent`. */
  agentVersion: string;
  docker: DockerApi;
  redaction: Pick<EnvRedaction, "redact" | "refresh" | "withoutSplitValue">;
  files: AgentFiles;
  clock: Clock;
}

/** Starts the session on a new connection: it sends `hello` before anything else. */
export function startSession(deps: SessionDeps, connection: Connection): SessionHandlers {
  const { config, clock } = deps;
  const outbox = new Outbox(connection, deps.redaction.redact);
  const requests = new Requests({
    docker: deps.docker,
    project: config.project,
    services: config.services,
    clock,
    outbox,
    refresh: () => deps.redaction.refresh(),
    withoutSplitValue: deps.redaction.withoutSplitValue,
  });
  outbox.sendNow({
    v: PROTOCOL_VERSION,
    type: "hello",
    agent: deps.agentVersion,
    app: config.app,
    environment: config.environment,
    opscrew: config.opscrew,
    services: [...config.services],
  });
  const progress = new ProgressFollower(
    deps.files,
    () => clock.now(),
    (m) => outbox.push(m),
  );
  void progress.start();
  const stopPolling = clock.every(PROGRESS_POLL_MS, () => void progress.poll());

  return {
    message(incoming: Incoming): void {
      if (incoming.kind === "binary") {
        const message = BINARY_REFUSAL;
        outbox.sendNow({ v: PROTOCOL_VERSION, type: "error", code: "bad_request", message });
        return;
      }
      const parsed = parseDashboardMessage(incoming.text);
      if (!parsed.ok) {
        outbox.sendNow(parsed.error);
        return;
      }
      const request = parsed.message;
      if (request.type === "ping") {
        outbox.sendNow({ v: PROTOCOL_VERSION, type: "pong", id: request.id });
      } else if (request.type === "cancel") {
        requests.cancel(request.id);
      } else if (request.type === "status") {
        requests.status(request);
      } else {
        requests.logs(request);
      }
    },
    closed(): void {
      stopPolling();
      requests.closeAll();
      outbox.close();
    },
    drained(): void {
      outbox.drained();
    },
  };
}
