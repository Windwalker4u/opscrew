/**
 * Keyless GitHub Actions OIDC deploy workflow for AWS targets (Feature 034, T3405, ADR 0040 D10).
 *
 * Uses `permissions: { id-token: write, contents: read }` and commit-pinned
 * `aws-actions/configure-aws-credentials` assuming the environment's least-privilege OIDC role
 * (`vars.OPSCREW_AWS_DEPLOY_ROLE_ARN`) — zero long-lived `AWS_ACCESS_KEY_ID` or
 * `AWS_SECRET_ACCESS_KEY` stored in GitHub Secrets.
 *
 * All interpolated identifiers are YAML-escaped; ECS registers a new task-definition revision
 * pinned to the newly pushed `$IMAGE_URI` before updating the service.
 */
import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import type { AwsTarget } from "@opscrew/plan-schema";
import { awsComputeArchitecture } from "./architecture";

/** Commit-pinned official GitHub Actions (avoiding mutable tags). */
const ACTIONS_CHECKOUT = "actions/checkout@de0fac2e4500dabe0009e67214ff5f5447ce83dd"; // v6.0.2
const CONFIGURE_AWS_CREDENTIALS =
  "aws-actions/configure-aws-credentials@e3dd6a429d7300a6a4c196c26e071d42e0343502"; // v4.0.2
const AMAZON_ECR_LOGIN = "aws-actions/amazon-ecr-login@062b18b96a7aff071d4dc91bc00c4c1a7945b076"; // v2.0.1
const SETUP_QEMU = "docker/setup-qemu-action@99012661954931238ded8c8b007157a8430204e1"; // v4.4.0
const SETUP_BUILDX = "docker/setup-buildx-action@f87e5991a6d7451dcb8d9637bfbc97413f497069"; // v4.4.1

/** Escapes a scalar for safe inclusion inside a double-quoted YAML string. */
function yamlString(value: string): string {
  return JSON.stringify(value);
}

export interface RenderAwsWorkflowInput {
  readonly appName: string;
  readonly environment: string;
  readonly workflowPath: string;
  readonly branch: string;
  readonly target: AwsTarget;
  readonly healthUrl?: string;
}

/**
 * The ec2-compose rollout: a Systems Manager Run Command on the host tagged `serviceName` (no SSH
 * from the internet), which pulls the pushed image from ECR with the host's own role (the ECR
 * credential helper) and starts it in the app's folder as `deploy`, the layout OpsCrew's first-boot
 * file creates. The job only sends the command: reading its result needs
 * `ssm:ListCommandInvocations`, which can't be scoped to one app, so the role doesn't get it (#87).
 */
function ec2ComposeDeployStep(serviceName: string, appName: string): string {
  return `      - name: Roll out the image on the EC2 host through Run Command
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
          ECR_REGISTRY: \${{ steps.ecr.outputs.registry }}
        run: |
          set -euo pipefail
          SCRIPT=$(cat <<EOF
          set -eu
          APP_DIR=/srv/apps/${appName}
          if ! test -f /var/lib/opscrew-ready; then
            echo "The host is not ready, so nothing changed: its first boot is still running or failed (see /var/log/cloud-init-output.log). Wait a few minutes and run the deploy again." >&2
            exit 1
          fi
          if ! test -f "\\$APP_DIR/compose.yaml"; then
            echo "The app's Compose file is not in \\$APP_DIR on the host, so nothing changed. Put its compose.yaml and app.env there, then run the deploy again." >&2
            exit 1
          fi
          if ! command -v docker-credential-ecr-login > /dev/null; then
            export DEBIAN_FRONTEND=noninteractive
            apt-get -o DPkg::Lock::Timeout=600 update
            apt-get -o DPkg::Lock::Timeout=600 install -y amazon-ecr-credential-helper
          fi
          install -d -m 0700 -o deploy -g deploy /home/deploy/.docker
          printf '{"credHelpers":{"%s":"ecr-login"}}\\n' "$ECR_REGISTRY" > /home/deploy/.docker/config.json
          chown deploy:deploy /home/deploy/.docker/config.json
          cd "\\$APP_DIR"
          runuser -u deploy -- env HOME=/home/deploy APP_IMAGE="$IMAGE_URI" docker compose pull app
          runuser -u deploy -- env HOME=/home/deploy APP_IMAGE="$IMAGE_URI" docker compose up -d --wait
          EOF
          )
          jq -n --arg script "$SCRIPT" '{commands: [$script]}' > ssm-params.json
          COMMAND_ID=$(aws ssm send-command \\
            --targets "Key=tag:Name,Values=$SERVICE_NAME" \\
            --document-name "AWS-RunShellScript" \\
            --comment "OpsCrew deploy \${GITHUB_SHA::12}" \\
            --parameters file://ssm-params.json \\
            --query 'Command.CommandId' --output text)
          echo "::notice::Sent the rollout to the EC2 host as Run Command $COMMAND_ID. This job does not wait for it: see its result in AWS Systems Manager, Run Command history."`;
}

