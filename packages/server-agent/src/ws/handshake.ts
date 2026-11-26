/**
 * The opening handshake (RFC 6455, 4.1–4.2) from the agent's side: the upgrade request's headers
 * and the check of the dashboard's answer.
 */
import { createHash } from "node:crypto";

const ACCEPT_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

/** The status and headers of the answer to the upgrade request, with Node's lower-case names. */
export interface UpgradeAnswer {
  status: number;
  headers: Record<string, string | string[] | undefined>;
}

/** `open` on a valid upgrade, `refused` when the dashboard refused the token, else `failed`. */
export type HandshakeResult =
  | { kind: "open" }
  | { kind: "refused"; status: 401 | 403 }
  | { kind: "failed"; reason: string };

/** A `Sec-WebSocket-Key`: 16 bytes from `randomBytes`, in base64. */
export function newKey(randomBytes: (size: number) => Uint8Array): string {
  return Buffer.from(randomBytes(16)).toString("base64");
}

/** The upgrade request's headers, with the agent's token as a bearer. */
export function upgradeHeaders(token: string, key: string): Record<string, string> {
  return {
    Upgrade: "websocket",
    Connection: "Upgrade",
    "Sec-WebSocket-Version": "13",
    "Sec-WebSocket-Key": key,
    Authorization: `Bearer ${token}`,
  };
}

/** The `Sec-WebSocket-Accept` a server must answer for `key`. */
export function acceptFor(key: string): string {
  return createHash("sha1").update(`${key}${ACCEPT_GUID}`).digest("base64");
}

function header(answer: UpgradeAnswer, name: string): string {
  const value = answer.headers[name];
  return (Array.isArray(value) ? value.join(",") : (value ?? "")).trim();
}

/** Checks the dashboard's answer to the upgrade request sent with `key`. */
export function checkUpgrade(answer: UpgradeAnswer, key: string): HandshakeResult {
  if (answer.status === 401 || answer.status === 403) {
    return { kind: "refused", status: answer.status };
  }
  if (answer.status !== 101) return { kind: "failed", reason: `HTTP ${answer.status}` };
  const upgrade = header(answer, "upgrade").toLowerCase() === "websocket";
  const connection = header(answer, "connection")
    .toLowerCase()
    .split(/\s*,\s*/)
    .includes("upgrade");
  if (!upgrade || !connection) return { kind: "failed", reason: "no WebSocket upgrade" };
  if (header(answer, "sec-websocket-accept") !== acceptFor(key)) {
    return { kind: "failed", reason: "a wrong Sec-WebSocket-Accept" };
  }
  return { kind: "open" };
}
