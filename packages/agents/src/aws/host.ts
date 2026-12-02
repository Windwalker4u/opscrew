import type { ManagedCloudRenderedFile } from "@opscrew/contracts";
import { renderCloudInit } from "@opscrew/iac-templates";
import type { AwsTarget } from "@opscrew/plan-schema";

/**
 * The files core adds beside the AWS plugin's HCL (issue #87): for an `ec2-compose` host, the
 * first-boot file its `aws_instance` reads as user data (`file("${path.module}/cloud-init.yaml")`),
 * which is OpsCrew's own server cloud-init (Docker and Compose, the deploy user and its folders,
 * the host firewall with 80/443 open). The deploy user gets no SSH key (an empty entry): deploys
 * reach the host through Systems Manager Run Command, and its security group admits no SSH.
 */
export function awsHostFiles(target: AwsTarget): ManagedCloudRenderedFile[] {
  if (target.compute !== "ec2-compose") return [];
  return [
    {
      path: "cloud-init.yaml",
      content: renderCloudInit({ sshPublicKey: '""', web: true }),
      kind: "iac",
    },
  ];
}
