# FixtureCloud

FixtureCloud is not a real cloud provider. It is OpsCrew's test fixture: a complete provider
package that shows a provider's package alone adds it to OpsCrew (ADR 0041). The offline smoke
test (`node scripts/provider-fixture-smoke.mjs`) copies it into the workspace, checks that
`fixturecloud` appears everywhere a provider does, and removes it again.

## Credentials (`FIXTURECLOUD_TOKEN`)

FixtureCloud has no API, so no token works. OpsCrew still strips `FIXTURECLOUD_*` variables from
agent subprocesses and registers `FIXTURECLOUD_TOKEN` with the redactor, as it does for every
provider.

## Locations, sizes and billing

- **Locations:** `fra1` (Frankfurt) and `nyc1` (New York).
- **Size:** one, `fx-2c-4g` (2 vCPUs, 4 GB of memory, 80 GB of disk) at EUR 8.00 a month,
  excluding VAT, billed by the started hour up to that price.
- **Backups and snapshots:** automated backups add 20%; snapshots are billed per GB per month.

## The module

Its server module (`fixturecloud-server`) is never initialised by OpenTofu or Terraform: that would
download a Terraform provider, and the smoke test runs offline.
