// biome-ignore-all lint/suspicious/noTemplateCurlyInString: shell scripts for remote host execution.
/**
 * Tailscale and Headscale private mesh network support (feature 056):
 * - `tailscale-mesh` host step: installs `tailscale` from Tailscale's official apt repository when
 *   absent, reads the pre-auth key exclusively from stdin into a root-only `/run/opscrew-tailscale.key`
 *   file (removed on exit), runs `tailscale up --auth-key=file:...` with tag-based server identity
 *   (and `--login-server=<url>` for Headscale), allows SSH on `tailscale0` in ufw, and optionally
 *   validates and applies a merged Headscale ACL policy via Headscale's CLI.
 * - `readTailscaleStatus`: read-only `tailscale status --json` inspection validated with zod.
 * - `readHeadscalePolicy`: read-only Headscale policy fetch (`headscale policy get` or file read).
 *
 * Auth keys never appear in host plans, command lines (`ps aux`), cloud-init, or logs.
 */
import type { RemoteExec } from "@opscrew/contracts";
import {
  MeshControlUrlSchema,
  MeshTagSchema,
  OpsCrewError,
  sha256Hex,
  TAILSCALE_INTERFACE,
} from "@opscrew/core";
import { z } from "zod";
import { UFW_NETWORK_SSH_COMMENT } from "./constants";
import { APT_FUNCTIONS, buildScript } from "./shell";
import type { HostStep, SecretName } from "./types";
import { spaceList } from "./types";

export { MeshControlUrlSchema, MeshTagSchema, TAILSCALE_INTERFACE };

/** Default Headscale policy file path when Headscale runs in `policy.mode: file`. */
export const DEFAULT_HEADSCALE_POLICY_PATH = "/etc/headscale/policy.hujson";

/** Safe absolute path for a Headscale policy file (no whitespace or shell metacharacters). */
const HeadscalePolicyPathSchema = z
  .string()
  .regex(/^\/[A-Za-z0-9_./-]{1,200}$/, {
    message: "must be an absolute path without spaces or shell metacharacters",
  })
  .refine((p) => !p.includes(".."), { message: "must not contain .." });

/** Parameters for the `tailscale-mesh` host step (never includes an auth key). */
export const TailscaleMeshParamsSchema = z
  .strictObject({
    provider: z.enum(["tailscale", "headscale"]),
    controlUrl: MeshControlUrlSchema.optional(),
    hostname: z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, {
      message: "must be a lower-case hostname (letters, digits and hyphens)",
    }),
    tags: z.array(MeshTagSchema).min(1).max(16),
    sshPort: z.number().int().min(1).max(65535),
    acceptDns: z.boolean(),
    remove: z.literal(true).optional(),
    /**
     * Optional merged Headscale ACL policy JSON/HuJSON (non-secret) to validate with
     * `headscale check policy` and apply via `headscale policy set` or policy file + reload.
     */
    headscalePolicy: z
      .string()
      .min(2)
      .max(65_536)
      .refine((text) => !text.includes("\0"), { message: "must not contain NUL bytes" })
      .optional(),
    headscalePolicyPath: HeadscalePolicyPathSchema.optional(),
  })
  .refine((p) => p.provider !== "headscale" || p.controlUrl !== undefined, {
    path: ["controlUrl"],
    message: "Headscale requires an HTTPS controlUrl",
  })
  .refine((p) => p.provider !== "tailscale" || p.controlUrl === undefined, {
    path: ["controlUrl"],
    message: "Tailscale uses its default control plane and does not accept controlUrl",
  })
  .refine((p) => p.provider === "headscale" || p.headscalePolicy === undefined, {
    path: ["headscalePolicy"],
    message: "headscalePolicy is only valid when provider is headscale",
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
    ...(params.headscalePolicy !== undefined ? { headscalePolicy: params.headscalePolicy } : {}),
    ...(params.headscalePolicyPath !== undefined
      ? { headscalePolicyPath: params.headscalePolicyPath }
      : {}),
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
    headscalePolicy: z.string().optional(),
    headscalePolicyPath: z.string().optional(),
  })
  .pipe(TailscaleMeshParamsSchema);

const MINUTE = 60_000;

/**
 * POSIX shell helper that returns 0 ONLY when `tailscale status --json` reports
 * `BackendState == "Running"` AND `Self.HostName == "$HOSTNAME"` (never matching a peer's
 * `HostName` inside `"Peer"`). Uses `jq` when present, else extracts only the `"Self": { ... }`
 * object with `awk` (tracking JSON string & brace depth).
 */
