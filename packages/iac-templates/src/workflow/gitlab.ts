// biome-ignore-all lint/suspicious/noTemplateCurlyInString: these strings are bash and GitLab CI syntax, not JavaScript templates.
import { OpsCrewError } from "@opscrew/core";
import {
  APP_SERVER,
  type DeployPlan,
  githubEnvironmentFor,
  isCloudTarget,
  servicesOn,
  snapshotOffsiteOf,
} from "@opscrew/plan-schema";
import { stringify } from "yaml";
import { initStepsFor } from "../catalog";
import { additionsPath, appDir, EDGE_DIR } from "../edge";
import { IMAGES } from "../pins";
import { certbotHosts, type RuntimeContext, renderRuntimeFiles } from "../runtime";
import { shellQuote } from "../runtime/services";
import { runtimeDir } from "../runtime-dir";
import { tunnelMode } from "../tunnel";
import type { RenderedFile } from "../types";
import {
  DEPLOY_SECRETS,
  deploySecretName,
  environmentName,
  environmentTag,
  hasReleaseDbEnv,
  hasWorkerDbEnv,
  healthPath,
  imageSubpath,
  provisionCommand,
  RELEASE_DB_ENV,
  runnerLabel,
  serviceEnvSecret,
  WORKER_DB_ENV,
} from "./shared";
import { OFFSITE_ENV_FILE, OFFSITE_ENV_SECRET } from "./snapshot-script";
import { snapshotParts } from "./snapshots";
import { dockerConfig, type EdgeFiles, START_OUTCOME, switchCommands } from "./switch";

interface GitLabEnvFile {
  file: string;
  variable: string;
}

/**
 * The GitLab environment an app's environment deploys and rolls back in, and the scope of its
 * CI/CD variables (provision): `production` for the first app's prod, `<env>` for its other
 * environments, `<key>-production` and `<key>-<env>` for a further app ({@link
 * githubEnvironmentFor}), wherever its secrets live, so no two environments or apps share GitLab's
 * deploy history or protection rules. A rollback pipeline names it in its `target` input.
 */
export function gitlabEnvironmentName(plan: DeployPlan): string {
  return githubEnvironmentFor(plan.app.key, plan.environment?.name);
}

/**
 * The parts of the names of an app's environment's pipeline file and jobs: none for the first
 * app's prod, whose jobs are in `.gitlab-ci.yml`; the key and the environment's name for the files
 * it includes (`workflowPathFor`), so no two apps' or environments' jobs share a name.
 */
function nameParts(plan: DeployPlan): string[] {
  const env = plan.environment?.name;
  return [plan.app.key, env === "prod" ? undefined : env].filter((part) => part !== undefined);
}

/**
 * `.gitlab-ci.yml`'s pipeline inputs (`spec:inputs`), each set as the global variable beside it so
 * every job, the included files' too, reads it in its rules. GitLab allows only `.gitlab-ci.yml`
 * to declare a pipeline's inputs (https://docs.gitlab.com/ci/inputs/), and inputs are not pipeline
 * variables, which new GitLab.com projects refuse by default since GitLab 17.7
 * (https://docs.gitlab.com/ci/variables/#restrict-pipeline-variables).
 */
const PIPELINE_INPUTS = {
  mode: {
    variable: "OPSCREW_MODE",
    spec: {
      description: "deploy (the default), or rollback: deploy the image rollback_to names again.",
      options: ["deploy", "rollback"],
      default: "deploy",
    },
  },
  target: {
    variable: "OPSCREW_TARGET",
    spec: {
      description:
        "The GitLab environment to act on (production, staging, <app>-production, …). Empty deploys every environment that follows the branch; a rollback needs one.",
      default: "",
    },
  },
  rollback_to: {
    variable: "OPSCREW_ROLLBACK_TO",
    spec: {
      description: "In a rollback, the digest (sha256:…) of the app's image to deploy again.",
      default: "",
      regex: "^(sha256:[0-9a-f]{64})?$",
    },
  },
  cloud_job: {
    variable: "OPSCREW_CLOUD_JOB",
    spec: {
      description:
        "Set by OpsCrew's dashboard for its own jobs (.gitlab/opscrew-cloud.yml): OpsCrew's deploy jobs then skip.",
      default: "",
    },
  },
  cloud_args: {
    variable: "OPSCREW_CLOUD_ARGS",
    spec: {
      description:
        "Set by OpsCrew's dashboard beside cloud_job: that job's parameters, which only its own file reads.",
      default: "",
    },
  },
} as const;

