---
description: "Tasks for issue #118: a cloud server provider installable without edits to shared packages"
---

# Tasks: a provider's package is the source of its facts (issue #118, ADR 0041)

**Input**: issue #118, [ADR 0041](../../docs/adr/0041-provider-packages-as-source.md) (D1–D12),
[ADR 0029](../../docs/adr/0029-cloud-provider-contract.md), `specs/026-contabo-provider-plugins/`
and Scaleway's pull request #104, which lists every shared file a new provider touches today.

**Numbering**: T3712–T3725. They follow T3711 in `tasks.md`.

**Format**: `- [ ] T#### [P] description` with `Owns / Reads / Depends / Accept / Verify / Effort`.

- **What implementers never edit:** `tasks.md`, this file, specs, root configuration, a
  `package.json`'s dependencies, or the lockfile.
- **Generated files:** everything under `src/generated/` changes only through
  `pnpm gen:providers`, and the lead runs it at each merge.
- **Test secrets:** no real secret in any test. Use `fakeSecret(kind)`, `{{FAKE:<kind>}}`, or the
  new `fakeToken(template)` (`@opscrew/core/testing`).

**Byte-identical rule:** waves 1 to 4 change none of these:

- a `__snapshots__` file;
- `plan.schema.json` or `requirements.schema.json`;
- a rendered file;
- a redaction output;
- a test expectation, beyond deriving a literal list from the registry.

The one exception is T3718's catalogue (`capabilities`, `catalogueVersion: 2`). A diff that
breaks the rule goes back to its task.

**Test first:** every task starts with the failing test that its Accept names.


> **Lead change (2026-12-03, ADR 0041 D13):** declarations are `declaration.json` at the package root, validated with zod and never executed; redaction patterns are `{ source, flags }`. Read every `declaration.ts` below as `declaration.json`; the generator's runtime-import check is replaced by the JSON schema check.

## Phase 1: Contract (lead)