export const SELF_HOSTNAME_CHECK_HELPER = `self_hostname_matches() {
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$1" | jq -e --arg h "$2" '.BackendState == "Running" and .Self.HostName == $h' >/dev/null 2>&1
    return $?
  fi
  printf '%s' "$1" | grep -q '"BackendState"[[:space:]]*:[[:space:]]*"Running"' || return 1
  self_json=$(printf '%s' "$1" | awk '
    BEGIN { in_self = 0; depth = 0; in_str = 0; esc = 0; buf = "" }
    {
      line = $0
      if (!in_self) {
        pos = index(line, "\\"Self\\"")
        if (pos == 0) next
        line = substr(line, pos + 6)
        brace = index(line, "{")
        if (brace == 0) next
        in_self = 1
        line = substr(line, brace)
      }
      n = length(line)
      for (i = 1; i <= n; i++) {
        c = substr(line, i, 1)
        buf = buf c
        if (in_str) {
          if (esc) esc = 0
          else if (c == "\\\\") esc = 1
          else if (c == "\\"") in_str = 0
        } else {
          if (c == "\\"") in_str = 1
          else if (c == "{") depth++
          else if (c == "}") {
            depth--
            if (depth == 0) { print buf; exit 0 }
          }
        }
      }
      buf = buf "\\n"
    }
  ')
  [ -n "$self_json" ] || return 1
  printf '%s' "$self_json" | grep -q '"HostName"[[:space:]]*:[[:space:]]*"'"$2"'"'
}`;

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
  const policyText = p.headscalePolicy ?? "";
  const policyPath = p.headscalePolicyPath ?? DEFAULT_HEADSCALE_POLICY_PATH;
  const policyB64 = policyText !== "" ? Buffer.from(policyText, "utf8").toString("base64") : "";
  const policySha256 = policyText !== "" ? sha256Hex(policyText) : "";

  const scriptParams = {
    PROVIDER: p.provider,
    CONTROL_URL: p.controlUrl ?? "",
    HOSTNAME: p.hostname,
    TAGS_CSV: tagsCsv,
    SSH_PORT: p.sshPort,
    ACCEPT_DNS: p.acceptDns ? "true" : "false",
    IFACE: TAILSCALE_INTERFACE,
    SSH_COMMENT: UFW_NETWORK_SSH_COMMENT,
    HEADSCALE_POLICY_B64: policyB64,
    HEADSCALE_POLICY_SHA256: policySha256,
    HEADSCALE_POLICY_PATH: policyPath,
  };

  if (p.remove === true) {
    const verifyBody = `  if command -v tailscale >/dev/null 2>&1; then
    st=$(tailscale status --json 2>/dev/null || true)
    if printf '%s' "$st" | grep -q '"BackendState"[[:space:]]*:[[:space:]]*"Running"'; then return 1; fi
  fi
  if command -v ufw >/dev/null 2>&1; then
    if ufw status 2>/dev/null | grep -qE "(^|[[:space:]])$SSH_PORT/tcp[[:space:]]+on[[:space:]]+$IFACE([[:space:]]|$)"; then return 1; fi
    if ufw show added 2>/dev/null | grep -q "in on $IFACE to any port $SSH_PORT proto tcp"; then return 1; fi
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

  const policyCheckSnippet = `  if [ -n "$HEADSCALE_POLICY_SHA256" ]; then
    command -v headscale >/dev/null 2>&1 || return 1
    live_sum=''
    if [ -f "$HEADSCALE_POLICY_PATH" ]; then
      live_sum=$(sha256sum "$HEADSCALE_POLICY_PATH" | cut -d ' ' -f 1)
    else
      live_sum=$(headscale policy get 2>/dev/null | sha256sum | cut -d ' ' -f 1)
    fi
    [ "$live_sum" = "$HEADSCALE_POLICY_SHA256" ] || return 1
  fi`;

  const verifyBody = `  command -v tailscale >/dev/null 2>&1 || return 1
  systemctl is-active --quiet tailscaled || return 1
  st=$(tailscale status --json 2>/dev/null) || return 1
  self_hostname_matches "$st" "$HOSTNAME" || return 1
  if command -v ufw >/dev/null 2>&1 && ufw status 2>/dev/null | head -n 1 | grep -q 'Status: active'; then
    ufw status 2>/dev/null | grep -qE "(^|[[:space:]])$SSH_PORT/tcp[[:space:]]+on[[:space:]]+$IFACE([[:space:]]|$)" || ufw show added 2>/dev/null | grep -q "in on $IFACE to any port $SSH_PORT proto tcp" || return 1
  fi
${policyCheckSnippet}`;

  const applyBody = `trap '' HUP PIPE
${APT_FUNCTIONS}
${SELF_HOSTNAME_CHECK_HELPER}
umask 077
IFS= read -r AUTH_KEY || true
[ -n "$AUTH_KEY" ] || fail 'Missing Tailscale/Headscale auth key on standard input.'
KEY_FILE=/run/opscrew-tailscale.key
POLICY_TMP=/run/opscrew-headscale-policy.hujson
cleanup_temp() { rm -f "$KEY_FILE" "$POLICY_TMP"; }
trap cleanup_temp EXIT INT TERM
if [ -n "$HEADSCALE_POLICY_B64" ]; then
  command -v headscale >/dev/null 2>&1 || fail 'headscale CLI is not installed on this server, so OpsCrew cannot apply the Headscale ACL policy here.'
  printf '%s' "$HEADSCALE_POLICY_B64" | base64 -d > "$POLICY_TMP"
  chmod 0644 "$POLICY_TMP"
  headscale check policy --file "$POLICY_TMP" >/dev/null || fail 'Headscale rejected the merged ACL policy (headscale check policy failed); nothing was changed.'
  if headscale policy set --file "$POLICY_TMP" >/dev/null 2>&1; then
    :
  else
    install -d -m 0755 "$(dirname "$HEADSCALE_POLICY_PATH")"
    install -m 0644 "$POLICY_TMP" "$HEADSCALE_POLICY_PATH"
    systemctl reload headscale >/dev/null 2>&1 || pkill -HUP -x headscale >/dev/null 2>&1 || true
  fi
  rm -f "$POLICY_TMP"
fi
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
${SELF_HOSTNAME_CHECK_HELPER}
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
${SELF_HOSTNAME_CHECK_HELPER}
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

/**
 * Reads the current Headscale policy on `remote` (read-only): prefers `headscale policy get`
 * (database mode), falling back to reading `policyPath` (file mode). Returns `""` when no policy
 * is present yet.
 */
export async function readHeadscalePolicy(
  remote: RemoteExec,
  policyPath: string = DEFAULT_HEADSCALE_POLICY_PATH,
): Promise<string> {
  const parsed = HeadscalePolicyPathSchema.safeParse(policyPath);
  if (!parsed.success) {
    throw new OpsCrewError("INVALID_INPUT", `Invalid Headscale policy path: ${policyPath}.`);
  }
  const script = buildScript(
    "headscale-policy.read",
    { POLICY_PATH: parsed.data },
    `if command -v headscale >/dev/null 2>&1; then
  if out=$(headscale policy get 2>/dev/null) && [ -n "$out" ]; then
    printf '%s\\n' "$out"
    exit 0
  fi
fi
if [ -f "$POLICY_PATH" ] && [ ! -L "$POLICY_PATH" ]; then
  cat "$POLICY_PATH"
fi`,
    { tolerant: true },
  );
  const result = await remote.run(script, { timeoutMs: 30_000 });
  if (result.exitCode !== 0) return "";
  return result.stdout;
}

/**
 * Read-only inspection snippet for `INSPECT_SECTIONS` ("tailscale"): reports whether `tailscale`
 * and `headscale` are installed, whether `tailscaled` is active, and `tailscale status --json`
 * (single line). Never reads any auth key or private key.
 */
export const TAILSCALE_INSPECT_SNIPPET = `if command -v tailscale >/dev/null 2>&1; then echo installed=yes; else echo installed=no; fi
if command -v headscale >/dev/null 2>&1; then echo headscale=yes; else echo headscale=no; fi
if systemctl is-active --quiet tailscaled 2>/dev/null; then echo running=yes; else echo running=no; fi
if command -v tailscale >/dev/null 2>&1; then
  st=$(tailscale status --json 2>/dev/null | tr '\\r\\n' '  ') || st=''
  if [ -n "$st" ]; then printf 'status=%s\\n' "$st"; fi
fi`;

/** Read-only mesh state parsed from {@link TAILSCALE_INSPECT_SNIPPET}. */
export interface TailscaleFacts {
  installed: boolean;
  running: boolean;
  backendState: string | null;
  hostname: string | null;
  ips: string[];
  dnsName: string | null;
  tags: string[];
  headscaleInstalled: boolean;
}

/** Parses the output of {@link TAILSCALE_INSPECT_SNIPPET}; undefined when the section was absent. */
export function parseTailscaleInspect(text: string): TailscaleFacts | undefined {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;
  let installed = false;
  let running = false;
  let headscaleInstalled = false;
  let statusJson: string | undefined;
  for (const line of lines) {
    if (line === "installed=yes") installed = true;
    else if (line === "running=yes") running = true;
    else if (line === "headscale=yes") headscaleInstalled = true;
    else if (line.startsWith("status=")) statusJson = line.slice("status=".length);
  }
  let backendState: string | null = null;
  let hostname: string | null = null;
  let ips: string[] = [];
  let dnsName: string | null = null;
  let tags: string[] = [];
  if (statusJson !== undefined && statusJson !== "") {
    try {
      const parsed = parseTailscaleStatus(statusJson);
      backendState = parsed.backendState;
      hostname = parsed.self?.hostname || null;
      ips = parsed.self?.tailscaleIps ?? [];
      dnsName = parsed.self?.dnsName ?? null;
      tags = parsed.self?.tags ?? [];
    } catch {
      // Malformed or partial output leaves fields null; drift treats it as not connected.
    }
  }
  return {
    installed,
    running,
    backendState,
    hostname,
    ips,
    dnsName,
    tags,
    headscaleInstalled,
  };
}
