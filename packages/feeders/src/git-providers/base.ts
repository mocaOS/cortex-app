/**
 * Shared types, credential hygiene and plain-language diagnostics for every
 * git forge Cortex speaks: GitHub, GitLab and Gitea.
 *
 * The module is deliberately dependency-free: every provider speaks the forge's
 * REST API with `fetch`, so a Tier 0 install gains the three forges without an
 * npm package, a native binding or a new env variable.
 *
 * Two invariants travel with this file:
 *   1. A least-privilege token that cannot read its own profile (`HTTP 403`)
 *      is still authenticated. `verify()` tolerates it; only `HTTP 401` fails.
 *   2. A token never reaches an error message. Every provider constructs its
 *      `GitForgeError` through `scrubGitToken` first.
 */

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

export type GitForgeVendor = "github" | "gitlab" | "gitea";

/** A repository the token can reach, normalised across the three forges. */
export interface GitRepoRef {
  owner: string;
  name: string;
  fullName: string;
  defaultBranch: string | null;
  isPrivate: boolean;
  webUrl: string | null;
  cloneUrl: string;
}

/** Outcome of a credential check. `valid` is true for least-privilege tokens. */
export interface VerifyResult {
  valid: boolean;
  login: string | null;
  message?: string;
}

/** One wiki page fetched through a forge REST API. */
export interface WikiPage {
  slug: string;
  title: string;
  content: string;
}

/** Completeness-aware wiki listing (pagination caps and failures defer retraction). */
export interface WikiPageListing {
  pages: WikiPage[] | null;
  complete: boolean;
  truncated?: boolean;
  failed?: boolean;
}

/** A forge failure translated into a title, a concrete fix and the raw text. */
export interface ExplainedGitError {
  title: string;
  fix: string;
  raw: string;
}

export interface GitForgeProviderOptions {
  token?: string;
  baseUrl?: string;
  timeoutMs?: number;
  /** When `false`, loopback/RFC1918/link-local base URLs are rejected (SSRF guard). */
  allowPrivate?: boolean;
  /** Default cancellation for every call; per-call signals win by combining. */
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

/**
 * The one provider surface the git connection store, the daemon routes and the
 * inspector share. Implementations are `stateless` beyond their options.
 *
 * Every network method accepts an optional `AbortSignal` so a stuck sync can
 * terminate lists, verifies, branch lookups and wiki fetches immediately. A
 * signal set in `GitForgeProviderOptions` applies to every call by default.
 */
export interface GitForgeProvider {
  readonly vendor: GitForgeVendor;
  readonly baseUrl: string;
  readonly apiRoot: string;
  verify(signal?: AbortSignal): Promise<VerifyResult>;
  listRepos(page?: number, signal?: AbortSignal): Promise<GitRepoRef[]>;
  defaultBranch(owner: string, name: string, signal?: AbortSignal): Promise<string | null>;
  listWikiPages(owner: string, name: string, signal?: AbortSignal): Promise<WikiPage[] | null>;
  /** Optional listing with explicit completeness for paginated providers. */
  listWikiPagesListing?(
    owner: string,
    name: string,
    signal?: AbortSignal,
  ): Promise<WikiPageListing>;
  wikiCloneUrl(repoUrl: string): string | null;
  cloneAuthHeader(): string | undefined;
  scrub(text: string): string;
}

/**
 * The message a least-privilege token earns when its profile read is denied.
 * Exported so the daemon, the CLI and the inspector say exactly the same thing.
 */
export const LEAST_PRIVILEGE_VERIFY_MESSAGE =
  "Token accepted (profile read not granted); repository access verified on connect.";

/** Default per-request deadline; no new env variable, per the env budget. */
export const DEFAULT_FORGE_TIMEOUT_MS = 20_000;

export interface GitForgeErrorOptions {
  vendor: GitForgeVendor;
  statusCode?: number;
  explained?: ExplainedGitError;
  cause?: unknown;
}

/** A provider failure that always carries a plain-language explanation. */
export class GitForgeError extends Error {
  readonly vendor: GitForgeVendor;
  readonly statusCode?: number;
  readonly explained: ExplainedGitError;

