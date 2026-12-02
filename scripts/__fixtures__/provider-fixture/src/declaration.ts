import type { CloudProviderDeclaration } from "@opscrew/contracts";

/** FixtureCloud's facts for the layers below the registry (ADR 0041, D1): plain data only. */
export const declaration = {
  contractVersion: 1,
  id: "fixturecloud",
  order: 9000,
  defaultImage: "ubuntu-24.04",
  credentials: {
    envPrefixes: ["FIXTURECLOUD"],
    redaction: [
      {
        id: "fixturecloud-token",
        pattern: /\bfxc_[A-Za-z0-9]{40}\b/g,
        sample: "fxc_{{alnum:40}}",
      },
    ],
  },
  agentPolicy: { commands: ["fxcloud"], configDirs: ["fxcloud"] },
} as const satisfies CloudProviderDeclaration;
