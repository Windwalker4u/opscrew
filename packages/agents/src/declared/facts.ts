import { isSecretLikely } from "@opscrew/detect";
import type {
  DeclaredApp,
  ProjectFacts,
  SelfHostedServiceKind,
  ServiceKind,
} from "@opscrew/plan-schema";
import { workerName } from "../design/components";

/** The evidence a service or database detection did not find, but the fragment declares, gets. */
const DECLARED_EVIDENCE = "declared.yaml";

/**
 * The kind detection reports (`facts.services[].kind`) for each kind of service OpsCrew runs: Redis
 * for Valkey, Redis 8 and Dragonfly, AMQP for RabbitMQ, Kafka for Redpanda. Garage is object
 * storage, which detection reports from the app's S3 client instead.
 */
export const DETECTED_AS: Readonly<Record<SelfHostedServiceKind, ServiceKind | undefined>> = {
  postgres: "postgres",
  mysql: "mysql",
  mariadb: "mariadb",
  mongodb: "mongodb",
  valkey: "redis",
  redis: "redis",
  dragonfly: "redis",
  rabbitmq: "amqp",
  nats: "nats",
  kafka: "kafka",
  redpanda: "kafka",
  garage: undefined,
  opensearch: "opensearch",
  elasticsearch: "elasticsearch",
  meilisearch: "meilisearch",
  typesense: "typesense",
  clickhouse: "clickhouse",
  neo4j: "neo4j",
};

/** The detected kinds of the services the fragment declares turned on. */
export function declaredKinds(declared: DeclaredApp): ServiceKind[] {
  return (declared.services ?? []).flatMap((service) => {
    const kind = DETECTED_AS[service.kind];
    return kind === undefined || service.enabled === false ? [] : [kind];
  });
}

type EnvVar = ProjectFacts["envVars"][number];
type DeclaredVariable = NonNullable<NonNullable<DeclaredApp["app"]>["env"]>[number];

/**
 * The detected variables with the declared ones laid over them, by name, in name order: a
 * variable is secret when detection or the fragment says so (a declared one detection does not
 * find, also when its name looks secret), and `optional` gives it a default or takes it away.
 */
function envVarsWith(detected: readonly EnvVar[], declared: readonly DeclaredVariable[]): EnvVar[] {
  const vars = new Map(detected.map((variable) => [variable.name, variable]));
  for (const variable of declared) {
    const found: EnvVar = vars.get(variable.name) ?? {
      name: variable.name,
      files: [],
      clientExposed: false,
      secretLikely: isSecretLikely(variable.name),
    };
    const { hasDefault: _default, ...was } = found;
    const hasDefault = variable.optional ?? found.hasDefault;
    vars.set(variable.name, {
      ...was,
      secretLikely: was.secretLikely || variable.secret === true,
      ...(hasDefault === true ? { hasDefault } : {}),
    });
  }
  return [...vars.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/**
 * `facts` with what `declared` says about the app laid over them, for the interview and design to
 * read as detection's (research Q4): the port and health route; the variables by name, secret when
 * either says so ({@link envVarsWith}); each declared service's kind, without the hosted service of
 * that kind, so the interview does not ask to keep it and design runs it; a detected worker's
 * command and `single`, matched by its name in the plan (`workerName`); the folder the app keeps;
 * and a declared SQLite database as a database the app uses. What detection cannot hold is merged
 * into the plan instead (`applyDeclared`): workers and cron jobs detection does not find (its
 * jobs have no names), and SQLite's folder. Undefined `declared` returns `facts` itself.
 */
export function withDeclaredFacts(
  facts: ProjectFacts,
  declared: DeclaredApp | undefined,
): ProjectFacts {
  if (declared === undefined) return facts;
  const { app, processes, storage } = declared;
  const kinds = declaredKinds(declared);
  const used = [...kinds, ...(storage?.sqlite === undefined ? [] : ["sqlite" as const])];
  const services = [...facts.services];
  for (const kind of used) {
    if (!services.some((service) => service.kind === kind)) {
      services.push({ kind, evidence: [DECLARED_EVIDENCE] });
    }
  }
  const hosted = facts.hostedServices?.filter((service) => !kinds.includes(service.kind));
  const workers = facts.workers?.map((worker) => {
    const own = processes?.workers?.find((entry) => entry.name === workerName(worker.name));
    return own === undefined
      ? worker
      : { ...worker, command: own.command, single: own.single ?? worker.single };
  });
  // Without a hosted service left, the field goes, as detection leaves it out.
  const { hostedServices: _hosted, ...rest } = facts;
  return {
    ...rest,
    ...(app?.port === undefined ? {} : { port: app.port }),
    ...(app?.healthPath === undefined ? {} : { healthEndpoint: app.healthPath }),
    ...(app?.env === undefined ? {} : { envVars: envVarsWith(facts.envVars, app.env) }),
    services,
    ...(hosted !== undefined && hosted.length > 0 ? { hostedServices: hosted } : {}),
    ...(workers === undefined ? {} : { workers }),
    ...(storage?.files === undefined ? {} : { files: storage.files }),
  };
}
