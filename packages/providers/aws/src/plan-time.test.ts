import { describe, expect, it } from "vitest";
import { applyAwsOverrides, designAwsTarget, renderAwsHcl } from "./index";

/**
 * OpsCrew's policy gate reads every IAM document from the plan before the first apply and refuses
 * one OpenTofu only knows after it (`after_unknown`): `jsonencode` of anything that refers to a
 * resource's attribute (an ARN, an id) is unknown while that resource is still to be created. So
 * every IAM document may refer only to variables, data sources and locals built from them (#87).
 */

const requirements = {
  region: "us-east" as const,
  expectedMonthlyUsers: "1k-10k" as const,
  uptime: "standard" as const,
  dataCriticality: "important" as const,
  budgetMonthly: { amount: 200, currency: "USD" as const },
};

const VARIANTS: ReadonlyArray<{
  name: string;
  preset: "lean" | "balanced" | "production-ha";
  sets: string[];
  appKind?: "fullstack" | "worker";
}> = [
  { name: "lambda-web", preset: "lean", sets: ["compute.service=lambda-web"] },
  { name: "lightsail-containers", preset: "lean", sets: ["compute.service=lightsail-containers"] },
  {
    name: "ecs-fargate lean, no NAT",
    preset: "lean",
    sets: ["compute.service=ecs-fargate", "pins.noNat=true"],
  },
  { name: "ecs-fargate production-ha", preset: "production-ha", sets: [] },
  { name: "ecs-fargate worker", preset: "balanced", sets: [], appKind: "worker" },
  { name: "ecs-ec2", preset: "balanced", sets: ["compute.service=ecs-ec2"] },
  { name: "ec2-compose", preset: "lean", sets: ["compute.service=ec2-compose"] },
];

function renderVariant(variant: (typeof VARIANTS)[number], createOidcProvider: boolean): string {
  const { target } = designAwsTarget({
    facts: {
      appKind: variant.appKind ?? "fullstack",
      languages: ["typescript"],
      services: [
        { kind: "postgres", evidence: ["pg"] },
        { kind: "s3", evidence: ["S3_BUCKET"] },
      ],
      cronJobs: [],
    },
    requirements,
    preset: variant.preset,
  });
  const files = renderAwsHcl({
    appName: "shop",
    environment: "prod",
    infraDir: ".",
    target: applyAwsOverrides(target, variant.sets).target,
    domain: "shop.example.com",
    github: { owner: "acme", repo: "shop", environmentName: "prod" },
    containerPort: 3000,
    createOidcProvider,
  });
  return files.map((f) => f.content).join("\n");
}

/** The `jsonencode(...)` argument of each IAM document attribute, by its owner's header. */
function iamDocuments(hcl: string): Array<{ where: string; body: string }> {
  const out: Array<{ where: string; body: string }> = [];
  const pattern = /^\s*(policy|assume_role_policy)\s*=\s*jsonencode\(/gm;
  for (let m = pattern.exec(hcl); m !== null; m = pattern.exec(hcl)) {
    let depth = 1;
    let i = pattern.lastIndex;
    while (depth > 0 && i < hcl.length) {
      if (hcl[i] === "(") depth += 1;
      if (hcl[i] === ")") depth -= 1;
      i += 1;
    }
    const header =
      hcl
        .slice(0, m.index)
        .match(/(resource|data) "[^"]+" "[^"]+"/g)
        ?.pop() ?? "?";
    out.push({ where: `${header} ${m[1]}`, body: hcl.slice(pattern.lastIndex, i - 1) });
  }
  return out;
}

/** The expressions OpenTofu evaluates in `text`: outside strings, and in `${...}` inside them. */
function expressions(text: string): string {
  return text.replace(/"(?:[^"\\]|\\.)*"/g, (literal) =>
    [...literal.matchAll(/\$\{([^}]*)\}/g)].map((x) => ` ${x[1]} `).join(""),
  );
}

/** Each local's expression, from the `locals` blocks. */
function locals(hcl: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const block of hcl.matchAll(/^locals \{\n([\s\S]*?)^\}/gm)) {
    for (const line of (block[1] ?? "").matchAll(/^\s+(\w+)\s*=\s*(.+)$/gm)) {
      map.set(line[1] ?? "", line[2] ?? "");
    }
  }
  return map;
}

/** The managed-resource attributes `text` depends on, through locals too. */
function resourceRefs(text: string, defs: Map<string, string>, seen = new Set<string>()): string[] {
  const code = expressions(text);
  const refs = [...code.matchAll(/(?<![\w.])aws_[a-z0-9_]+\.[a-z0-9_]+\.[a-z0-9_]+/g)].map(
    (x) => x[0],
  );
  for (const [, name] of code.matchAll(/(?<![\w.])local\.(\w+)/g)) {
    if (name === undefined || seen.has(name)) continue;
    seen.add(name);
    refs.push(...resourceRefs(defs.get(name) ?? "", defs, seen));
  }
  return refs;
}

describe("034 AWS IAM documents are known at plan time, so the first provision passes the gate (#87)", () => {
  for (const variant of VARIANTS) {
    for (const createOidcProvider of [false, true]) {
      it(`${variant.name}${createOidcProvider ? " (creating the GitHub OIDC provider)" : ""}`, () => {
        const hcl = renderVariant(variant, createOidcProvider);
        const docs = iamDocuments(hcl);
        expect(docs.length).toBeGreaterThan(1);
        const defs = locals(hcl);
        const unknown = docs
          .map((doc) => ({ where: doc.where, refs: resourceRefs(doc.body, defs) }))
          .filter((doc) => doc.refs.length > 0);
        expect(unknown).toEqual([]);
      });
    }
  }
});