- [x] T3712 The contract types, the root script and the CLI's dependencies (lead)
  - Owns: `packages/contracts/src/provider.ts`, `packages/contracts/src/index.ts`, `package.json`, `packages/cli/package.json`, `pnpm-lock.yaml`, `docs/adr/0041-*.md`
  - Reads: ADR 0041 D1, D3, D8, D10
  - Accept:
    - **`CloudProviderDeclaration`** in `provider.ts`, with these fields: `contractVersion: 1`,
      `id`, `order`, `defaultImage`, `credentials: { envPrefixes; redaction: { id; pattern; group?; sample }[] }`
      and `agentPolicy: { commands; configDirs }`. It is exported from the root.
    - **New optional fields:** `ProviderTokenRule.sample?: string` and
      `CloudProviderDefinition.samples?: ProviderSamples`. `ProviderSamples` is the shape in D10.
      Both become required in T3715.
    - **The root script:** `gen:providers` runs `tsx scripts/gen-providers.ts`.
    - **The CLI's dependencies:** `packages/cli/package.json` drops
      `@opscrew/provider-{digitalocean,kamatera,linode,vultr}`, which nothing in the CLI imports.
      It keeps hetzner, contabo, ovhcloud (its live tests import them) and the managed clouds.
    - **The CLI still builds:** `pnpm --filter opscrew build` gives the same bundle. Touching a
      file in `packages/providers/vultr/src` changes the CLI build's hash in
      `pnpm turbo run build --filter=opscrew --dry=json` (Turborepo's transit nodes). If it
      doesn't, keep the dependencies and have the generator sync them as it does the registry's.
  - Verify: `pnpm install && pnpm --filter opscrew build && pnpm turbo run typecheck --filter=@opscrew/contracts && pnpm lint`
  - Effort: lead

## Phase 2: Wave 1 (parallel)

- [x] T3713 [P] Each built-in provider's declaration and samples
  - Owns: `packages/providers/{hetzner,digitalocean,contabo,ovhcloud,kamatera,linode,vultr}/src/**` and each one's `declaration.json` (ADR 0041 D13)
  - Reads: ADR 0041 D1, D5, D6, D8, D10; `packages/core/src/{env,redact,policy}.ts`; `packages/plan-schema/src/plan.ts` (`DEFAULT_IMAGES`); `packages/agents/src/testing/{deploy,destroy,move}.ts`; `packages/agents/src/verify/__fixtures__/plan.ts`; `packages/iac-templates/src/__fixtures__/plans.ts`
  - Depends: T3712
  - Accept:
    - **The declaration file:** each package has `src/declaration.ts`, with only `import type`.
      It exports `declaration` with these values:
      - **`order`:** hetzner 10, digitalocean 20, contabo 30, ovhcloud 40, kamatera 50, linode
        60, vultr 70.
      - **`defaultImage`:** equal to today's `DEFAULT_IMAGES` value.
      - **`envPrefixes`:** equal to today's definition.
      - **`redaction`:** DigitalOcean's `digitalocean-token` pattern, copied exactly from core's
        `TOKEN_PATTERNS`, with `sample: "dop_v1_{{hex:64}}"`. The other six have `[]`.
      - **`agentPolicy.commands`:** hetzner `hcloud`; digitalocean `doctl`; contabo `cntb`;
        ovhcloud `ovhcloud` and `openstack`; kamatera `cloudcli`; linode `linode-cli`; vultr
        `vultr-cli`.
      - **`agentPolicy.configDirs`:** `hcloud` and `doctl` only.
    - **The definition is built from it:** `definition.ts` takes `id`, `offering.defaultImage` and
      `credentials.envPrefixes` from the declaration. DigitalOcean's token rule takes its pattern
      from the declaration, and no longer imports `TOKEN_PATTERNS`.
    - **Token samples:** every token rule gets a `sample` template that its pattern matches once
      filled. Hetzner's is `HCLOUD_TOKEN={{alnum:64}}`.
    - **`samples`, copied from today's shared fakes:** `location`, `serverType`, `monthly` and
      `pricesIncludeVat` from `iac-templates/src/__fixtures__/plans.ts`; `server` and
      `snapshotId` from `agents/src/testing/destroy.ts`; `newServer` from
      `agents/src/testing/move.ts` (`NEW_SERVERS`).
    - **A local test** shows that the definition equals its declaration in those fields, and that
      `samples.serverType` is an offer of the static price list in `samples.location` at
      `samples.monthly`.
    - The byte-identical rule. The registry's conformance test still passes.
  - Verify: `pnpm turbo run typecheck test --filter=@opscrew/provider-hetzner --filter=@opscrew/provider-digitalocean --filter=@opscrew/provider-contabo --filter=@opscrew/provider-ovhcloud --filter=@opscrew/provider-kamatera --filter=@opscrew/provider-linode --filter=@opscrew/provider-vultr --filter=@opscrew/providers && pnpm lint`
  - Effort: high

- [x] T3714 [P] The generator and the fixture provider
  - Owns: `scripts/gen-providers.ts`, `scripts/__fixtures__/provider-fixture/**`, `packages/providers/registry/src/generate.test.ts`
  - Reads: ADR 0041 D2, D3, D12; `scripts/gen-provider-modules.ts`; `packages/plan-schema/scripts/gen-schemas.ts`; `packages/providers/vultr/**` (the shape of a package)
  - Depends: T3712
  - Accept:
    - **Its pure functions:** `scripts/gen-providers.ts` exports these, each taking its folders
      as arguments:
      - `collectDeclarations(providerDirs)`, which applies D2's rules;
      - `renderContractsList(declarations)` (`packages/contracts/src/generated/cloud-providers.ts`);
      - `renderRegistryList(declarations)` (`packages/providers/registry/src/generated/definitions.ts`);
      - `registryDependencies(declarations, packageJson)`.
    - **Its main step** writes those files and the registry's dependencies. It then runs
      `pnpm gen:provider-modules`, `pnpm --filter @opscrew/plan-schema gen:schemas` and
      `pnpm --filter opscrew run --if-present gen:manifests`. It prints "run `pnpm install`" when
      the dependencies changed.
    - **What it refuses**, each with the folder and a plain fix: an id that breaks D3's rules,
      a duplicate or reserved id, an `order` tie, a non-private package, a package name that
      doesn't match its id, and a runtime import in `declaration.ts`. A folder without
      `declaration.ts` is skipped (the managed clouds, the registry).
    - **Deterministic output:** sorted by `order` and then id, LF line endings, regular
      expressions written as literals (`RegExp#toString`), and the same text on every run.
    - **The fixture provider** (`scripts/__fixtures__/provider-fixture/`,
      `@opscrew/provider-fixturecloud`, id `fixturecloud`, order 9000) is a complete package. It
      has `package.json`, `tsconfig.json`, `declaration.ts` and `definition.ts`, an offline
      static price list with one size in two locations, a `module/` folder without
      `cloud-init.yaml.tftpl`, `samples`, and `guide.md` (copied to `docs/guide/fixturecloud.md`
      by the smoke test, T3724).
    - **The tests in `generate.test.ts`:**
      - the fixture is collected, and appears in every rendered output;
      - each refusal above is tested on a temporary copy;
      - two runs give the same bytes;
      - once T3715 has committed the generated files, rendering the real `packages/providers/*`
        without the fixture equals them byte for byte (`it.skipIf` the files are absent).
  - Verify: `pnpm turbo run typecheck test --filter=@opscrew/providers && pnpm lint`
  - Effort: xhigh

## Phase 3: Wave 2, the first generation (lead)

- [x] T3715 Generate, derive the contracts' ids, and make the new parts required (lead)
  - Owns: `packages/contracts/src/**`, `packages/providers/registry/package.json`, `packages/providers/registry/src/generated/**`, `pnpm-lock.yaml`
  - Reads: ADR 0041 D4, D5
  - Depends: T3713, T3714
  - Accept:
    - **The generated files:** `pnpm gen:providers` writes the contracts list and the registry
      list. The registry's dependencies are unchanged in content.
    - **The id types:** `ProviderId` and `VpsProviderId` are built from `CloudProviderId`. A type
      test shows they equal the previous unions.
    - **Required parts:** `ProviderTokenRule.sample` and `CloudProviderDefinition.samples` are now
      required.
    - `git diff --exit-code packages/plan-schema/schemas` passes.
  - Verify: `pnpm gen:providers && pnpm install && git diff --exit-code -- packages/plan-schema/schemas && pnpm turbo run typecheck test --filter=@opscrew/contracts --filter=@opscrew/providers && pnpm lint`
  - Effort: lead

## Phase 4: Wave 3, the layers below the registry (parallel)

- [x] T3716 [P] core reads the declarations
  - Owns: `packages/core/src/**`, `packages/core/test/**`
  - Reads: ADR 0041 D5, D6, D8
  - Depends: T3715
  - Accept:
    - **Env stripping:** `sanitizeAgentEnv` strips each declaration's `<prefix>_` after the fixed
      prefixes. `ALWAYS_PREFIXES` and its doc comment name no cloud server provider.
      `env.test.ts` builds its provider cases from `CLOUD_PROVIDER_DECLARATIONS`, and adds cases
      for `HCLOUD_ENDPOINT` and `DIGITALOCEAN_API_URL`, which are now stripped (D6).
    - **Redaction:** `DEFAULT_REDACTION_RULES` puts the declarations' `redaction` entries just
      before `url-password`. `TOKEN_PATTERNS` loses `digitalocean-token`, and `hcloud_token`
      leaves the labelled-secret keywords. The fixtures under `test/fixtures/redaction` give
      byte-identical output.
    - **Agent policy:** the policy denies the declarations' `agentPolicy.commands` (reason:
      infrastructure) and `configDirs`. The tests cover `linode-cli` and `vultr-cli`, and
      `~/.config/hcloud`.
    - **`fakeToken(template, seed?)`** in `@opscrew/core/testing` fills `{{hex:N}}`,
      `{{alnum:N}}`, `{{upper:N}}`, `{{digits:N}}` and `{{base64url:N}}` with the same
      deterministic filler as `fakeSecret`, and keeps the text around them. `fakeSecret`'s kinds
      stay as they are.
    - No source line in `packages/core/src` names a cloud server provider's id or prefix (a test
      greps for them, excluding tests and `testing/fake-secrets.ts`).
  - Verify: `pnpm turbo run typecheck test --filter=@opscrew/core && pnpm lint`
  - Effort: high

