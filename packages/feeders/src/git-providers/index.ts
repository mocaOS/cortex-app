/**
 * Entry point for the multi-forge provider layer.
 *
 * `createGitForgeProvider` is the only constructor the connection store, the
 * daemon routes and the inspector need; `detectVendorFromUrl` fills in the
 * vendor when an operator pastes a repository URL and leaves the vendor field
 * empty.
 */

import { type GitForgeProvider, type GitForgeProviderOptions, type GitForgeVendor } from "./base.ts";
import { GitHubGitForgeProvider } from "./github.ts";
import { GitLabGitForgeProvider } from "./gitlab.ts";
import { GiteaGitForgeProvider } from "./gitea.ts";

export * from "./base.ts";
export * from "./github.ts";
export * from "./gitlab.ts";
export * from "./gitea.ts";

/** Builds the provider for a vendor with per-instance options. */
export function createGitForgeProvider(
  vendor: GitForgeVendor,
  options: GitForgeProviderOptions = {},
): GitForgeProvider {
  switch (vendor) {
    case "github":
      return new GitHubGitForgeProvider(options);
    case "gitlab":
      return new GitLabGitForgeProvider(options);
    case "gitea":
      return new GiteaGitForgeProvider(options);
    default:
      throw new Error(`Unknown git forge vendor: ${String(vendor)}`);
  }
}

function portOf(value: string): string | null {
  const match = String(value ?? "").match(/:(\d{2,5})(?=[/?#]|$)/);
  return match?.[1] ?? null;
}

/**
 * Infers the forge from the host/path, then from the conventional Gitea ports
 * (3000/3009). Anything unrecognized stays `"github"`, so v1 clients keep
 * working without a vendor field.
 */
export function detectVendorFromUrl(repoUrl: string, baseUrl?: string): GitForgeVendor {
  const haystack = `${baseUrl ?? ""} ${repoUrl ?? ""}`.toLowerCase();
  if (haystack.includes("gitlab")) return "gitlab";
  if (haystack.includes("gitea") || haystack.includes("forgejo")) return "gitea";
  if (haystack.includes("github")) return "github";

  const ports = [portOf(repoUrl), portOf(baseUrl ?? "")].filter((port): port is string => port !== null);
  if (ports.includes("3000") || ports.includes("3009")) return "gitea";

  return "github";
}
