import { registerBundledManagedProvider } from "@opscrew/core";
import { AWS_MANAGED_PROVIDER } from "@opscrew/provider-aws";
import { AZURE_MANAGED_PROVIDER } from "@opscrew/provider-azure";
import { GCP_MANAGED_PROVIDER } from "@opscrew/provider-gcp";

/**
 * Registers AWS, Azure, and Google Cloud managed-cloud providers bundled inside the `opscrew`
 * CLI package so they work out of the box without a separate npm install, while keeping the
 * plugin loader and provenance-verified override path intact for future split releases.
 */
export function registerBundledManagedProviders(): void {
  registerBundledManagedProvider(AWS_MANAGED_PROVIDER);
  registerBundledManagedProvider(AZURE_MANAGED_PROVIDER);
  registerBundledManagedProvider(GCP_MANAGED_PROVIDER);
}
