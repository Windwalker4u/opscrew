# Security policy

## Reporting a vulnerability

Please report security problems in OpsCrew privately, through GitHub:
[Report a vulnerability](https://github.com/opscrew-hub/opscrew/security/advisories/new) (the
repository's **Security** tab, then **Report a vulnerability**). Don't open a public issue or pull
request for it.

Include what you found, how to reproduce it, and what it affects: the CLI, a plugin, or a file
OpsCrew generates (a workflow, a Compose file, a server script). Leave out real tokens, server
addresses or anyone's private data.

We confirm receipt, keep the report private while we fix it, and credit you in the advisory unless
you'd rather not be named.

## Supported versions

Fixes go into the latest release of the `opscrew` npm package. Until 1.0, older releases get no
separate fixes: update to the latest one.

## Fixes to generated files

A fix to a file OpsCrew generates in your repository (such as `.github/workflows/opscrew-deploy.yml`)
reaches you only when OpsCrew writes that file again. Each such fix gets a published advisory that
names the affected template revisions, the fixed release, and how to repair a copy you already
merged and check the result.
