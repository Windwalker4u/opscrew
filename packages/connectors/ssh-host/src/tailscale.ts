// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Tailscale and Headscale private mesh network support (feature 056):
 * - `tailscale-mesh` host step: installs `tailscale` from Tailscale's official apt repository when
 *   absent, reads the pre-auth key exclusively from stdin into a root-only `/run/opscrew-tailscale.key`
 *   file (removed on exit), runs `tailscale up --auth-key=file:...` with tag-based server identity
 *   (and `--login-server=<url>` for Headscale), and allows SSH on `tailscale0` in ufw.
 * - `readTailscaleStatus`: read-only `tailscale status --json` inspection validated with zod.
 *
 * Auth keys never appear in host plans, command lines (`ps aux`), cloud-init, or logs.
 */
import type { RemoteExec } from "@opscrew/contracts";
import { OpsCrewError } from "@opscrew/core";
import { z } from "zod";
import { UFW_NETWORK_SSH_COMMENT } from "./constants";
import { APT_FUNCTIONS, buildScript } from "./shell";
import type { HostStep, SecretName } from "./types";
import { spaceList } from "./types";

/** The Linux network interface created by `tailscaled`. */
export const TAILSCALE_MESH_INTERFACE = "tailscale0";

/** A Tailscale/Headscale ACL tag (`tag:<name>`). */
export const TailscaleTagSchema = z.string().regex(/^tag:[a-z0-9][a-z0-9-]{0,48}$/, {
  message: "must be tag:<name> using lower-case letters, digits and hyphens",
});

/** HTTPS control plane URL for self-hosted Headscale (never plaintext HTTP or embedded credentials). */
export const TailscaleControlUrlSchema = z
  .string()
  .max(253)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (
          parsed.protocol === "https:" &&
          parsed.username === "" &&
          parsed.password === "" &&
          parsed.hostname.length > 0
        );
      } catch {
        return false;
      }
    },
    { message: "must be an HTTPS URL without embedded credentials" },
  );

/** Parameters for the `tailscale-mesh` host step (never includes an auth key). */
export const TailscaleMeshParamsSchema = z
  .strictObject({
    provider: z.enum(["tailscale", "headscale"]),
    controlUrl: TailscaleControlUrlSchema.optional(),
    hostname: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, {
      message: "must be a lower-case hostname (letters, digits and hyphens)",
    }),
    tags: z.array(TailscaleTagSchema).min(1).max(8),
    sshPort: z.number().int().min(1).max(65535),
    acceptDns: z.boolean(),
    remove: z.literal(true).optional(),
  })
  .refine((p) => p.provider !== "headscale" || p.controlUrl !== undefined, {
    path: ["controlUrl"],
    message: "Headscale requires an HTTPS controlUrl",
  })
  .refine((p) => p.provider !== "tailscale" || p.controlUrl === undefined, {
    path: ["controlUrl"],
    message: "Tailscale uses its default control plane and does not accept controlUrl",
  });
export type TailscaleMeshParams = z.infer<typeof TailscaleMeshParamsSchema>;

/** Serializes validated mesh parameters into flat `HostStep.params` for canonical hashing. */
export function tailscaleMeshFields(
  params: TailscaleMeshParams,
): Record<string, string | number | boolean> {
  return {
    provider: params.provider,
    ...(params.controlUrl !== undefined ? { controlUrl: params.controlUrl } : {}),
    hostname: params.hostname,
    tags: [...new Set(params.tags)].sort().join(" "),
    sshPort: params.sshPort,
    acceptDns: params.acceptDns,
    ...(params.remove === true ? { remove: true } : {}),
  };
}

/** Reads `HostStep.params` back into validated {@link TailscaleMeshParams}. */
export const TailscaleMeshFieldsSchema = z
  .strictObject({
    provider: z.enum(["tailscale", "headscale"]),
    controlUrl: z.string().optional(),
    hostname: z.string(),
    tags: spaceList,
    sshPort: z.number(),
    acceptDns: z.boolean(),
    remove: z.literal(true).optional(),
  })
  .pipe(TailscaleMeshParamsSchema);

const MINUTE = 60_000;

/**
 * Generates check, apply, and verify shell scripts for the `tailscale-mesh` host step.
 * Auth keys arrive exclusively via stdin (`tailscaleAuthKey`) and are passed to `tailscale up`
 * through a root-only `/run/opscrew-tailscale.key` file removed immediately by an EXIT trap.
 */
