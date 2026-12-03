import { z } from "zod";

/** Linux tunnel interface created by `tailscaled` for Tailscale and Headscale meshes. */
export const TAILSCALE_INTERFACE = "tailscale0";

/** A Tailscale / Headscale ACL tag such as `tag:opscrew-shop`. */
export const MeshTagSchema = z.string().regex(/^tag:[a-z][a-z0-9-]{0,47}$/, {
  message:
    "must be a Tailscale/Headscale tag starting with tag: followed by lower-case letters, digits or hyphens (such as tag:opscrew-shop)",
});

/** HTTPS control plane URL for self-hosted Headscale (never plaintext HTTP or embedded credentials). */
export const MeshControlUrlSchema = z
  .string()
  .max(253)
  .refine(
    (value) => {
      try {
        const parsed = new URL(value);
        return (
          parsed.protocol === "https:" &&
          parsed.username === "" &&
          parsed.password === "" &&
          parsed.hostname.length > 0
        );
      } catch {
        return false;
      }
    },
    { message: "Headscale controlUrl must be an https:// URL without embedded credentials" },
  );