- [x] T3717 [P] plan-schema reads the ids and images
  - Owns: `packages/plan-schema/**` except `src/catalogue.ts`, `src/catalogue.test.ts`, `schemas/provider-catalogue.schema.json`
  - Reads: ADR 0041 D5, D7
  - Depends: T3715
  - Accept:
    - **The enum:** `VpsProviderSchema = z.enum([...CLOUD_PROVIDER_IDS, "own"])`. `CloudProvider`
      and `DeployProvider` keep their literal types (a type test).
    - **`DEFAULT_IMAGES`** is built from the declarations, typed `Readonly<Record<CloudProvider, string>>`.
    - **The JSON schemas:** `gen:schemas` leaves `plan.schema.json` and `requirements.schema.json`
      byte for byte the same.
    - **Derived lists in the tests:** every list of provider ids in `schemas`, `serverless`,
      `previews`, `placement`, `hosting` and `shares` tests is built from
      `CloudProviderSchema.options` or `VpsProviderSchema.options`, with the same `orText` or
      `listText` the messages use. The expected strings stay byte for byte the same.
    - **Unknown ids:** a plan and a requirements file with `target.provider: nosuchcloud` are still
      refused, and so is one with `scaleway`, which has no package here yet.
    - No source line in `packages/plan-schema/src` names a cloud server provider's id outside the
      object-storage enums (a test greps for them).
  - Verify: `pnpm turbo run typecheck test --filter=@opscrew/plan-schema && pnpm lint`
  - Effort: high