/** Renders the keyless OIDC GitHub Actions deploy workflow for an AWS managed target. */
export function renderAwsDeployWorkflow(input: RenderAwsWorkflowInput): ManagedCloudRenderedFile {
  const { appName, environment, branch, target } = input;
  const serviceName = `opscrew-${appName}-${environment}`;
  // The image is built for the CPU the compute runs, on GitHub's standard (amd64) runner: an arm64
  // image through QEMU, since GitHub bills its arm64 runners for private repositories.
  const arm64 = awsComputeArchitecture(target) === "arm64";
  const platform = arm64 ? "linux/arm64" : "linux/amd64";
  const qemuStep = arm64
    ? `      - name: Set up QEMU to build the arm64 image
        uses: ${SETUP_QEMU}
        with:
          platforms: arm64

`
    : "";
  const deployStep =
    target.compute === "lightsail-containers"
      ? `      - name: Push image to Lightsail and deploy new version
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
        run: |
          set -euo pipefail
          aws lightsail push-container-image \\
            --service-name "$SERVICE_NAME" \\
            --label app \\
            --image "$IMAGE_URI"
          LIGHTSAIL_IMG=$(aws lightsail get-container-images --service-name "$SERVICE_NAME" --query 'containerImages[0].image' --output text)
          # The app's port and health route, which OpsCrew's infrastructure records on the service.
          aws lightsail get-container-services --service-name "$SERVICE_NAME" --query 'containerServices[0].tags' --output json > tags.json
          APP_PORT=$(jq -r '.[] | select(.key == "opscrew-app-port") | .value' tags.json)
          HEALTH_PATH=$(jq -r '.[] | select(.key == "opscrew-health-path") | .value' tags.json)
          if [ -z "$APP_PORT" ] || [ -z "$HEALTH_PATH" ]; then
            echo "::error::The Lightsail service $SERVICE_NAME doesn't record the app's port and health route, so nothing was deployed. Run OpsCrew's provision (apply) again, then rerun this deploy."
            exit 1
          fi
          jq -n --arg img "$LIGHTSAIL_IMG" --arg port "$APP_PORT" '{app: {image: $img, ports: {($port): "HTTP"}}}' > containers.json
          jq -n --arg port "$APP_PORT" --arg path "$HEALTH_PATH" '{containerName: "app", containerPort: ($port | tonumber), healthCheck: {path: $path, successCodes: "200-399"}}' > public-endpoint.json
          VERSION=$(aws lightsail create-container-service-deployment \\
            --service-name "$SERVICE_NAME" \\
            --containers file://containers.json \\
            --public-endpoint file://public-endpoint.json \\
            --query 'containerService.nextDeployment.version' --output text)
          # Waits up to 15 minutes for the new version to pass its health check.
          for _ in $(seq 1 90); do
            STATE=$(aws lightsail get-container-service-deployments --service-name "$SERVICE_NAME" --output json \\
              | jq -r --argjson v "$VERSION" '.deployments[] | select(.version == $v) | .state')
            case "$STATE" in
              ACTIVE)
                echo "Deployment $VERSION is live."
                exit 0
                ;;
              FAILED)
                echo "::error::Deployment $VERSION failed its health check on $HEALTH_PATH (port $APP_PORT), so it takes no traffic. See the container logs in the Lightsail console."
                exit 1
                ;;
            esac
            sleep 10
          done
          echo "::error::Deployment $VERSION is not live after 15 minutes. Check its state in the Lightsail console."
          exit 1`
      : target.compute === "lambda-web"
        ? `      - name: Update Lambda Web Function revision with built image
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
        run: |
          set -euo pipefail
          aws lambda update-function-code \\
            --function-name "$SERVICE_NAME" \\
            --image-uri "$IMAGE_URI"
          aws lambda wait function-updated \\
            --function-name "$SERVICE_NAME"`
        : target.compute === "ec2-compose"
          ? ec2ComposeDeployStep(serviceName, appName)
          : `      - name: Register new ECS task definition with built image and roll out
        env:
          SERVICE_NAME: ${yamlString(serviceName)}
        run: |
          set -euo pipefail
          aws ecs describe-task-definition \\
            --task-definition "$SERVICE_NAME" \\
            --query 'taskDefinition' > td.json
          jq --arg img "$IMAGE_URI" '
            del(.taskDefinitionArn, .revision, .status, .requiresAttributes, .compatibilities, .registeredAt, .registeredBy)
            | .containerDefinitions[0].image = $img
          ' td.json > new-td.json
          NEW_TD_ARN=$(aws ecs register-task-definition --cli-input-json file://new-td.json --query 'taskDefinition.taskDefinitionArn' --output text)
          aws ecs update-service \\
            --cluster "$SERVICE_NAME" \\
            --service "$SERVICE_NAME" \\
            --task-definition "$NEW_TD_ARN"
          aws ecs wait services-stable \\
            --cluster "$SERVICE_NAME" \\
            --services "$SERVICE_NAME"`;

  const content = `# Generated by OpsCrew (feature 034): keyless GitHub Actions OIDC deploy to AWS (${target.compute}).
# Uses short-lived OIDC tokens (id-token: write) — zero long-lived AWS keys stored in GitHub Secrets.
name: ${yamlString(`OpsCrew Deploy AWS (${appName} / ${environment})`)}

on:
  push:
    branches: [${yamlString(branch)}]
  workflow_dispatch:

concurrency:
  group: ${yamlString(`opscrew-aws-${appName}-${environment}`)}
  cancel-in-progress: false

permissions:
  id-token: write
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: ${yamlString(environment)}
    steps:
      - name: Checkout repository
        uses: ${ACTIONS_CHECKOUT}

      - name: Configure short-lived AWS credentials via GitHub OIDC
        uses: ${CONFIGURE_AWS_CREDENTIALS}
        with:
          role-to-assume: \${{ vars.OPSCREW_AWS_DEPLOY_ROLE_ARN }}
          aws-region: ${yamlString(target.region)}

      - name: Log in to Amazon ECR
        id: ecr
        uses: ${AMAZON_ECR_LOGIN}

${qemuStep}      - name: Set up Docker Buildx
        uses: ${SETUP_BUILDX}

      - name: Build and push immutable container image (${platform})
        env:
          ECR_REGISTRY: \${{ steps.ecr.outputs.registry }}
          ECR_REPOSITORY: ${yamlString(serviceName)}
          IMAGE_TAG: \${{ github.sha }}
        run: |
          set -euo pipefail
          IMAGE_URI="$ECR_REGISTRY/$ECR_REPOSITORY:$IMAGE_TAG"
          # One platform and no attestation manifest: Lambda accepts only a single image manifest.
          docker buildx build --platform ${platform} --provenance=false --load -t "$IMAGE_URI" .
          docker push "$IMAGE_URI"
          echo "IMAGE_URI=$IMAGE_URI" >> "$GITHUB_ENV"

${deployStep}
`;

  return {
    path: input.workflowPath,
    content,
    kind: "workflow",
  };
}