  constructor(message: string, options: GitForgeErrorOptions) {
    super(message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "GitForgeError";
    this.vendor = options.vendor;
    this.statusCode = options.statusCode;
    this.explained = options.explained ?? explainGitError(message, options.vendor);
  }
}

/** Parsed shape of a repository URL, subgroup depth preserved. */
export interface ParsedRepoNamespace {
  owner: string;
  name: string;
  fullPath: string;
}

/** Raw HTTP result of one provider request. */
export interface ForgeHttpResponse {
  url: string;
  method: string;
  status: number;
  ok: boolean;
  json: unknown;
  text: string;
  headers: Headers;
}

// ---------------------------------------------------------------------------
// Token scrubbing
// ---------------------------------------------------------------------------

function base64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

function addBase64Variants(into: Set<string>, value: string): void {
  const standard = base64(value);
  into.add(standard);
  const urlSafe = standard.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  into.add(urlSafe);
}

/**
 * Removes every representation a token can take on its way into a log line:
 * the raw PAT, the base64 forms used by git basic auth (`x-access-token:<t>`,
 * `oauth2:<t>`, `<t>:`, `:<t>`), `Authorization` headers and URL userinfo.
 */
export function scrubGitToken(text: string, token?: string): string {
  let out = String(text ?? "");

  if (typeof token === "string" && token.length > 0) {
    const encoded = new Set<string>();
    addBase64Variants(encoded, `x-access-token:${token}`);
    addBase64Variants(encoded, `oauth2:${token}`);
    addBase64Variants(encoded, `${token}:`);
    addBase64Variants(encoded, `:${token}`);

    for (const value of encoded) {
      if (value.length === 0) continue;
      out = out.split(value).join("***");
    }

    out = out.split(token).join("***");
    // URL-encoded copies of the raw token (e.g. when it appeared in a query).
    const encodedToken = encodeURIComponent(token);
    if (encodedToken !== token) out = out.split(encodedToken).join("***");

    // Scheme-prefixed forms without an Authorization prefix.
    out = out.replace(/\bx-access-token:[^\s@'"]+/gi, "x-access-token:***");
    out = out.replace(/\boauth2:[^\s@'"]+/gi, "oauth2:***");
  }

  // Authorization: Basic/Bearer/token <credential> → ***
  out = out.replace(/(authorization:\s*(?:basic|bearer|token)\s+)[^\s"',;]+/gi, "$1***");
  // Standalone bearer/basic/token schemes (never touches plain prose words).
  out = out.replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***");
  out = out.replace(/(\bbasic\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***");
  out = out.replace(/(\btoken\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1***");
  // Query-string credentials.
  out = out.replace(/([?&](?:access_)?token=)[^&\s]+/gi, "$1***");
  // https://user:pass@host/... → https://host/...
  out = out.replace(/(https?:\/\/)[^/@\s]+@/gi, "$1");

  return out;
}

// ---------------------------------------------------------------------------
// Base URL validation (SSRF guard)
// ---------------------------------------------------------------------------

const UNSAFE_BASE_URL_RE = /[\s;|&$`<>{}()\\'"^*!?#]/;

function stripBrackets(hostname: string): string {
  return hostname.replace(/^\[/, "").replace(/\]$/, "").toLowerCase();
}

/** True for RFC1918, loopback, unspecified and link-local IPv4 literals. */
function isPrivateIpv4(host: string): boolean {
  const match = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!match) return false;
  const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
  if (octets.some((octet) => octet > 255)) return false;
  const [a, b] = octets as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function ipv4FromHextets(hi: number, lo: number): string {
  return `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
}

/**
 * Parses an IPv6 literal (canonical or compressed, with an optional embedded
 * dotted-quad the WHATWG URL parser usually rewrites to hex) into eight
 * 16-bit groups. Returns null for anything that is not IPv6.
 */
function parseIpv6(value: string): number[] | null {
  const host = value.split("%")[0] ?? value;
  if (!host.includes(":")) return null;

  const parseGroups = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const pieces = part.split(":");
    const groups: number[] = [];
    for (let index = 0; index < pieces.length; index++) {
      const piece = pieces[index] as string;
      if (piece.length === 0) return null;
      if (piece.includes(".")) {
        if (index !== pieces.length - 1) return null;
        const dotted = piece.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
        if (!dotted) return null;
        const octets = [Number(dotted[1]), Number(dotted[2]), Number(dotted[3]), Number(dotted[4])];
        if (octets.some((octet) => octet > 255)) return null;
        groups.push(((octets[0] as number) << 8) | (octets[1] as number));
        groups.push(((octets[2] as number) << 8) | (octets[3] as number));
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(piece)) return null;
        groups.push(parseInt(piece, 16));
      }
    }
    return groups;
  };

  const halves = host.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseGroups(host);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseGroups(halves[0] as string);
  const right = parseGroups(halves[1] as string);
  if (!left || !right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 0) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function isPrivateIpv6(host: string): boolean {
  const groups = parseIpv6(host);
  if (!groups) return false;
  const [first] = groups as [number, ...number[]];

  if (groups.every((group) => group === 0)) return true; // ::
  if (groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1) return true; // ::1
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xffc0) === 0xfec0) return true; // site-local fec0::/10 (fec0..feff)
  if ((first & 0xfe00) === 0xfc00) return true; // unique-local fc00::/7

  // IPv4-mapped ::ffff:0:0/96, including the canonical hex form the URL class
  // produces for [::ffff:169.254.169.254] -> [::ffff:a9fe:a9fe].
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return isPrivateIpv4(ipv4FromHextets(groups[6] as number, groups[7] as number));
  }
  // IPv4-compatible ::/96 (:: and ::1 are handled above), e.g. [::127.0.0.1]
  // canonicalises to [::7f00:1].
  if (groups.slice(0, 6).every((group) => group === 0)) {
    return isPrivateIpv4(ipv4FromHextets(groups[6] as number, groups[7] as number));
  }

  return false;
}

function isPrivateHost(hostname: string): boolean {
  const host = stripBrackets(hostname);
  if (host.length === 0) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host.includes(":")) return isPrivateIpv6(host);
  return isPrivateIpv4(host);
}

/**
 * Accepts an `https://` or `http://` forge origin (plain `http://` keeps
 * self-hosted LAN forges usable) and rejects shells/URLs that could trick a
 * clone or a REST call. When `allowPrivate === false`, loopback, RFC1918 and
 * link-local hosts are rejected too; the default allows them because a LAN
 * forge is an explicit operator choice.
 */
export function validateForgeBaseUrl(url: string, allowPrivate?: boolean): URL {
  const raw = String(url ?? "").trim();
  if (raw.length === 0) throw new Error("Forge base URL is required");
  if (raw !== String(url ?? "")) throw new Error("Forge base URL must not contain leading or trailing whitespace");
  if (raw.includes("\0")) throw new Error("Forge base URL must not contain NUL bytes");
  if (UNSAFE_BASE_URL_RE.test(raw)) {
    throw new Error("Forge base URL contains whitespace or shell metacharacters");
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Forge base URL is not a valid URL");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("Forge base URL must use http:// or https://");
  }
  if (parsed.hostname.length === 0) throw new Error("Forge base URL must include a host");
  if (allowPrivate === false && isPrivateHost(parsed.hostname)) {
    throw new Error("Forge base URL points at a private or loopback host");
  }

  return parsed;
}

// ---------------------------------------------------------------------------
// Repository URL parsing
// ---------------------------------------------------------------------------

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function trimSlashes(value: string): string {
  return value.replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Extracts `owner`, `name` and the full namespace path from a repository URL.
 *
 * GitLab subgroups are preserved (`acme/platform/core` → owner
 * `acme/platform`, name `core`) and a `baseUrl` mounted under a subpath is
 * stripped first (`https://host/gitlab/acme/repo.git` with baseUrl
 * `https://host/gitlab` → owner `acme`, name `repo`).
 */
export function parseRepoNamespace(repoUrl: string, baseUrl?: string): ParsedRepoNamespace {
  const trimmed = String(repoUrl ?? "").trim();
  let host = "";
  let path = "";

  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      host = parsed.host.toLowerCase();
      path = parsed.pathname;
    } catch {
      path = trimmed.replace(/^https?:\/\/[^/]+/i, "");
    }
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    path = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
  } else {
    const scp = trimmed.match(/^[^@\s]+@[^:\s]+:(.+)$/);
    path = scp?.[1] ?? trimmed;
  }

  path = (path.split(/[?#]/)[0] ?? path).replace(/\/+$/, "").replace(/\.git$/i, "");
  // GitLab project ids are frequently written with encoded separators
  // (`acme%2Fplatform%2Fcore`); decode them before segment splitting so the
  // subgroup depth survives.
  path = path.replace(/%2f/gi, "/");
  path = trimSlashes(path);

  if (typeof baseUrl === "string" && /^https?:\/\//i.test(baseUrl.trim())) {
    try {
      const base = new URL(baseUrl.trim());
      const baseHost = base.host.toLowerCase();
      const basePath = trimSlashes(base.pathname);
      if (basePath.length > 0 && (host.length === 0 || host === baseHost)) {
        if (path === basePath) path = "";
        else if (path.startsWith(`${basePath}/`)) path = path.slice(basePath.length + 1);
      }
    } catch {
      // An unparsable baseUrl is not fatal here; callers validate it first.
    }
  }

  const segments = path
    .split("/")
    .map((segment) => safeDecode(segment))
    .filter((segment) => segment.length > 0);

  if (segments.length === 0) return { owner: "", name: "", fullPath: "" };
  const name = segments[segments.length - 1] as string;
  const owner = segments.slice(0, -1).join("/");
  return { owner, name, fullPath: segments.join("/") };
}

// ---------------------------------------------------------------------------
// Plain-language error translation
// ---------------------------------------------------------------------------

function vendorLabel(vendor: GitForgeVendor): string {
  if (vendor === "gitlab") return "GitLab";
  if (vendor === "gitea") return "Gitea";
  return "GitHub";
}

function vendorFromText(text: string): GitForgeVendor {
  const lower = text.toLowerCase();
  if (lower.includes("gitlab")) return "gitlab";
  if (lower.includes("gitea") || lower.includes("forgejo")) return "gitea";
  return "github";
}

function extractScopeList(text: string): string | null {
  const explicit = text.match(/scopes?\s*[:=]\s*([^\n]+)/i);
  if (explicit?.[1]) return explicit[1].trim();
  const bracket = text.match(/\[([^\]]*(?:read_api|read_repository|read_user|api|write_)[^\]]*)\]/i);
  return bracket?.[1]?.trim() ?? null;
}

function extractPermission(text: string): string | null {
  const bracket = text.match(/\[([^\]]+)\]/);
  return bracket?.[1]?.trim() ?? null;
}

/**
 * Turns raw forge/git diagnostics into a title, a concrete fix and the raw
 * text. Every branch is vendor-aware and never suggests a wider-than-needed
 * scope: Cortex reads repositories, projects and wikis, nothing else.
 */
export function explainGitError(raw: string, vendor?: GitForgeVendor): ExplainedGitError {
  const text = String(raw ?? "");
  const lower = text.toLowerCase();
  const detected = vendor ?? vendorFromText(text);

  // 1. GitLab fine-grained tokens (GitLab 17.8+).
  if (/insufficient[_ ]granular[_ ]scope/i.test(text)) {
    const permission = extractPermission(text);
    if (permission && /user[:\s]*read/i.test(permission)) {
      return {
        title: "Token lacks only User: Read (which Cortex does not need)",
        fix:
          "Cortex verifies tokens in least-privilege mode and never requires User: Read. " +
          "Keep the fine-grained token as it is; repository access is verified when you connect.",
        raw: text,
      };
    }
    return {
      title: permission ? `Fine-grained token is missing ${permission}` : "Fine-grained token is missing a scope",
      fix:
        "Grant Code: Download, Project: Read and Repository: Read (plus Wiki: Read if you enable wiki sync). " +
        "User: Read is not needed by Cortex.",
      raw: text,
    };
  }

  // 2. Classic GitLab scopes.
  if (/insufficient_scope/i.test(text)) {
    const scopes = extractScopeList(text);
    return {
      title: "GitLab token is missing a scope",
      fix:
        "Create a token with at least read_api + read_repository. read_api covers project and wiki metadata, " +
        `read_repository covers git clone/fetch.${scopes ? ` Token currently grants: ${scopes}.` : ""}`,
      raw: text,
    };
  }

  // 3. Gitea scopes.
  if (/required scope/i.test(text) || /token does not have/i.test(text)) {
    const detail = text.match(/(?:required scopes?|token does not have)[^.\n]*/i)?.[0]?.trim();
    return {
      title: "Gitea token is missing a scope",
      fix:
        "Edit the token in Gitea and grant Repository: Read. Wiki sync uses the same repository read scope." +
        (detail ? ` Upstream detail: ${detail}.` : ""),
      raw: text,
    };
  }

  // 4. GitHub fine-grained tokens.
  if (/resource not accessible by (?:personal|integration) access token/i.test(text)) {
    return {
      title: "GitHub token lacks repository access",
      fix:
        "Grant Contents: Read-only and Metadata: Read-only on the repository. " +
        "GitHub wiki sync additionally needs a classic token with the repo scope, because the wiki is a separate repository.",
      raw: text,
    };
  }

  // 5. Rejected/expired credentials.
  if (
    /\b401\b/.test(text) ||
    /bad credentials/i.test(text) ||
    /invalid_token/i.test(text) ||
    /token is expired/i.test(text) ||
    /unauthorized/i.test(text)
  ) {
    return {
      title: "Access token was rejected or has expired",
      fix:
        "Create a new token on the same forge instance with the minimum read scopes, paste it again and retry. " +
        "Check the expiry date and that the token belongs to the user you expect.",
      raw: text,
    };
  }

  // 6. Missing repositories masked as 404 (never a 403 on GitLab/GitHub/Gitea).
  if (/\b404\b/.test(text) && /\/projects\//i.test(text)) {
    return {
      title: "GitLab project not found (or hidden from this token)",
      fix:
        "Check the project path including every subgroup, e.g. group/subgroup/project. " +
        "GitLab answers 404 instead of 403 for private projects the token cannot see, " +
        "so also confirm Project: Read / read_api on this project.",
      raw: text,
    };
  }
  if (/\b404\b/.test(text) && /\/repos\//i.test(text)) {
    return {
      title: "Repository not found (or hidden from this token)",
      fix:
        "Check the owner/repository spelling and the instance URL. " +
        "GitHub and Gitea answer 404 instead of 403 for private repositories the token cannot access, " +
        "so verify the token's repository read access.",
      raw: text,
    };
  }

  // 7. Clone/fetch credentials, including raw git stderr without a
  //    "git clone failed:" prefix ("remote: HTTP Basic: Access denied",
  //    "fatal: could not read Username ... terminal prompts disabled").
  {
    const gitAuthFailure =
      /(authentication failed|could not read username|could not read password|terminal prompts disabled|http basic: access denied)/i.test(
        text,
      );
    const cloneMentioned = /\bgit\s+(?:clone|fetch|ls-remote|pull)\b/i.test(text);
    const accessFailure = /access denied|repository not found/i.test(text) || /\b401\b|\b403\b/.test(text);
    if ((cloneMentioned || gitAuthFailure) && (gitAuthFailure || accessFailure)) {
      const cloneScope =
        detected === "gitlab"
          ? "read_repository (plus read_api for REST) and the oauth2:<token> clone user"
          : detected === "gitea"
            ? "Repository: Read and the Authorization: token <pat> header for REST and git"
            : "Contents: Read (classic repo scope) and the x-access-token:<pat> clone user";
      return {
        title: `${vendorLabel(detected)} rejected the git clone credential`,
        fix:
          `Confirm the token can read this repository and grant ${cloneScope}. ` +
          "Non-interactive clones cannot prompt for a username or password.",
        raw: text,
      };
    }
  }

  // 8. Transport, SSRF and server failures.
  if (
    /request blocked|request failed|econnrefused|enotfound|etimedout|eai_again|econnreset|socket hang up|certificate|tls|ssl|unreachable|ssrf|bad gateway|\b50[234]\b/i.test(
      lower,
    )
  ) {
    return {
      title: "Forge server is unreachable",
      fix:
        "Check the instance URL (baseUrl) and that the server is running and reachable from this machine. " +
        "Plain http:// LAN forges must be allowed (allowPrivate), self-signed TLS certificates must be trusted, " +
        "and a proxy or firewall may be blocking the request.",
      raw: text,
    };
  }

  // 9. Generic 404 and everything else.
  if (/\b404\b/.test(text) || /not found/i.test(text)) {
    return {
      title: "Git forge resource not found",
      fix: "Check the repository namespace, the branch and the instance URL, then retry.",
      raw: text,
    };
  }

  return {
    title: "Git forge request failed",
    fix:
      "Check the instance URL, the token's read scopes and the network connection, then retry. " +
      "The raw response below has the upstream detail.",
    raw: text,
  };
}

// ---------------------------------------------------------------------------
// Base provider
// ---------------------------------------------------------------------------

function truncate(value: string, max = 400): string {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function trimTrailingSlash(value: string): string {
  return value.replace(/\/+$/, "");
}

/** Narrowing helpers the vendor providers share when mapping JSON. */
export function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/** Array of JSON objects, ignoring anything else a forge might return. */
export function asRepoArray(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const out: Record<string, unknown>[] = [];
  for (const entry of value) {
    const record = asRecord(entry);
    if (record) out.push(record);
  }
  return out;
}

/** Builds a complete `GitRepoRef`, defaulting the optional metadata. */
export function buildGitRepoRef(input: {
  owner: string;
  name: string;
  fullName?: string;
  defaultBranch?: string | null;
  isPrivate?: boolean;
  webUrl?: string | null;
  cloneUrl: string;
}): GitRepoRef {
  const fullName =
    input.fullName && input.fullName.length > 0
      ? input.fullName
      : input.owner && input.name
        ? `${input.owner}/${input.name}`
        : input.name;
  return {
    owner: input.owner,
    name: input.name,
    fullName,
    defaultBranch: input.defaultBranch ?? null,
    isPrivate: input.isPrivate ?? false,
    webUrl: input.webUrl ?? null,
    cloneUrl: input.cloneUrl,
  };
}

function describeFetchFailure(error: unknown): string {
  if (error instanceof Error) {
    const cause = (error as { cause?: unknown }).cause;
    const causeMessage = cause instanceof Error ? `: ${cause.message}` : "";
    return `${error.message}${causeMessage}`;
  }
  return String(error);
}

/**
 * Fuses the timeout signal with every caller signal. `AbortSignal.any` is used
 * where the runtime has it; the manual fallback keeps older Bun/Node versions
 * abortable without a dependency.
 */
function combineAbortSignals(signals: Array<AbortSignal | null | undefined>): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const live = signals.filter((signal): signal is AbortSignal => signal !== null && signal !== undefined);
  if (live.length === 0) return { signal: new AbortController().signal, cleanup: () => {} };
  if (live.length === 1) return { signal: live[0] as AbortSignal, cleanup: () => {} };

  const anyFn = (AbortSignal as unknown as { any?: (values: AbortSignal[]) => AbortSignal }).any;
  if (typeof anyFn === "function") {
    return { signal: anyFn.call(AbortSignal, live), cleanup: () => {} };
  }

  const controller = new AbortController();
  const listeners: Array<{ signal: AbortSignal; listener: () => void }> = [];
  for (const signal of live) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    const listener = () => controller.abort();
    signal.addEventListener("abort", listener, { once: true });
    listeners.push({ signal, listener });
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      for (const entry of listeners) entry.signal.removeEventListener("abort", entry.listener);
    },
  };
}

/**
 * Shared request/verify machinery. Concrete providers supply their default
 * origin, API root and auth header shapes; this class owns timeouts, JSON
 * decoding, tolerant `verify()` and scrubbed failures.
 */
export abstract class BaseGitForgeProvider implements GitForgeProvider {
  readonly vendor: GitForgeVendor;
  readonly baseUrl: string;
  readonly apiRoot: string;

  protected readonly token?: string;
  protected readonly timeoutMs: number;
  protected readonly allowPrivate: boolean;
  protected readonly fetchImpl: typeof fetch;
  protected readonly defaultSignal?: AbortSignal;

  protected constructor(
    vendor: GitForgeVendor,
    baseUrl: string,
    apiRoot: string,
    options: GitForgeProviderOptions = {},
  ) {
    this.vendor = vendor;
    this.baseUrl = trimTrailingSlash(baseUrl);
    this.apiRoot = trimTrailingSlash(apiRoot);
    this.token = typeof options.token === "string" && options.token.length > 0 ? options.token : undefined;
    const timeout = options.timeoutMs;
    this.timeoutMs =
      typeof timeout === "number" && Number.isFinite(timeout) && timeout > 0 ? timeout : DEFAULT_FORGE_TIMEOUT_MS;
    this.allowPrivate = options.allowPrivate !== false;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.defaultSignal = options.signal;
  }

  protected get label(): string {
    return vendorLabel(this.vendor);
  }

  /** Per-vendor REST headers; subclasses add their auth scheme. */
  protected abstract restHeaders(): Record<string, string>;

  /**
   * One REST request. Transport failures become `GitForgeError`s; HTTP status
   * handling is left to the caller so `verify()` can tolerate a least-privilege
   * `403`.
   *
   * Cancellation combines the per-call timeout with `options.signal`,
   * `init.signal` and the caller signal, so an aborted sync stops the request
   * at the socket rather than after the response.
   */
  async _requestJson(
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<ForgeHttpResponse> {
    const method = (init.method ?? "GET").toUpperCase();
    const url = /^https?:\/\//i.test(path) ? path : `${this.apiRoot}${path.startsWith("/") ? path : `/${path}`}`;
    if (this.isAborted(signal) || this.isAborted(init.signal ?? null)) {
      throw this.abortError(method, path);
    }
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, this.timeoutMs);
    const combined = combineAbortSignals([controller.signal, this.defaultSignal, init.signal ?? null, signal ?? null]);

    try {
      const headers = new Headers(this.restHeaders());
      if (init.headers) {
        new Headers(init.headers).forEach((value, key) => {
          headers.set(key, value);
        });
      }
      const response = await this.fetchImpl(url, {
        ...init,
        method,
        headers,
        signal: combined.signal,
      });
      const text = await response.text();
      let json: unknown = null;
      if (text.trim().length > 0) {
        try {
          json = JSON.parse(text);
        } catch {
          json = null;
        }
      }
      return {
        url,
        method,
        status: response.status,
        ok: response.ok,
        json,
        text,
        headers: response.headers,
      };
    } catch (error) {
      if (!timedOut && (this.isAborted(signal) || this.isAborted(init.signal ?? null))) {
        throw this.abortError(method, path);
      }
      const detail = timedOut ? `request timed out after ${this.timeoutMs} ms` : `request failed: ${describeFetchFailure(error)}`;
      const message = this.scrub(`${this.label} ${method} ${url} ${detail}`);
      throw new GitForgeError(message, {
        vendor: this.vendor,
        cause: error,
        explained: explainGitError(message, this.vendor),
      });
    } finally {
      clearTimeout(timer);
      combined.cleanup();
    }
  }

  /** True when either the per-call signal or the provider default is aborted. */
  protected isAborted(signal?: AbortSignal | null): boolean {
    return signal?.aborted === true || this.defaultSignal?.aborted === true;
  }

  /** Cancellation is not a network failure; name it explicitly. */
  protected abortError(method: string, path: string): GitForgeError {
    const message = this.scrub(`${this.label} ${method.toUpperCase()} ${path} aborted by the caller`);
    return new GitForgeError(message, {
      vendor: this.vendor,
      explained: {
        title: "Git sync was aborted",
        fix: "The sync was aborted; start it again when ready.",
        raw: message,
      },
    });
  }

  /** Cooperative abort checkpoint for multi-request loops (Gitea wikis). */
  protected assertActive(method: string, path: string, signal?: AbortSignal): void {
    if (this.isAborted(signal)) throw this.abortError(method, path);
  }

  /** Builds a scrubbed `GitForgeError` for a non-2xx response. */
  protected errorFromResponse(method: string, path: string, response: ForgeHttpResponse): GitForgeError {
    const snippet = truncate(response.text);
    const message = this.scrub(
      `${this.label} ${method.toUpperCase()} ${path} failed: HTTP ${response.status}${snippet ? ` ${snippet}` : ""}`,
    );
    return new GitForgeError(message, {
      vendor: this.vendor,
      statusCode: response.status,
      explained: explainGitError(message, this.vendor),
    });
  }

  /** Throws on any non-2xx response, returning the decoded JSON otherwise. */
  protected async requestJsonOrThrow(
    path: string,
    init: RequestInit = {},
    signal?: AbortSignal,
  ): Promise<unknown> {
    const response = await this._requestJson(path, init, signal);
    if (response.status >= 200 && response.status < 300) return response.json;
    throw this.errorFromResponse(response.method, path, response);
  }

  /**
   * `GET /user` with least-privilege tolerance:
   *   200 → valid, login from `loginKey`
   *   403 → valid without a login (the token authenticated but cannot read it)
   *   anything else (notably 401) → scrubbed `GitForgeError`
   */
  protected async verifyIdentity(path: string, loginKey: string, signal?: AbortSignal): Promise<VerifyResult> {
    const response = await this._requestJson(path, {}, signal);
    if (response.status >= 200 && response.status < 300) {
      const record = asRecord(response.json);
      const login = record ? asString(record[loginKey]) : null;
      return { valid: true, login };
    }
    if (response.status === 403) {
      return { valid: true, login: null, message: LEAST_PRIVILEGE_VERIFY_MESSAGE };
    }
    throw this.errorFromResponse("GET", path, response);
  }

  abstract verify(signal?: AbortSignal): Promise<VerifyResult>;
  abstract listRepos(page?: number, signal?: AbortSignal): Promise<GitRepoRef[]>;
  abstract defaultBranch(owner: string, name: string, signal?: AbortSignal): Promise<string | null>;

  /** GitHub overrides this with its `<repo>.wiki.git` clone URL. */
  listWikiPages(_owner: string, _name: string, _signal?: AbortSignal): Promise<WikiPage[] | null> {
    return Promise.resolve(null);
  }

  wikiCloneUrl(_repoUrl: string): string | null {
    return null;
  }

  cloneAuthHeader(): string | undefined {
    if (!this.token) return undefined;
    return `Authorization: Basic ${Buffer.from(`${this.token}:`, "utf8").toString("base64")}`;
  }

  scrub(text: string): string {
    return scrubGitToken(text, this.token);
  }
}
