/**
 * `opscrew/declared.yaml` (a further app: `opscrew/apps/<key>/declared.yaml`): what a user or a
 * tool declares about the app itself (its port, health route, variables, builder, workers, cron
 * jobs, services and storage) for analyse, the interview and design to use over what detection
 * finds. Every field but `schemaVersion` is optional, and each field's type is the plan's own, so
 * a value the fragment accepts is one the plan accepts. Fields only design sets are refused with
 * {@link DECLARED_BY_DESIGN}.
 */
import { z } from "zod";
import { PlanServiceSchema, ProcessesSchema, StorageSchema } from "./components";
import {
  CommandLineSchema,
  EnvVarNameSchema,
  ImageBuilderSchema,
  MemoryMbSchema,
  PortSchema,
  RepoPathSchema,
  UrlPathSchema,
} from "./enums";
import { AppBuildSchema, DeployPlanSchema } from "./plan";

/** The message for a field of the plan that only design sets. */
export const DECLARED_BY_DESIGN = "is set by design, not declared; remove it";

/** Fields of the plan that only design sets: each refused with {@link DECLARED_BY_DESIGN}. */
function byDesign<const K extends string>(...keys: K[]) {
  return Object.fromEntries(
    keys.map((key) => [
      key,
      z.never({ error: DECLARED_BY_DESIGN }).optional().describe("Set by design, not declared."),
    ]),
  ) as Record<K, z.ZodOptional<z.ZodNever>>;
}

/**
 * A refinement that checks a declared entry with the plan's own schema for it, once the fields
 * design sets are filled in: the plan's rules between fields (its `custom` issues) hold for the
 * fragment too. Each field's own type is the fragment's, which reports it already.
 */
function asInPlan(schema: z.ZodType, value: unknown, ctx: z.core.$RefinementCtx) {
  for (const issue of schema.safeParse(value).error?.issues ?? []) {
    if (issue.code === "custom")
      ctx.addIssue({ code: "custom", path: issue.path, message: issue.message });
  }
}

/** A field of the plan without its default: the field itself, optional when it had one. */
type Undefaulted<T> =
  T extends z.ZodDefault<infer I extends z.core.SomeType>
    ? z.ZodOptional<I>
    : T extends z.ZodPrefault<infer I extends z.core.SomeType>
      ? z.ZodOptional<I>
      : T;

/**
 * The plan's field without its default, so an absent field stays absent and detection, then the
 * default, fill it in later.
 */
function undefaulted<T extends z.ZodType>(field: T): Undefaulted<T> {
  const bare =
    field instanceof z.ZodDefault || field instanceof z.ZodPrefault
      ? z.optional(field.unwrap())
      : field;
  return bare as Undefaulted<T>;
}

/** The plan's fields of an entry, {@link undefaulted} and described for the JSON schema. */
function declaredFields<S extends Record<string, z.ZodType>>(
  shape: S,
  docs: { [K in keyof S]: string },
): { [K in keyof S]: Undefaulted<S[K]> } {
  return Object.fromEntries(
    Object.entries(shape).map(([key, field]) => [
      key,
      undefaulted(field).describe(docs[key] ?? ""),
    ]),
  ) as { [K in keyof S]: Undefaulted<S[K]> };
}

const planFields = DeployPlanSchema.in.shape;
const PlanVariableSchema = planFields.app.shape.env.element;
const WorkerSchema = ProcessesSchema.unwrap().shape.workers.unwrap().element;
const CronJobSchema = ProcessesSchema.unwrap().shape.cron.unwrap().element;
const { source: _source, ...workerFields } = WorkerSchema.shape;

/** One of the app's variables: its name and how to treat it, never its value. */
const DeclaredVariableSchema = z
  .strictObject({
    name: EnvVarNameSchema.describe("The variable's name, never its value."),
    secret: z
      .boolean()
      .optional()
      .describe(
        "True keeps it secret. A variable detection finds secret stays secret: false cannot unmark it.",
      ),
    optional: z
      .boolean()
      .optional()
      .describe("True when the code has a default for it, so it may be left unset."),
    buildArg: z
      .boolean()
      .optional()
      .describe("True when the image's build reads it; never with secret: true."),
    ...byDesign("source"),
  })
  .superRefine((variable, ctx) =>
    asInPlan(
      PlanVariableSchema,
      { ...variable, secret: variable.secret ?? false, source: "user" },
      ctx,
    ),
  );

/** How the app's image is built: the builder and its runtime and health probe. */
const DeclaredBuildSchema = z.strictObject({
  builder: ImageBuilderSchema.optional().describe("The builder that builds the app's image."),
  runtime: AppBuildSchema.shape.runtime
    .optional()
    .describe("The language and its version the builder is given."),
  probe: AppBuildSchema.shape.probe
    .optional()
    .describe("The tool in the image the health check probes the health route with."),
  ...byDesign(
    "chosen",
    "reason",
    "automatic",
    "workdir",
    "webRoot",
    "githubToken",
    "phpExtensions",
  ),
});

