import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { tempDir } from "@opscrew/core/testing";
import { describe, expect, it, onTestFinished } from "vitest";
import { DockerUnavailableError, dockerApi } from "./api";
import { muxFrame } from "./fake";
import { socketTransport } from "./socket";

const TS = "2026-11-26T10:00:00.000000000Z";

/** A local socket path: a named pipe on Windows, a socket file elsewhere. */
async function socketPath(): Promise<string> {
  if (process.platform === "win32") {
    return `\\\\.\\pipe\\opscrew-docker-test-${process.pid}-${Math.random().toString(36).slice(2)}`;
  }
  return join(await tempDir("opscrew-docker-"), "docker.sock");
}

/** A fake Engine API on a local socket (no network), recording each request's method. */
async function engineOnSocket(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ path: string; methods: string[]; closed: Promise<void> }> {
  const path = await socketPath();
  const methods: string[] = [];
  let markClosed: () => void = () => {};
  const closed = new Promise<void>((resolve) => {
    markClosed = resolve;
  });
  const server = createServer((req, res) => {
    methods.push(req.method ?? "");
    req.on("close", () => markClosed());
    handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(path, resolve));
  onTestFinished(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { path, methods, closed };
}

describe("socketTransport", () => {
  it("lists the containers over the socket with GET", async () => {
    const engine = await engineOnSocket((req, res) => {
      expect(req.url).toMatch(/^\/containers\/json\?all=1&filters=/);
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify([
          {
            Names: ["/shop-app-1"],
            Image: "ghcr.io/example/shop:1.4.0",
            Created: 1764150000,
            State: "running",
            Labels: { "com.docker.compose.project": "shop", "com.docker.compose.service": "app" },
          },
        ]),
      );
    });
    const docker = dockerApi({
      transport: socketTransport(engine.path),
      project: "shop",
      services: ["app"],
    });

    expect((await docker.containers("shop")).map((c) => c.name)).toEqual(["shop-app-1"]);
    expect(engine.methods).toEqual(["GET"]);
  });

  it("streams a follow as Docker writes it, and ends the request when the signal aborts", async () => {
    let response: ServerResponse | undefined;
    const engine = await engineOnSocket((_req, res) => {
      response = res;
      res.writeHead(200, { "content-type": "application/vnd.docker.multiplexed-stream" });
      res.write(muxFrame(1, `${TS} first\n`));
    });
    const docker = dockerApi({
      transport: socketTransport(engine.path),
      project: "shop",
      services: ["app"],
    });
    const controller = new AbortController();
    const seen: string[] = [];

    for await (const line of docker.logs("shop-app-1", { follow: true }, controller.signal)) {
      seen.push(line.text);
      if (seen.length === 1) response?.write(muxFrame(2, `${TS} second\n`));
      if (seen.length === 2) controller.abort();
    }

    expect(seen).toEqual(["first", "second"]);
    await engine.closed;
    expect(engine.methods).toEqual(["GET"]);
  });

  it("gives unavailable when nothing listens on the socket", async () => {
    const docker = dockerApi({
      transport: socketTransport(await socketPath()),
      project: "shop",
      services: ["app"],
    });

    await expect(docker.inspect("shop-app-1")).rejects.toBeInstanceOf(DockerUnavailableError);
  });
});
