/**
 * The ECS task an app runs (#87): one source for the HCL's `aws_ecs_task_definition` and the
 * revision the deploy workflow registers, which can't read the HCL's back
 * (`ecs:DescribeTaskDefinition` has no resource type, so it can't be scoped to one app).
 */
import type { AwsTarget } from "@opscrew/plan-schema";
import { awsComputeArchitecture } from "./architecture";
import { AwsProviderError } from "./connector";

/** The settings the ECS task definition is made of. */
export interface AwsEcsTaskSettings {
  readonly launchType: "EC2" | "FARGATE";
  /** CPU units (1024 = 1 vCPU). */
  readonly cpu: number;
  readonly memoryMb: number;
  readonly cpuArchitecture: "ARM64" | "X86_64";
  /** The app's container port; `undefined` for a worker app, which serves none. */
  readonly port: number | undefined;
}

/**
 * Whether the target's ECS compute serves web traffic behind an Application Load Balancer
 * (ADR 0040 D7): every ECS web app does; a worker app (`compute.alb = false`) serves no port.
 */
export function ecsWeb(target: AwsTarget): boolean {
  const { compute } = target;
  return (
    (compute === "ecs-fargate" || compute === "ecs-ec2") &&
    target.components.compute?.config.alb !== false
  );
}

/** The app's container port, checked (default 8080). */
export function checkedContainerPort(containerPort: number | undefined): number {
  const port = containerPort ?? 8080;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new AwsProviderError(
      "INVALID_INPUT",
      `The app's container port ${port} is not a port number (1-65535). Fix app.port in opscrew/plan.yaml and try again.`,
    );
  }
  return port;
}

/** The ECS task settings of an `ecs-fargate` or `ecs-ec2` target. */
export function ecsTaskSettings(
  target: AwsTarget,
  containerPort: number | undefined,
): AwsEcsTaskSettings {
  const cfg = target.components.compute?.config ?? {};
  return {
    launchType: target.compute === "ecs-ec2" ? "EC2" : "FARGATE",
    cpu: typeof cfg.cpu === "number" ? cfg.cpu : 256,
    memoryMb: typeof cfg.memoryMb === "number" ? cfg.memoryMb : 512,
    cpuArchitecture: awsComputeArchitecture(target) === "arm64" ? "ARM64" : "X86_64",
    port: ecsWeb(target) ? checkedContainerPort(containerPort) : undefined,
  };
}

/** How a rendering names the values the container takes from elsewhere. */
export interface EcsContainerRefs<T> {
  readonly image: T;
  readonly logGroup: T;
  readonly region: T;
  /** The `valueFrom` of the secret `name` (an SSM parameter or a Secrets Manager JSON key). */
  readonly secretValueFrom: (name: string) => T;
}

/** A container definition value: a literal, or a reference `T` the rendering fills in. */
export type EcsContainerValue<T> =
  | string
  | number
  | boolean
  | T
  | readonly EcsContainerValue<T>[]
  | { readonly [key: string]: EcsContainerValue<T> };

/**
 * The app's container, in ECS's container definition shape: the one source of the HCL's
 * `container_definitions` and of the task definition the deploy workflow registers, so the two
 * never differ (#87). Each secret becomes an environment variable ECS reads at task start with the
 * execution role, by reference only: no value is ever in the task definition. `command` is the
 * HCL placeholder's only (#87): the deploy registers the app's image with its own command.
 */
export function ecsAppContainer<T>(
  task: AwsEcsTaskSettings,
  refs: EcsContainerRefs<T>,
  secretNames: readonly string[],
  command?: readonly string[],
): { readonly [key: string]: EcsContainerValue<T> } {
  return {
    name: "app",
    image: refs.image,
    essential: true,
    ...(command === undefined ? {} : { command }),
    ...(task.port === undefined
      ? {}
      : { portMappings: [{ containerPort: task.port, protocol: "tcp" }] }),
    ...(secretNames.length === 0
      ? {}
      : {
          secrets: secretNames.map((name) => ({ name, valueFrom: refs.secretValueFrom(name) })),
        }),
    logConfiguration: {
      logDriver: "awslogs",
      options: {
        "awslogs-group": refs.logGroup,
        "awslogs-region": refs.region,
        "awslogs-stream-prefix": "app",
      },
    },
  };
}