/** The files `.gitlab-ci.yml` includes: the other apps' and environments' pipelines. */
const DEPLOY_FILES = ".gitlab/opscrew-deploy-*.yml";
/** The dashboard's jobs, which `.gitlab-ci.yml` includes when the repository has them. */
const CLOUD_FILE = ".gitlab/opscrew-cloud.yml";

/** First in every job's rules: none of OpsCrew's jobs runs in a dashboard pipeline. */
const CLOUD_JOB_SKIP = { if: "$OPSCREW_CLOUD_JOB", when: "never" };

/**
 * The shell functions a job defines before any value reaches the server's shell, where it is
 * parsed again: a pipeline variable can replace even GitLab's predefined variables on a project
 * that allows them. `safe_word NAME VALUE` refuses an empty value, one starting with `-`, and any
 * character outside an image reference's or a host's (letters, digits, `./:@_-`, spelt out so no
 * locale widens a range); `image_digest NAME VALUE BASE` refuses anything but
 * `BASE@sha256:<64 lower-case hex>`. Either stops the job before anything changes.
 */
const GUARD_FUNCTIONS = [
  'refuse_value() { echo "The value of $1 is not one OpsCrew passes on to the server, so nothing changed. Start the pipeline without pipeline variables." >&2; exit 1; }',
  'safe_word() { case "$2" in "" | -* | *[!ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789./:@_-]*) refuse_value "$1" ;; esac; }',
  'image_digest() { case "$2" in "$3"@sha256:*) ;; *) refuse_value "$1" ;; esac; _hex="${2#"$3"@sha256:}"; case "$_hex" in "" | *[!0123456789abcdef]*) refuse_value "$1" ;; esac; if [ "${#_hex}" -ne 64 ]; then refuse_value "$1"; fi; }',
].join("\n");

/**
 * {@link GUARD_FUNCTIONS}, then the registry's names ({@link registrySetup}) and, over SSH, the
 * server's address, each checked with `safe_word`.
 */
function guardLines(plan: DeployPlan, ssh: boolean): string[] {
  return [
    GUARD_FUNCTIONS,
    [
      'safe_word CI_REGISTRY "$REGISTRY_HOST"',
      'safe_word CI_REGISTRY_USER "$CI_REGISTRY_USER"',
      'safe_word CI_REGISTRY_IMAGE "$APP_IMAGE_BASE"',
      ...(ssh ? [`safe_word ${deploySecretName(plan, DEPLOY_SECRETS.host)} "$DEPLOY_HOST"`] : []),
    ].join("\n"),
  ];
}

function readVar(varName: string): string {
  return `if [ -f "\${${varName}:-}" ]; then cat "\${${varName}}"; else printf '%s\\n' "\${${varName}:-}"; fi`;
}

function sshPreamble(plan: DeployPlan, sshPort: number): string[] {
  const hostVar = deploySecretName(plan, DEPLOY_SECRETS.host);
  const keyVar = deploySecretName(plan, DEPLOY_SECRETS.sshKey);
  const knownVar = deploySecretName(plan, DEPLOY_SECRETS.knownHosts);
  return [
    "set -eu",
    "mkdir -p ~/.ssh && chmod 700 ~/.ssh",
    `if [ -f "\${${keyVar}:-}" ]; then cp "\${${keyVar}}" ~/.ssh/id_deploy; else printf '%s\\n' "\${${keyVar}:-}" > ~/.ssh/id_deploy; fi`,
    "chmod 600 ~/.ssh/id_deploy",
    `if [ -f "\${${knownVar}:-}" ]; then cp "\${${knownVar}}" ~/.ssh/known_hosts; else printf '%s\\n' "\${${knownVar}:-}" > ~/.ssh/known_hosts; fi`,
    "chmod 644 ~/.ssh/known_hosts",
    `SSH_OPTS="-i ~/.ssh/id_deploy -p ${sshPort} -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=~/.ssh/known_hosts"`,
    `DEPLOY_HOST="$(${readVar(hostVar)} | tr -d '\\r\\n')"`,
  ];
}

function registrySetup(plan: DeployPlan): string[] {
  const customHost = plan.cicd.registryHost?.trim();
  const subpath = imageSubpath(plan);
  if (customHost && customHost.length > 0) {
    return [
      `REGISTRY_HOST=${shellQuote(customHost)}`,
      `PROJECT_PATH_LOWER="$(printf '%s' "$CI_PROJECT_PATH" | tr '[:upper:]' '[:lower:]')"`,
      `APP_IMAGE_BASE="\${REGISTRY_HOST}/\${PROJECT_PATH_LOWER}${subpath}"`,
    ];
  }
  return ['REGISTRY_HOST="$CI_REGISTRY"', `APP_IMAGE_BASE="$CI_REGISTRY_IMAGE${subpath}"`];
}