export function tailscaleMeshStepScripts(step: HostStep): {
  check: string;
  apply: string;
  verify: string;
  secrets?: { names: readonly SecretName[]; required: boolean };
  doing: string;
  timeoutMs: number;
} {
  const parsed = TailscaleMeshFieldsSchema.safeParse(step.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OpsCrewError(
      "INVALID_INPUT",
      `The host plan's "tailscale-mesh" step has invalid parameters (${issue?.path.join(".") || "params"}: ${issue?.message ?? "invalid"}).`,
      { hint: "Run opscrew vpn mesh again to make a fresh host plan." },
    );
  }
  const p = parsed.data;
  const tagsCsv = [...new Set(p.tags)].sort().join(",");
  const scriptParams = {
    PROVIDER: p.provider,
    CONTROL_URL: p.controlUrl ?? "",
    HOSTNAME: p.hostname,
    TAGS_CSV: tagsCsv,
    SSH_PORT: p.sshPort,
    ACCEPT_DNS: p.acceptDns ? "true" : "false",
    IFACE: TAILSCALE_MESH_INTERFACE,
    SSH_COMMENT: UFW_NETWORK_SSH_COMMENT,
  };

  if (p.remove === true) {
    const verifyBody = `  if command -v tailscale >/dev/null 2>&1; then
    st=$(tailscale status --json 2>/dev/null || true)
    if printf '%s' "$st" | grep -q '"BackendState"[[:space:]]*:[[:space:]]*"Running"'; then return 1; fi
  fi
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | grep -q "in on $IFACE to any port $SSH_PORT proto tcp"; then
    return 1
  fi`;
    return {
      check: buildScript(
        "tailscale-mesh.remove.check",
        scriptParams,
        `${APT_FUNCTIONS}
verify_state() {
${verifyBody}
}
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
        { tolerant: true },
      ),
      apply: buildScript(
        "tailscale-mesh.remove.apply",
        scriptParams,
        `trap '' HUP PIPE
${APT_FUNCTIONS}
if command -v tailscale >/dev/null 2>&1; then
  tailscale logout >/dev/null 2>&1 || tailscale down >/dev/null 2>&1 || true
fi
if command -v ufw >/dev/null 2>&1; then
  ufw --force delete allow in on "$IFACE" to any port "$SSH_PORT" proto tcp >/dev/null 2>&1 || true
fi`,
      ),
      verify: buildScript(
        "tailscale-mesh.remove.verify",
        scriptParams,
        `${APT_FUNCTIONS}
verify_state() {
${verifyBody}
}
verify_state || fail 'Tailscale is still connected or its ufw SSH rule is still present.' 5`,
      ),
      doing: `leaving the ${p.provider === "headscale" ? "Headscale" : "Tailscale"} mesh network`,
      timeoutMs: 3 * MINUTE,
    };
  }

  const verifyBody = `  command -v tailscale >/dev/null 2>&1 || return 1
  systemctl is-active --quiet tailscaled || return 1
  st=$(tailscale status --json 2>/dev/null) || return 1
  printf '%s' "$st" | grep -q '"BackendState"[[:space:]]*:[[:space:]]*"Running"' || return 1
  printf '%s' "$st" | grep -q '"HostName"[[:space:]]*:[[:space:]]*"'"$HOSTNAME"'"' || return 1
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | head -n 1 | grep -q 'Status: active'; then
    ufw status 2>/dev/null | grep -q "$SSH_PORT/tcp on $IFACE" || ufw show added 2>/dev/null | grep -q "in on $IFACE to any port $SSH_PORT proto tcp" || return 1
  fi`;

  const applyBody = `trap '' HUP PIPE
${APT_FUNCTIONS}
umask 077
IFS= read -r AUTH_KEY || true
[ -n "$AUTH_KEY" ] || fail 'Missing Tailscale/Headscale auth key on standard input.'
KEY_FILE=/run/opscrew-tailscale.key
cleanup_key() { rm -f "$KEY_FILE"; }
trap cleanup_key EXIT INT TERM
if ! command -v tailscale >/dev/null 2>&1; then
  . /etc/os-release
  distro="\${ID:-ubuntu}"
  codename="\${UBUNTU_CODENAME:-\${VERSION_CODENAME:-}}"
  [ -n "$codename" ] || fail 'OpsCrew could not read the release codename from /etc/os-release.'
  apt_get update || fail 'apt-get update failed before installing Tailscale.'
  apt_get install ca-certificates curl || fail 'Installing ca-certificates and curl failed.'
  install -m 0755 -d /usr/share/keyrings
  curl -fsSL "https://pkgs.tailscale.com/stable/$distro/$codename.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg ||
    fail 'OpsCrew could not download Tailscale signing key.'
  curl -fsSL "https://pkgs.tailscale.com/stable/$distro/$codename.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list ||
    fail 'OpsCrew could not download Tailscale apt source list.'
  apt_get update || fail 'apt-get update failed after adding Tailscale repository.'
  apt_get install tailscale || fail 'Installing tailscale package failed.'
fi
systemctl enable --now tailscaled || fail 'tailscaled service failed to start.'
printf '%s' "$AUTH_KEY" > "$KEY_FILE"
chmod 0600 "$KEY_FILE"
unset AUTH_KEY
if [ -n "$CONTROL_URL" ]; then
  tailscale up --auth-key="file:$KEY_FILE" --login-server="$CONTROL_URL" --hostname="$HOSTNAME" --advertise-tags="$TAGS_CSV" --accept-dns="$ACCEPT_DNS" ||
    fail 'tailscale up failed against the Headscale control plane.'
else
  tailscale up --auth-key="file:$KEY_FILE" --hostname="$HOSTNAME" --advertise-tags="$TAGS_CSV" --accept-dns="$ACCEPT_DNS" ||
    fail 'tailscale up failed against Tailscale.'
fi
rm -f "$KEY_FILE"
if command -v ufw >/dev/null 2>&1; then
  ufw allow in on "$IFACE" to any port "$SSH_PORT" proto tcp comment "$SSH_COMMENT" >/dev/null ||
    fail "Could not add ufw SSH rule on $IFACE."
fi`;

  return {
    check: buildScript(
      "tailscale-mesh.check",
      scriptParams,
      `${APT_FUNCTIONS}
verify_state() {
${verifyBody}
}
if command -v tailscale >/dev/null 2>&1; then echo prev.installed=true; else echo prev.installed=false; fi
if verify_state >/dev/null 2>&1; then echo state=in-place; else echo state=change; fi`,
      { tolerant: true },
    ),
    apply: buildScript("tailscale-mesh.apply", scriptParams, applyBody),
    verify: buildScript(
      "tailscale-mesh.verify",
      scriptParams,
      `${APT_FUNCTIONS}
verify_state() {
${verifyBody}
}
verify_state || fail 'The server is not connected to the mesh network as planned.' 5`,
    ),
    secrets: { names: ["tailscaleAuthKey"], required: true },
    doing: `joining the ${p.provider === "headscale" ? "Headscale" : "Tailscale"} mesh network`,
    timeoutMs: 10 * MINUTE,
  };
}

/** Raw peer/self entry from `tailscale status --json`. */
const RawTailscaleNodeSchema = z.object({
  HostName: z.string().optional().default(""),
  DNSName: z.string().optional(),
  TailscaleIPs: z.array(z.string()).nullable().optional(),
  Online: z.boolean().optional().default(false),
  LastHandshake: z.string().optional(),
  Tags: z.array(z.string()).nullable().optional(),
});

const RawTailscaleStatusSchema = z.object({
  BackendState: z.string(),
  Self: RawTailscaleNodeSchema.nullable().optional(),
  Peer: z.record(z.string(), RawTailscaleNodeSchema).nullable().optional(),
});

/** Normalized node status returned by {@link readTailscaleStatus}. */
export interface TailscalePeerStatus {
  hostname: string;
  dnsName?: string;
  tailscaleIps: string[];
  online: boolean;
  /** Absent when the peer has never completed a handshake (Go zero time `0001-01-01T00:00:00Z`). */
  lastHandshake?: Date;
  tags: string[];
}

/** Normalized output of `tailscale status --json`. */
export interface TailscaleStatus {
  backendState: string;
  self?: TailscalePeerStatus;
  peers: TailscalePeerStatus[];
}

function parseHandshake(raw: string | undefined): Date | undefined {
  if (raw === undefined || raw === "" || raw.startsWith("0001-01-01")) return undefined;
  const date = new Date(raw);
  return Number.isNaN(date.getTime()) || date.getUTCFullYear() <= 1 ? undefined : date;
}

function toPeerStatus(raw: z.infer<typeof RawTailscaleNodeSchema>): TailscalePeerStatus {
  const handshake = parseHandshake(raw.LastHandshake);
  const dnsName = raw.DNSName?.replace(/\.$/, "");
  return {
    hostname: raw.HostName,
    ...(dnsName !== undefined && dnsName !== "" ? { dnsName } : {}),
    tailscaleIps: raw.TailscaleIPs ?? [],
    online: raw.Online,
    ...(handshake !== undefined ? { lastHandshake: handshake } : {}),
    tags: raw.Tags ?? [],
  };
}

/** Parses raw JSON text from `tailscale status --json`. */
export function parseTailscaleStatus(jsonText: string): TailscaleStatus {
  let raw: unknown;
  try {
    raw = JSON.parse(jsonText);
  } catch (error) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "OpsCrew could not parse the JSON output of `tailscale status --json`.",
      { hint: "Check `tailscale status` on the server.", cause: error },
    );
  }
  const parsed = RawTailscaleStatusSchema.safeParse(raw);
  if (!parsed.success) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      "The output of `tailscale status --json` did not match the expected structure.",
      { hint: "Check `tailscale status` on the server.", cause: parsed.error },
    );
  }
  const self =
    parsed.data.Self !== undefined && parsed.data.Self !== null
      ? toPeerStatus(parsed.data.Self)
      : undefined;
  const peers = Object.values(parsed.data.Peer ?? {}).map(toPeerStatus);
  return {
    backendState: parsed.data.BackendState,
    ...(self !== undefined ? { self } : {}),
    peers,
  };
}

/**
 * Reads the server's Tailscale/Headscale mesh status via `tailscale status --json` (read-only).
 * Never reads or returns any auth key or private key.
 */
export async function readTailscaleStatus(remote: RemoteExec): Promise<TailscaleStatus> {
  const result = await remote.run("tailscale status --json", { timeoutMs: 30_000 });
  if (result.exitCode !== 0) {
    throw new OpsCrewError(
      "COMMAND_FAILED",
      `OpsCrew could not read Tailscale status on ${remote.host}.`,
      { hint: "Check that tailscaled is installed and running (`tailscale status`)." },
    );
  }
  return parseTailscaleStatus(result.stdout);
}