- [x] T3718 [P] The catalogue's capabilities
  - Owns: `packages/plan-schema/src/catalogue.ts`, `packages/plan-schema/src/catalogue.test.ts`, `packages/plan-schema/schemas/provider-catalogue.schema.json`, `packages/agents/src/providers/catalogue.ts`, `packages/agents/src/providers/catalogue.test.ts`, `packages/cli/src/commands/providers.test.ts`
  - Reads: ADR 0041 D11; `packages/contracts/src/provider.ts` (`ProviderOffering`, `ProviderSecOps`)
  - Depends: T3715
  - Accept:
    - **The new part:** each `cloud-server` entry has a required `capabilities` object, read from
      the definition:
      - `resize`, `deleteProtection` and `providerBackups`;
      - `snapshots` (`per-gb` or `included`) and `serverSnapshotsOutliveServer`;
      - `removal` (`delete` or `cancel-at-term-end`);
      - `firewall` (`texts.secops.firewallCheck`, default `cloud`);
      - `livePrices` (`texts.design.livePricesVar` is set).
    - **The version:** `catalogueVersion` is `2`, and `provider-catalogue.schema.json` is
      regenerated (the only JSON schema that changes).
    - **Derived expectations:** the catalogue tests build their per-provider expectations
      (pricing URLs, suggestions, capabilities) from `CLOUD_PROVIDERS` and each provider's
      `samples`. No list of ids is written out in them.
  - Verify: `pnpm turbo run typecheck test --filter=@opscrew/plan-schema --filter=@opscrew/agents --filter=opscrew` for typecheck, then the same `test` run with `-- catalogue providers`, then `pnpm lint` (turbo passes extra arguments to `tsc` too)`
  - Effort: high

## Phase 5: Wave 4, the registry and its consumers (parallel)

- [x] T3719 [P] The registry reads the generated list and checks everything a provider brings
  - Owns: `packages/providers/registry/src/**` except `src/generated/**` and `src/generate.test.ts`
  - Reads: ADR 0041 D4, D8
  - Depends: T3715, T3716, T3717
  - Accept:
    - **The list:** `CLOUD_PROVIDERS` comes from `src/generated/definitions.ts`, validated as
      before. The registry's `index.ts` imports no provider package itself.
    - **Validation at load** fails, naming the provider and the part, when:
      - a definition's `id`, `offering.defaultImage` or `credentials.envPrefixes` differs from its
        declaration in the generated contracts list;
      - a definition is missing from that list.
    - **Conformance:**
      - every token rule and every redaction entry has a `sample`, and its pattern matches
        `fakeToken(sample)`; the check of `FAKE_SECRET_KINDS` is removed;
      - `samples.location` is one of its locations, and `samples.serverType` is offered there at
        `samples.monthly`;
      - `samples.newServer`'s addresses are in 198.51.100.0/24 and 2001:db8::/32;
      - `docs/guide/<id>.md` exists.
    - **Derived expectations:** `index.test.ts`'s order, length, `CLOUD_CREDENTIALS` text and
      unknown-id hint are built from the generated list. The unknown-id case uses an id that can
      never be a package (`no-such-cloud`).
  - Verify: `pnpm turbo run typecheck test --filter=@opscrew/providers && pnpm lint`
  - Effort: high

- [x] T3720 [P] agents: the shared fakes and tests read the definitions
  - Owns: `packages/agents/src/**` except `src/providers/catalogue.ts`, `src/providers/catalogue.test.ts`
  - Reads: ADR 0041 D10
  - Depends: T3715, T3718
  - Accept:
    - **The shared fakes:**
      - `testing/deploy.ts`'s `TARGETS`, `testing/destroy.ts`'s `FAKE_SERVERS`, `testing/move.ts`'s
        `NEW_SERVERS` and `OLD_IDS`, and `verify/__fixtures__/plan.ts` come from each definition's
        `samples`;
      - `MODULE_PROVIDER`, `SERVER_TYPE` and `REGISTRY` come from `terraform.module.name`,
        `terraform.serverResourceType` and `terraform.provider.source`;
      - `RESOURCES` comes from the `resource "<type>" "<name>"` blocks of the module's `main.tf`, in
        file order. If the derived list differs from today's table for any provider, stop and
        report it to the lead (it would need a `samples` field);
      - `targetOf` uses `isCloudProvider`.
    - **The tests:** the expectations in `interview`, `serverless`, `environments/previews`, both
      `term-provider` tests and `runners/cloud` are built from `CLOUD_PROVIDERS` (their
      `texts.interview`, ids and order), including the option indexes after the cloud providers.
    - **No hand-kept maps:** no `Record<CloudProvider, …>` literal, and no list of two or more
      cloud server provider ids, remains in `packages/agents/src` (the test in
      `providers/provider-ids.test.ts` is extended to fixtures and tests, with its existing
      exemptions for object storage).
    - The byte-identical rule.
  - Verify: `pnpm turbo run typecheck test --filter=@opscrew/agents && pnpm lint`
  - Effort: xhigh

- [x] T3721 [P] iac-templates: fixtures and tests read the definitions
  - Done: `src/workflow/` stays skipped in the guard until #126 merges (then drop `SKIPPED`);
    `infra/__fixtures__/servers.ts` `EXTRA_TARGETS` stays hand-kept, since its extra servers'
    locations and sizes differ from `samples` on purpose (lead's decision).
  - Owns: `packages/iac-templates/src/**`
  - Reads: ADR 0041 D10
  - Depends: T3715
  - Accept:
    - **The fixture targets:** `__fixtures__/plans.ts`'s `TARGETS` come from `samples` and
      `offering.currency`.
    - **The per-provider tests:**
      - `layouts.test.ts` takes `MODULE_DIRS` and `CREDENTIALS_COMMENTS` from
        `terraform.module.name` and `terraform.credentialsComment`;
      - `infra.test.ts` builds its per-provider plans with `CLOUD_PROVIDERS.map`;
      - `cloud-init.test.ts` finds the first-boot attribute without an id branch (from
        `terraform.firstBoot`, or by finding the attribute that takes the rendered cloud-init in
        the module's `main.tf`);
      - `server-rebuild.test.ts` finds the image attribute without a table keyed by resource type.
    - **The module checks** under both engines still iterate `CLOUD_PROVIDERS`.
    - No list of two or more cloud server provider ids remains in `packages/iac-templates/src`
      outside the object-storage code.
    - The byte-identical rule, so no `__snapshots__` change.
  - Verify: `PATH="$PWD/.tools/bin:$PATH" pnpm turbo run typecheck test --filter=@opscrew/iac-templates && pnpm lint`
  - Effort: high

- [x] T3722 [P] CLI and MCP server: generated manifests and the entry-point parity test
  - Owns: `packages/cli/**` except `packages/cli/package.json`'s dependencies, `src/commands/providers.test.ts` and `src/shared-prose.test.ts`; `packages/mcp-server/**`
  - Reads: ADR 0041 D3, D9, D11; `packages/cli/src/mcp-clients/entry.ts`; `plugin/validate.mjs`
  - Depends: T3715, T3718
  - Accept:
    - **The manifest step:** `packages/cli/scripts/gen-manifests.ts` (the package's
      `gen:manifests` script, run with tsx) writes, from the registry:
      - the Codex manifest's `mcpServers` (`codexEntry` at `plugin/package.json`'s pinned
        version);
      - the Claude manifest's `keywords`, as `KEYWORDS_BEFORE`, then the ids in order, then
        `KEYWORDS_AFTER` (both kept in `mcp-clients/entry.ts`, beside
        `OTHER_CREDENTIAL_VARIABLES`);
      - every Markdown block between `<!-- opscrew:generated <name> -->` and
        `<!-- /opscrew:generated -->` in `README.md` and `docs/guide/*.md`. The blocks are
        `guide-links`, `readme-clouds`, `codex-env-vars`, `rotation-table` and `retarget-ids`, as
        D9 describes.
    - **Run today, it changes nothing:** no marker exists yet, and the manifests come out as they
      are. A staleness test checks both manifests and every block it finds.
    - **The parity test, `src/provider-entry-points.test.ts`:** for every id in `CLOUD_PROVIDERS`,
      it checks:
      - the catalogue entry, with its credential variables equal to `credentials.envVars`;
      - the choices of `interview --provider`, `retarget --to` and `env --target`;
      - the MCP server's placement tool enum, the interview tool's provider description, and the
        server instructions' `retarget --to` list (through the in-memory MCP client the server's
        tests use);
      - the provider enums of `plan.schema.json` and `requirements.schema.json`;
      - the Codex manifest's `env_vars`;
      - the provider checks of `opscrew init`.
    - **The MCP test:** `mcp-server/src/server.test.ts:151` builds its expected text from
      `CLOUD_PROVIDERS`.
  - Verify: `pnpm --filter opscrew gen:manifests && git diff --exit-code && pnpm turbo run typecheck test --filter=@opscrew/mcp-server --filter=opscrew && pnpm lint`
  - Effort: high

## Phase 6: Wave 5, documentation

- [x] T3723 Shared prose without provider lists, generated blocks, and the guard
  - Owns: `docs/guide/**`, `plugin/README.md`, `plugin/skills/**`, `plugin/.claude-plugin/plugin.json`, `plugin/.codex-plugin/plugin.json`, `README.md`, `packages/cli/src/shared-prose.test.ts`
  - Reads: ADR 0041 D9, D12; `docs/guide/vultr.md` (the shape of a provider page)
  - Depends: T3722
  - Accept:
    - **Skills:** `opscrew-deploy`'s rules name "the provider's own CLI (such as `hcloud`)" in
      place of the eight CLIs. Its interview step describes the provider choice through
      `opscrew_interview_questions`' options and the variables each option names. Its retarget
      line points to the server's instructions. `opscrew-rotate` says "each cloud provider's
      token (`opscrew rotate <provider>`)".
    - **The plugin README** names "the cloud provider you chose (its guide page lists its API
      hosts)". Each provider's page in `docs/guide/<id>.md` gets a short "What OpsCrew reaches"
      line with the hosts that the README listed.
    - **Generated blocks** go in where D9 lists them, and `pnpm gen:providers` fills them:
      - `docs/guide/index.md`'s provider links;
      - `mcp-clients.md`'s `env_vars` snippet;
      - `credential-rotation.md`'s cloud provider rows;
      - `retarget.md`'s first table cell and its token list;
      - the README's "Cloud VPS (built-in)" line.
    - **Prose without lists:** `own-server.md`, `shared-server.md`, `snapshots.md` and the
      retarget page's opening line describe the capability and link to the guide's list.
    - **A guide section for contributors,** "Adding a cloud server provider", in
      `docs/guide/index.md`'s contributor area or a new `docs/guide/provider-packages.md`. It
      covers: the package, `declaration.ts`, `samples` and `sample` templates, the guide page,
      `pnpm gen:providers`, `pnpm install`, and the files the diff may touch (D12's allowlist).
    - **The guard, `shared-prose.test.ts`,** fails on any line that names three or more built-in
      providers' display names or ids outside a generated block. It reads `plugin/skills/**`,
      `plugin/README.md`, `README.md`, and `docs/guide/*.md` except each provider's own page and
      `credential-rotation.md`'s non-cloud rows. It also checks that every block D9 lists is
      present.
  - Verify: `pnpm gen:providers && git diff --exit-code && node plugin/validate.mjs && pnpm turbo run test --filter=opscrew -- shared-prose provider-entry-points codex-plugin && pnpm lint`
  - Effort: medium

## Phase 7: Wave 6, the proof and the close

- [x] T3724 [P] The offline fixture-provider smoke test
  - Done: the interview flag is `--target`; adding a provider needs install, gen, install, gen
    (the CLI manifests load the registry before pnpm links the new package); the contracts test
    now follows the generated list (lead, at merge).
  - Owns: `scripts/provider-fixture-smoke.mjs`
  - Reads: ADR 0041 D12; `scripts/pack-smoke.mjs` (its `run` helper and checks); `scripts/__fixtures__/provider-fixture/**`
  - Depends: T3719, T3720, T3721, T3722, T3723
  - Accept:
    - **It refuses to start** when the working tree isn't clean. It makes a temporary Git
      worktree of `HEAD` in one folder under `OPSCREW_TEST_TMP` (or the system temp folder). It
      never uses a folder inside a checkout, and removes the worktree (`git worktree remove`)
      afterwards unless `--keep` is passed.
    - **Adding the fixture:**
      - It copies the fixture package to `packages/providers/fixturecloud/` and its `guide.md` to
        `docs/guide/fixturecloud.md`.
      - It runs `pnpm install --offline`, `pnpm gen:providers` and `pnpm install --offline` again.
      - Every changed path must be on the allowlist: the two copied paths,
        `packages/contracts/src/generated/**`, `packages/providers/registry/src/generated/**`,
        `packages/providers/registry/package.json`, `packages/plan-schema/schemas/*.schema.json`,
        `plugin/.codex-plugin/plugin.json`, `plugin/.claude-plugin/plugin.json`, `README.md`,
        `docs/guide/{index,mcp-clients,credential-rotation,retarget}.md` (inside generated blocks
        only) and `pnpm-lock.yaml`.
    - **Checks with the fixture:**
      - `pnpm turbo run typecheck`, then the tests of the registry and of plan-schema, and the
        CLI's `provider-entry-points` test, which now covers `fixturecloud`;
      - `pnpm --filter opscrew build`;
      - with `node packages/cli/dist/opscrew.js`: `providers --json` lists `fixturecloud` with
        its capabilities;
      - `interview --provider fixturecloud` with an answers file writes a requirements file;
      - the CLI's offline design step writes a plan with `target.provider: fixturecloud`, and
        reads it back;
      - `--provider nosuchcloud` is refused;
      - `mcp`, over stdio with `@modelcontextprotocol/client`, lists the placement tool with
        `fixturecloud` in its enum;
      - both JSON schemas hold `fixturecloud` in their provider enums.
    - **Removing the fixture:** it deletes the two copies and runs `pnpm gen:providers` and
      `pnpm install --offline`. `git status --porcelain` must then be empty, and `providers --json`
      (after a rebuild) must have no `fixturecloud`.
    - **Offline throughout:** it uses no network, and says plainly that the fixture's module isn't
      initialised by either engine (that would download a Terraform provider). Each step prints
      `ok` or `FAIL`, and the exit code is non-zero on any failure.
  - Verify: `node scripts/provider-fixture-smoke.mjs && pnpm lint`
  - Effort: high

- [x] T3725 Close the feature (lead)
  - Done: no provider pull requests were open to comment on; the simplify pass shares the guards'
    list detector in `@opscrew/core/testing` and drops second lists in core.
  - Owns: `AGENTS.md`, `CLAUDE.md`, `docs/adr/0029-cloud-provider-contract.md`, `docs/adr/0041-*.md`, `docs/releasing.md`, `specs/037-more-server-providers/tasks.md`
  - Depends: T3724
  - Accept:
    - **ADR 0041** is Accepted, and ADR 0029's D4 and Consequences point to it.
    - **AGENTS.md:**
      - "Where things are" names `declaration.ts`, `pnpm gen:providers` and the smoke test;
      - the list of shared files that need an issue first says that generated files are exempt;
      - "Pick something to build" points new providers to the contributors' guide section.
    - **`docs/releasing.md`:** the release adds two steps:
      - run `node scripts/provider-fixture-smoke.mjs`;
      - compare `opscrew providers --json` with the previous release's. Any new or removed
        `cloud-server` id, or a change in `capabilities`, needs the hosted control plane's paired
        change in the same release (D11).
    - **The open provider pull requests** (Scaleway #104 and those after it) get a comment that
      explains the rebase: drop the shared edits, add `declaration.ts`, `samples` and `sample`,
      then run `pnpm gen:providers`.
    - **The tasks are ticked.** A `/simplify` pass runs over the feature's diff.
  - Verify: `pnpm check && node scripts/provider-fixture-smoke.mjs`
  - Effort: lead

## Waves at a glance

| Wave | Tasks | Owns, disjoint within the wave |
| --- | --- | --- |
| 0 | T3712 (lead) | contracts types, root script, CLI dependencies |
| 1 | T3713, T3714 | the seven provider packages; the generator, its fixture, `generate.test.ts` |
| 2 | T3715 (lead) | the generated files, contracts' ids, the lockfile |
| 3 | T3716, T3717, T3718 | core; plan-schema without the catalogue; the catalogue in plan-schema, agents and the CLI's `providers` test |
| 4 | T3719, T3720, T3721, T3722 | the registry; agents without the catalogue; iac-templates; the CLI and MCP server |
| 5 | T3723 | docs, plugin, README, the prose guard |
| 6 | T3724, then T3725 (lead) | the smoke script; the guides and the release checklist |

## Open questions for the lead

1. **Guide pages.** Keep `docs/guide/<id>.md` as the one new file a provider adds outside its
   package (ADR 0041 D1, the smaller change)? Or move the guides into the packages, with the
   generator copying them out, so the proof is "the package alone" taken literally?
2. **The catalogue's version.** Bump `catalogueVersion` to 2 with a required `capabilities`
   (D11)? This pairs the hosted control plane's reader with the release. The alternative is an
   optional field under version 1.
3. **Denied CLIs.** Add `cntb`, `ovhcloud`, `openstack`, `cloudcli`, `linode-cli` and `vultr-cli`
   to the agent's denied commands (D6)? The deploy skill already forbids them, but the hook
   doesn't.
4. **Plugin keywords.** These are a public listing. The Claude manifest's `keywords` would keep
   naming every built-in provider, now generated. The other option is a fixed short list.
5. **Removed ids.** Should an id whose package was removed get its own "no longer supported"
   message? The default is no: the generic refusal already lists the known ids.
6. **Merge order.** Scaleway's #104 is open. Merge it against the current contract before T3713
   starts (it then joins T3713's list as the eighth provider), or after T3725, rebased?

## The lead's answers (2026-12-03)

1. **Guide pages:** keep `docs/guide/<id>.md` as the one new file a provider adds outside its
   package (the smaller change).
2. **Catalogue version:** yes, `catalogueVersion: 2` with required `capabilities`. The hosted
   control plane's reader ships with the same release (no backward compatibility before 1.0).
3. **Denied CLIs:** yes, deny `cntb`, `ovhcloud`, `openstack`, `cloudcli`, `linode-cli` and
   `vultr-cli` in the policy hook, as the deploy skill already does.
4. **Plugin keywords:** generated from the built-in providers. The manifest already names every
   built-in provider by hand, so generating the same list keeps the listing as it is.
5. **Removed ids:** no special message; the generic refusal lists the known ids.
6. **Merge order:** Scaleway's #104 merges whenever it is ready, against the contract on `main` at
   that time. If it lands before T3713, it joins T3713's list; after, it moves to the new contract
   in its own follow-up.
7. **Contract version:** new required `samples` and `sample` parts keep `contractVersion` 1, since
   every implementation is in this workspace.

8. **Samples vs the shared fakes (T3713):** samples follow each provider's own static price list. Three fakes carried stale prices (Hetzner cx23/nbg1, DigitalOcean s-1vcpu-2gb/fra1, Contabo V153 VAT); when T3720/T3721 switch the fakes to read samples, the snapshot lines showing those prices change, and that is accepted (test data, not behaviour). Monthly prices compare to the cent.

9. **For T3723, from T3722 (the lead, 2026-12-02):** split `credential-rotation.md` into a generated cloud-provider table (`rotation-table`, one row per provider from `credentials.mode`) and a hand-kept table of the other tokens; rewrite `retarget.md`'s "Before you move" token list as prose pointing to each provider's page (no sixth block); the README's `readme-clouds` block links every provider to `https://docs.opscrew.dev/<id>/`.
10. **For T3723 (the lead, 2026-12-02):** the deploy and rotate skills on `main` don't name Scaleway (#104 merged after they were written). D9 rewrites their provider lists as capability prose pointing to `opscrew providers`; check no skill still lists providers by hand, or that every built-in one appears.