function gitlabEnvFiles(plan: DeployPlan): GitLabEnvFile[] {
  const files: GitLabEnvFile[] = [
    { file: "app.env", variable: deploySecretName(plan, DEPLOY_SECRETS.appEnv) },
  ];
  if (hasReleaseDbEnv(plan)) {
    files.push({
      file: RELEASE_DB_ENV.file,
      variable: deploySecretName(plan, RELEASE_DB_ENV.secret),
    });
  }
  if (hasWorkerDbEnv(plan)) {
    files.push({
      file: WORKER_DB_ENV.file,
      variable: deploySecretName(plan, WORKER_DB_ENV.secret),
    });
  }
  for (const service of servicesOn(plan, APP_SERVER)) {
    files.push({
      file: `${service.name}.env`,
      variable: deploySecretName(plan, serviceEnvSecret(service.name)),
    });
  }
  if (snapshotOffsiteOf(plan) !== undefined && snapshotParts(plan, APP_SERVER).length > 0) {
    files.push({
      file: OFFSITE_ENV_FILE,
      variable: deploySecretName(plan, OFFSITE_ENV_SECRET),
    });
  }
  return files;
}

function runtimeUploadPaths(plan: DeployPlan, includeAdditions: boolean): string[] {
  const dir = runtimeDir(plan);
  const top = renderRuntimeFiles(plan).map(
    (file) => `${dir}/${file.path.slice(dir.length + 1).split("/")[0]}`,
  );
  return [
    `${dir}/compose.yaml`,
    ...new Set(top),
    ...(includeAdditions ? [additionsPath(plan)] : []),
  ];
}

function dockerBuildLines(plan: DeployPlan, imageTag: string): string[] {
  const dockerfile = plan.app.dockerfile || "Dockerfile";
  const context = plan.app.buildContext || ".";
  const buildEnvVar = deploySecretName(plan, DEPLOY_SECRETS.buildEnv);
  const buildSecretsVar = deploySecretName(plan, DEPLOY_SECRETS.buildSecrets);
  const lines = [
    "export DOCKER_BUILDKIT=1",
    'BUILD_SECRETS_DIR="$(umask 077 && mktemp -d)"',
    'chmod 700 "$BUILD_SECRETS_DIR"',
    'cleanup_build_secrets() { rm -rf "$BUILD_SECRETS_DIR"; }',
    "trap cleanup_build_secrets EXIT",
    "set --",
    `if [ -n "\${${buildEnvVar}:-}" ]; then`,
    `  (umask 077 && (${readVar(buildEnvVar)}) > "$BUILD_SECRETS_DIR/_env")`,
    '  while IFS= read -r line || [ -n "$line" ]; do',
    '    case "$line" in',
    '      "" | "#"*) continue ;;',
    "      *=*)",
    '        arg_key="${line%%=*}"',
    '        case "$arg_key" in',
    '          "" | [0-9]* | *[!A-Za-z0-9_]*) echo "Invalid build arg name: $arg_key" >&2; exit 1 ;;',
    "        esac",
    '        set -- "$@" --build-arg "$line"',
    "        ;;",
    "    esac",
    '  done < "$BUILD_SECRETS_DIR/_env"',
    "fi",
    `if [ -n "\${${buildSecretsVar}:-}" ]; then`,
    `  (umask 077 && (${readVar(buildSecretsVar)}) > "$BUILD_SECRETS_DIR/_secrets")`,
    '  while IFS= read -r line || [ -n "$line" ]; do',
    '    case "$line" in',
    '      "" | "#"*) continue ;;',
    "      *=*)",
    '        secret_key="${line%%=*}"',
    '        secret_val="${line#*=}"',
    '        case "$secret_key" in',
    '          "" | [0-9]* | *[!A-Za-z0-9_]*) echo "Invalid build secret name: $secret_key" >&2; exit 1 ;;',
    "        esac",
    '        (umask 077 && printf \'%s\' "$secret_val" > "$BUILD_SECRETS_DIR/$secret_key")',
    '        chmod 600 "$BUILD_SECRETS_DIR/$secret_key"',
    '        set -- "$@" --secret "id=$secret_key,src=$BUILD_SECRETS_DIR/$secret_key"',
    "        ;;",
    "    esac",
    '  done < "$BUILD_SECRETS_DIR/_secrets"',
    "fi",
    `docker build --pull -f ${shellQuote(dockerfile)} "$@" -t "${imageTag}" ${shellQuote(context)}`,
  ];
  return [lines.join("\n")];
}