/** The web process. */
const DeclaredWebSchema = z.strictObject({
  port: PortSchema.optional().describe("The port the app listens on in its container."),
  healthPath: UrlPathSchema.optional().describe("The route that answers when the app is healthy."),
  buildContext: RepoPathSchema.optional().describe(
    "The folder the image is built from, relative to the repository.",
  ),
  dockerfile: RepoPathSchema.optional().describe(
    "The app's own Dockerfile, relative to the repository.",
  ),
  releaseCommand: CommandLineSchema.optional().describe(
    "Runs before each new version takes traffic, such as the database migrations.",
  ),
  memoryMb: MemoryMbSchema.optional().describe("The web process's memory limit, in MB."),
  env: z
    .array(DeclaredVariableSchema)
    .optional()
    .describe("The app's variables, merged by name with the ones detection finds."),
  build: DeclaredBuildSchema.optional().describe("How the app's image is built."),
  ...byDesign("name", "key", "sharedPaths", "migrations", "maxBodyMb", "servers"),
});

/** A cron job: the plan's. */
const DeclaredCronJobSchema = z
  .strictObject(
    declaredFields(CronJobSchema.shape, {
      name: "The job's name; a detected job of the same name is replaced.",
      schedule: "A cron schedule in UTC, such as `*/15 * * * *` or `@daily`.",
      command: "The command it runs, from the app's image; or give route.",
      route: "The app's route it calls with a GET; or give command.",
      enabled: "false turns off a job detection finds, keeping its entry.",
    }),
  )
  .superRefine((job, ctx) => asInPlan(CronJobSchema, job, ctx));

/** A worker: the plan's, without `source` (a declared worker is the user's). */
const DeclaredWorkerSchema = z
  .strictObject({
    ...declaredFields(workerFields, {
      name: "Its Compose service name; a detected worker of the same name is replaced.",
      command: "The command it runs, from the app's image.",
      count: "Copies that run; 1 for a single worker.",
      single: "True for a scheduler that must run exactly once.",
      stopGraceSeconds: "Seconds a stopping copy gets to finish its job.",
      memoryMb: "Its memory limit, in MB.",
      enabled: "false turns off a worker detection finds, keeping its entry.",
      servers: "Extra servers that also run copies of it beside the app's server.",
    }),
    ...byDesign("source"),
  })
  .superRefine((worker, ctx) => asInPlan(WorkerSchema, { ...worker, source: "user" }, ctx));

/** A service entry of one of the plan's kinds: what the catalog does not fill in. */
function declaredService<E extends (typeof PlanServiceSchema.in.options)[number]>(entry: E) {
  const { name, kind, options, server } = entry.shape;
  return z.strictObject({
    kind: kind.describe("The service's kind in OpsCrew's catalog."),
    name: name.describe("Its Compose service and data folder name; absent: the kind's default."),
    options: z.optional(undefaulted(options)).describe("The kind's settings."),
    enabled: z
      .boolean()
      .optional()
      .describe("false turns off a service detection finds, keeping its entry."),
    memoryMb: MemoryMbSchema.optional().describe("Its memory limit, in MB; absent: the catalog's."),
    server: server.describe("The extra server it runs on; absent: the app's server."),
    ...byDesign("version", "replica", "variable", "reason", "licence"),
  });
}

const [valkey, dragonfly, postgres, mongodb, kafka, redpanda, others] =
  PlanServiceSchema.in.options;

/** A backing service OpsCrew runs next to the app. */
const DeclaredServiceSchema = z.discriminatedUnion("kind", [
  declaredService(valkey),
  declaredService(dragonfly),
  declaredService(postgres),
  declaredService(mongodb),
  declaredService(kafka),
  declaredService(redpanda),
  declaredService(others),
]);

/**
 * `opscrew/declared.yaml`: what is declared about the app, used over what analyse detects field
 * by field; lists merge by name.
 */
export const DeclaredAppSchema = z.strictObject({
  schemaVersion: z.literal(1).describe("The format's version: 1."),
  app: DeclaredWebSchema.optional().describe("The web process and its image."),
  processes: z
    .strictObject({
      workers: z
        .array(DeclaredWorkerSchema)
        .optional()
        .describe("Processes that run from the app's image beside the web process."),
      cron: z
        .array(DeclaredCronJobSchema)
        .optional()
        .describe("Scheduled jobs: a command in the app's image, or a GET on one of its routes."),
    })
    .optional()
    .describe("Workers and cron jobs, merged by name with the ones detection finds."),
  services: z
    .array(DeclaredServiceSchema)
    .optional()
    .describe("Backing services OpsCrew runs, merged by name with the ones detection finds."),
  storage: z
    .strictObject({
      sqlite: StorageSchema.shape.sqlite.describe("SQLite's database folder, relative to the app."),
      files: StorageSchema.shape.files.describe(
        "A folder of the app kept across deploys, relative to the app.",
      ),
      ...byDesign("objectStorage"),
    })
    .optional()
    .describe("Persistent folders."),
  ...byDesign(
    ...(Object.keys(planFields).filter(
      (key) => !["schemaVersion", "app", "processes", "services", "storage"].includes(key),
    ) as Exclude<
      keyof typeof planFields,
      "schemaVersion" | "app" | "processes" | "services" | "storage"
    >[]),
  ),
});
export type DeclaredApp = z.output<typeof DeclaredAppSchema>;
