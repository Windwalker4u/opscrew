import { request } from "node:http";
import type { EngineTransport } from "./api";

/**
 * The Engine API over `node:http` on a Unix socket: the agent's proxy, at the path `DOCKER_HOST`
 * names. The body streams as Docker sends it; aborting `signal` ends the request.
 */
export function socketTransport(socketPath: string): EngineTransport {
  return {
    request(method, path, signal) {
      return new Promise((resolve, reject) => {
        const req = request({ socketPath, path, method, signal }, (res) => {
          resolve({ status: res.statusCode ?? 0, body: res });
        });
        req.on("error", reject);
        req.end();
      });
    },
  };
}