function releaseDbEnvCheckLines(plan: DeployPlan): string[] {
  if (!hasReleaseDbEnv(plan)) return [];
  const variable = deploySecretName(plan, RELEASE_DB_ENV.secret);
  return [
    [
      `RELEASE_DB_ENV_CONTENT="$(${readVar(variable)})"`,
      'case "$RELEASE_DB_ENV_CONTENT" in',
      "  *[![:space:]]*) ;;",
      `  *) echo "Missing or empty ${variable}: stopped before replacing any credential files. Run \\\`${provisionCommand(plan)}\\\` again to restore it, then deploy again." >&2; exit 1 ;;`,
      "esac",
      "unset RELEASE_DB_ENV_CONTENT",
    ].join("\n"),
  ];
}

function originTlsWriteLines(plan: DeployPlan, on: (cmd: string) => string): string[] {
  const originVar = deploySecretName(plan, DEPLOY_SECRETS.originTls);
  const tlsDir = `${EDGE_DIR}/tls/${plan.app.name}`;
  return [
    [
      `ORIGIN_TLS_CONTENT="$(${readVar(originVar)})"`,
      'case "$ORIGIN_TLS_CONTENT" in',
      '  *"-----BEGIN CERTIFICATE-----"*"PRIVATE KEY-----"*) ;;',
      `  *) echo "Missing or invalid ${originVar} (expected origin certificate and private key PEM)" >&2; exit 1 ;;`,
      "esac",
      `printf '%s\\n' "$ORIGIN_TLS_CONTENT" | sed '/-BEGIN [A-Z ]*PRIVATE KEY-/,$d' | ${on(`umask 077 && mkdir -p ${tlsDir} && chmod 700 ${tlsDir} && cat > ${tlsDir}/origin.pem.new`)}`,
      `printf '%s\\n' "$ORIGIN_TLS_CONTENT" | sed -n '/-BEGIN [A-Z ]*PRIVATE KEY-/,$p' | ${on(`umask 077 && cat > ${tlsDir}/origin.key.new`)}`,
    ].join("\n"),
  ];
}

/**
 * Renders `plan.cicd.workflowPath` for a GitLab CI VPS deployment plan
 * (`plan.cicd.provider === "gitlab-ci"`). GitLab runs one pipeline file per project, so the first
 * app's prod has `.gitlab-ci.yml`, which declares the pipeline's inputs ({@link PIPELINE_INPUTS}),
 * the stages, and includes every other app's and environment's file (`.gitlab/opscrew-deploy-*.yml`,
 * whose jobs carry its key and environment's name) and the dashboard's `.gitlab/opscrew-cloud.yml`
 * when they exist. Every job skips in a dashboard pipeline (`$OPSCREW_CLOUD_JOB`). Each file:
 * - uses digest-pinned images from `pins.ts` (zero floating tags);
 * - on a push (or a pipeline started by hand or by the API) to the environment's branch, unless its
 *   `target` names another GitLab environment ({@link gitlabEnvironmentName}): builds from
 *   `plan.app.dockerfile` and `plan.app.buildContext` with `OPSCREW_BUILD_ENV` build arguments and
 *   `OPSCREW_BUILD_SECRETS` BuildKit secret mounts, pushing the commit's tag (`<commit>`, or
 *   `<commit>-<env>`: `environmentTag`) to GitLab Container Registry (or `plan.cicd.registryHost`)
 *   via `$CI_JOB_TOKEN`; then deploys: uploads runtime files, `app.env`, service `.env` files,
 *   `release.db.env` / `worker.db.env`, `offsite.env`, and `OPSCREW_ORIGIN_TLS` (when configured),
 *   logs into the registry on the target server inside the app's `DOCKER_CONFIG`, runs OpsCrew's
 *   server-side switch script, and logs out on exit; then checks the site;
 * - in a rollback pipeline (`mode` `rollback`, `target` its GitLab environment, on its branch):
 *   deploys the app's image `rollback_to` names again, without its release command, failing
 *   before anything changes when the digest is no image digest, the server already runs it, or the
 *   registry no longer keeps it;
 * - after a deploy or a rollback, tags the image the server now runs `opscrew-<env>` and the one
 *   that ran before it `opscrew-<env>-previous`, keeping their digests, as the GitHub workflow does
 *   on GitHub Container Registry;
 * - when `plan.environment?.previews` is set, adds the preview up and down (`on_stop`) jobs gated
 *   to non-fork merge requests (`$CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID`) and
 *   invoking the server's recipe-bound `opscrew-preview` standing approval (ADR 0026).
 */
export function renderGitLabPipeline(plan: DeployPlan, ctx: RuntimeContext): RenderedFile {
  if (!isCloudTarget(plan.target) && plan.target.provider !== "own") {
    throw new OpsCrewError(
      "INVALID_INPUT",
      `GitLab CI pipelines currently support only cloud server and own-server targets (got "${plan.target.provider}").`,
    );
  }
  const app = plan.app.name;
  const branch = plan.cicd.branch;
  const envName = gitlabEnvironmentName(plan);
  const parts = nameParts(plan);
  const root = parts.length === 0;
  /** The job `id` of this app's environment: `id` in `.gitlab-ci.yml`, `id-<key>-<env>` else. */
  const jobId = (id: string) => [id, ...parts].join("-");
  const label = `opscrew-${environmentName(plan)}`;
  const sshPort = ctx.sshPort ?? 22;
  const selfHosted = plan.environment?.runner === "server" || plan.environment?.runner === "host";
  const onServer = plan.environment?.runner === "server";
  const tag = runnerLabel(plan);
  const hosts = certbotHosts(plan, ctx);
  const edgeFiles: EdgeFiles = {
    originTls: ctx.originTls !== undefined && !tunnelMode(plan),
    additions: ctx.additions === true,
    certbot: hosts.length > 0 ? { hosts, email: ctx.acmeEmail } : undefined,
    localhost: ctx.localhost,
  };
  const initSteps = initStepsFor(plan);
  const startScript = switchCommands(plan, initSteps, edgeFiles).join("\n");
  const previews = plan.environment?.previews;
  const targetDir = appDir(plan);
  const targetDockerConfig = dockerConfig(plan);
  const uploadPaths = runtimeUploadPaths(plan, edgeFiles.additions);
  const envFiles = gitlabEnvFiles(plan);

  /** A push, or a pipeline started by hand or by the API, on the branch, for this environment. */
  const deployRules = [
    CLOUD_JOB_SKIP,
    { if: '$OPSCREW_MODE == "rollback"', when: "never" },
    { if: `$OPSCREW_TARGET && $OPSCREW_TARGET != "${envName}"`, when: "never" },
    { if: `$CI_COMMIT_BRANCH == "${branch}"` },
  ];
  const rollbackIf = `$OPSCREW_MODE == "rollback" && $OPSCREW_TARGET == "${envName}" && $CI_COMMIT_BRANCH == "${branch}"`;
  /** A job's machine: the environment's runner, or Docker in Docker on GitLab's. */
  const dockerMachine = selfHosted
    ? { tags: [tag] }
    : {
        image: IMAGES.dockerCli.ref,
        services: [IMAGES.dockerDind.ref],
        variables: { DOCKER_TLS_CERTDIR: "/certs" },
      };
  const sshMachine = selfHosted ? { tags: [tag] } : { image: IMAGES.alpine.ref };
  const registryLogin =
    'printf "%s\\n" "$CI_JOB_TOKEN" | docker login "$REGISTRY_HOST" -u "$CI_REGISTRY_USER" --password-stdin';
  const commitTag = `\${APP_IMAGE_BASE}:${environmentTag("$CI_COMMIT_SHA", environmentName(plan))}`;

  const buildJob: Record<string, unknown> = {
    stage: "build",
    ...dockerMachine,
    rules: deployRules,
    script: [
      "set -eu",
      ...registrySetup(plan),
      registryLogin,
      ...dockerBuildLines(plan, commitTag),
      `docker push "${commitTag}"`,
      `DIGEST="$(docker inspect --format='{{index .RepoDigests 0}}' "${commitTag}")"`,
      'echo "APP_IMAGE=$DIGEST" > build.env',
    ],
    artifacts: {
      reports: { dotenv: "build.env" },
    },
  };

  // Spaced: `$((` would start an arithmetic expansion where a command substitution holds it.
  const onLocal = (cmd: string) => `( ${cmd} )`;
  const onSsh = (cmd: string) => `ssh $SSH_OPTS "deploy@$DEPLOY_HOST" '${cmd}'`;
  const onTarget = onServer ? onLocal : onSsh;

  const envWriteLines = envFiles.map(
    ({ file, variable }) =>
      `(${readVar(variable)}) | ${onTarget(`umask 077 && cat > ${targetDir}/${file}`)}`,
  );
  const originTlsLines = edgeFiles.originTls ? originTlsWriteLines(plan, onTarget) : [];
  const savePreviousLine = onTarget(
    `cd ${targetDir} && rm -f .env.previous && if [ -f .env ]; then cp .env .env.previous; fi`,
  );
  /** `$RUNNING_IMAGE`: the image the server runs now (empty before the first deploy). */
  const runningImageLine = `RUNNING_IMAGE="$( ${onTarget(`cat ${targetDir}/.env 2> /dev/null || true`)} | sed -n 's/^APP_IMAGE=//p')"`;
  const serverLoginLine = onServer
    ? `umask 077 && mkdir -p ${targetDockerConfig} && chmod 700 ${targetDockerConfig} && printf '%s\\n' "$CI_JOB_TOKEN" | DOCKER_CONFIG=${targetDockerConfig} docker login "$REGISTRY_HOST" -u "$CI_REGISTRY_USER" --password-stdin`
    : `printf '%s\\n' "$CI_JOB_TOKEN" | ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "umask 077 && mkdir -p ${targetDockerConfig} && chmod 700 ${targetDockerConfig} && DOCKER_CONFIG=${targetDockerConfig} docker login '$REGISTRY_HOST' -u '$CI_REGISTRY_USER' --password-stdin"`;
  const serverLogoutFunc = onServer
    ? `cleanup_logout() { DOCKER_CONFIG=${targetDockerConfig} docker logout "$REGISTRY_HOST" > /dev/null 2>&1 || true; }`
    : `cleanup_logout() { ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "DOCKER_CONFIG=${targetDockerConfig} docker logout '$REGISTRY_HOST' > /dev/null 2>&1 || true" || true; }`;
  const switchLine = (args: string) =>
    onServer
      ? `cat <<'OPSCREW_SWITCH_EOF' | sh -s -- ${args}\n${startScript}\nOPSCREW_SWITCH_EOF`
      : `cat <<'OPSCREW_SWITCH_EOF' | ssh $SSH_OPTS "deploy@$DEPLOY_HOST" sh -s -- ${args}\n${startScript}\nOPSCREW_SWITCH_EOF`;
  const upload = onServer
    ? [
        `mkdir -p ${shellQuote(targetDir)}`,
        `cp -r ${uploadPaths.map(shellQuote).join(" ")} ${shellQuote(`${targetDir}/`)}`,
      ]
    : [
        onSsh(`mkdir -p ${targetDir}`),
        `scp -P ${sshPort} -i ~/.ssh/id_deploy -o BatchMode=yes -o StrictHostKeyChecking=yes -o UserKnownHostsFile=~/.ssh/known_hosts -r ${uploadPaths.map(shellQuote).join(" ")} "deploy@$DEPLOY_HOST:${targetDir}/"`,
      ];

  /**
   * The deploy of an image to the server: the {@link guardLines}, `checks`, then the server's
   * registry login and `pulled` (a rollback's check that the registry keeps its image; a deploy's
   * image is pulled by the switch script), all before anything of the app changes; then the
   * upload, the env files and the switch with `args`, after which `SWITCHED=yes` goes into the job's dotenv
   * `report` when the switch finished there ({@link START_OUTCOME}), never when a move's marker
   * held the app.
   */
  const toServer = (checks: string[], pulled: string[], args: string, report: string) => [
    ...(onServer ? ["set -eu"] : sshPreamble(plan, sshPort)),
    ...releaseDbEnvCheckLines(plan),
    ...registrySetup(plan),
    ...guardLines(plan, !onServer),
    ...checks,
    serverLogoutFunc,
    serverLoginLine,
    "trap cleanup_logout EXIT",
    ...pulled,
    ...upload,
    ...envWriteLines,
    ...originTlsLines,
    savePreviousLine,
    switchLine(args),
    `OUTCOME="$( ${onTarget(`cat ${targetDir}/${START_OUTCOME} 2> /dev/null || true`)})"`,
    `if [ "$OUTCOME" = finished ]; then printf 'SWITCHED=yes\\n' >> ${report}; fi`,
  ];

  const deployJob: Record<string, unknown> = {
    stage: "deploy",
    ...sshMachine,
    needs: [{ job: jobId("build"), artifacts: true }],
    resource_group: `opscrew-${app}`,
    environment: {
      name: envName,
      ...(plan.dns.domain ? { url: `https://${plan.dns.domain}` } : {}),
    },
    rules: deployRules,
    ...(selfHosted ? {} : { before_script: ["apk add --no-cache openssh-client"] }),
    script: toServer(
      [
        'image_digest APP_IMAGE "${APP_IMAGE:-}" "$APP_IMAGE_BASE"',
        runningImageLine,
        `printf 'PREVIOUS_IMAGE=%s\\n' "$RUNNING_IMAGE" > deploy.env`,
      ],
      [],
      '"$APP_IMAGE"',
      "deploy.env",
    ),
    artifacts: { reports: { dotenv: "deploy.env" } },
  };

  const verifyJob: Record<string, unknown> = {
    stage: "verify",
    image: IMAGES.curl.ref,
    needs: [jobId("deploy")],
    rules: deployRules,
    script: [
      plan.dns.domain
        ? `curl -fsS --retry 5 --retry-delay 3 "https://${plan.dns.domain}${healthPath(plan)}" > /dev/null`
        : 'echo "No public domain configured; health check verified by kamal-proxy on the server."',
    ],
  };

  const pullTarget = onServer
    ? `DOCKER_CONFIG=${targetDockerConfig} docker pull -q "$TARGET_IMAGE" > /dev/null`
    : `ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "DOCKER_CONFIG=${targetDockerConfig} docker pull -q '$TARGET_IMAGE' > /dev/null"`;
  const rollbackJob: Record<string, unknown> = {
    stage: "deploy",
    ...sshMachine,
    resource_group: `opscrew-${app}`,
    environment: {
      name: envName,
      ...(plan.dns.domain ? { url: `https://${plan.dns.domain}` } : {}),
    },
    rules: [CLOUD_JOB_SKIP, { if: rollbackIf }],
    ...(selfHosted ? {} : { before_script: ["apk add --no-cache openssh-client"] }),
    script: toServer(
      [
        // The whole value, never line by line: a pipeline variable can replace the input, whose
        // regex GitLab checks, and the image reaches the server's shell.
        [
          `refuse_digest() { echo ${shellQuote("The rollback_to input is not an image digest (sha256: and 64 hexadecimal digits), so nothing changed. Run the pipeline again with the digest of the version to roll back to.")} >&2; exit 1; }`,
          'case "${OPSCREW_ROLLBACK_TO:-}" in sha256:*) ;; *) refuse_digest ;; esac',
          'ROLLBACK_HEX="${OPSCREW_ROLLBACK_TO#sha256:}"',
          'case "$ROLLBACK_HEX" in "" | *[!0123456789abcdef]*) refuse_digest ;; esac',
          'if [ "${#ROLLBACK_HEX}" -ne 64 ]; then refuse_digest; fi',
        ].join("\n"),
        'TARGET_IMAGE="${APP_IMAGE_BASE}@${OPSCREW_ROLLBACK_TO}"',
        [
          'case "$TARGET_IMAGE" in *[!A-Za-z0-9./:@_-]*)',
          '  echo "The image name $TARGET_IMAGE has characters no image name has, so nothing changed." >&2',
          "  exit 1 ;;",
          "esac",
        ].join("\n"),
        runningImageLine,
        [
          'if [ "${RUNNING_IMAGE##*@}" = "$OPSCREW_ROLLBACK_TO" ]; then',
          '  echo "The server already runs $OPSCREW_ROLLBACK_TO, so this rollback would change nothing. Choose an earlier version." >&2',
          "  exit 1",
          "fi",
        ].join("\n"),
      ],
      [
        [
          `if ! ${pullTarget}; then`,
          '  echo "The registry keeps no image $TARGET_IMAGE (image retention removed it, or this project never built it), so nothing changed. Choose a version the registry still keeps." >&2',
          "  exit 1",
          "fi",
        ].join("\n"),
        `printf 'APP_IMAGE=%s\\nPREVIOUS_IMAGE=%s\\n' "$TARGET_IMAGE" "$RUNNING_IMAGE" > rollback.env`,
      ],
      '"$TARGET_IMAGE" rollback',
      "rollback.env",
    ),
    artifacts: { reports: { dotenv: "rollback.env" } },
  };

  const labelJob: Record<string, unknown> = {
    stage: "verify",
    ...dockerMachine,
    needs: ["build", "deploy", "rollback"].map((id) => ({
      job: jobId(id),
      artifacts: true,
      optional: true,
    })),
    rules: [CLOUD_JOB_SKIP, { if: rollbackIf }, ...deployRules.slice(1)],
    script: [
      "set -eu",
      [
        'if [ "${SWITCHED:-}" != yes ]; then',
        `  echo ${shellQuote("The deploy did not switch the server to this image (a move to the server waits for the app's data), so OpsCrew tagged nothing.")}`,
        "  exit 0",
        "fi",
      ].join("\n"),
      ...registrySetup(plan),
      [
        'case "${APP_IMAGE:-}" in',
        '  "$APP_IMAGE_BASE"@sha256:*) ;;',
        `  *) echo "The deploy gave no image digest of $APP_IMAGE_BASE, so OpsCrew tagged nothing." >&2; exit 1 ;;`,
        "esac",
      ].join("\n"),
      registryLogin,
      "# Tag-only: the image keeps its digest. The running label first, so a failed previous label never leaves it stale.",
      `docker buildx imagetools create --tag "$APP_IMAGE_BASE:${label}" "$APP_IMAGE"`,
      [
        'case "${PREVIOUS_IMAGE:-}" in',
        `  "$APP_IMAGE_BASE"@sha256:*) if [ "$PREVIOUS_IMAGE" != "$APP_IMAGE" ]; then docker buildx imagetools create --tag "$APP_IMAGE_BASE:${label}-previous" "$PREVIOUS_IMAGE"; fi ;;`,
        "esac",
      ].join("\n"),
    ],
  };

  const pipeline: Record<string, unknown> = {
    ...(root
      ? {
          include: [DEPLOY_FILES, CLOUD_FILE].map((local) => ({
            local,
            rules: [{ exists: [local] }],
          })),
          variables: Object.fromEntries(
            // expand: false, so a `$NAME` in an input never pulls another CI/CD variable in.
            Object.entries(PIPELINE_INPUTS).map(([id, input]) => [
              input.variable,
              { value: `$[[ inputs.${id} ]]`, expand: false },
            ]),
          ),
          workflow: {
            rules: [
              { if: "$CI_COMMIT_BRANCH" },
              {
                if: "$CI_MERGE_REQUEST_IID && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID",
              },
            ],
          },
          stages: ["build", "deploy", "verify", "cleanup"],
        }
      : {}),
    [jobId("build")]: buildJob,
    [jobId("deploy")]: deployJob,
    [jobId("verify")]: verifyJob,
    [jobId("rollback")]: rollbackJob,
    [jobId("label")]: labelJob,
  };

  if (previews) {
    const mrGuard =
      "$CI_MERGE_REQUEST_IID && $CI_MERGE_REQUEST_SOURCE_PROJECT_ID == $CI_PROJECT_ID";
    const previewSsh = sshPreamble(plan, sshPort);
    const reviewEnvironment = ["review", ...parts, "mr-$CI_MERGE_REQUEST_IID"].join("/");

    pipeline[jobId("preview_up")] = {
      stage: "deploy",
      image: IMAGES.dockerCli.ref,
      services: [IMAGES.dockerDind.ref],
      variables: { DOCKER_TLS_CERTDIR: "/certs" },
      rules: [CLOUD_JOB_SKIP, { if: mrGuard }],
      environment: {
        name: reviewEnvironment,
        on_stop: jobId("preview_down"),
        auto_stop_in: `${previews.lifetimeDays} days`,
      },
      before_script: ["apk add --no-cache openssh-client"],
      script: [
        ...previewSsh,
        ...registrySetup(plan),
        ...guardLines(plan, true),
        'safe_word CI_MERGE_REQUEST_IID "$CI_MERGE_REQUEST_IID"',
        'safe_word CI_COMMIT_SHA "$CI_COMMIT_SHA"',
        registryLogin,
        ...dockerBuildLines(plan, "${APP_IMAGE_BASE}:mr-$CI_MERGE_REQUEST_IID"),
        'docker push "${APP_IMAGE_BASE}:mr-$CI_MERGE_REQUEST_IID"',
        'PREVIEW_IMAGE="$(docker inspect --format=\'{{index .RepoDigests 0}}\' "${APP_IMAGE_BASE}:mr-$CI_MERGE_REQUEST_IID")"',
        'image_digest PREVIEW_IMAGE "$PREVIEW_IMAGE" "$APP_IMAGE_BASE"',
        'printf \'%s\\n\' "$CI_JOB_TOKEN" | ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "up $CI_MERGE_REQUEST_IID $PREVIEW_IMAGE $CI_COMMIT_SHA"',
      ],
    };

    pipeline[jobId("preview_down")] = {
      stage: "cleanup",
      image: IMAGES.alpine.ref,
      variables: { GIT_STRATEGY: "none" },
      rules: [CLOUD_JOB_SKIP, { if: mrGuard, when: "manual" }],
      environment: {
        name: reviewEnvironment,
        action: "stop",
      },
      before_script: ["apk add --no-cache openssh-client"],
      script: [
        ...previewSsh,
        GUARD_FUNCTIONS,
        `safe_word ${deploySecretName(plan, DEPLOY_SECRETS.host)} "$DEPLOY_HOST"`,
        'safe_word CI_MERGE_REQUEST_IID "$CI_MERGE_REQUEST_IID"',
        'ssh $SSH_OPTS "deploy@$DEPLOY_HOST" "down $CI_MERGE_REQUEST_IID"',
      ],
    };
  }

  const header = root
    ? `${stringify(
        {
          spec: {
            inputs: Object.fromEntries(
              Object.entries(PIPELINE_INPUTS).map(([id, input]) => [id, input.spec]),
            ),
          },
        },
        { lineWidth: 0 },
      )}---\n`
    : "";
  return {
    path: plan.cicd.workflowPath,
    kind: "workflow",
    content: `# Generated by OpsCrew — do not put secrets in this file.\n${header}${stringify(pipeline, { lineWidth: 0, aliasDuplicateObjects: false })}`,
  };
}
