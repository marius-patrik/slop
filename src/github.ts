// Public GitHub repository opening: parse a repo reference, download its
// zip archive from codeload.github.com, and strip the archive's root folder
// from extracted entries. Public repos only — no auth token is accepted or
// sent, and credentials embedded in a URL are rejected outright.
//
// Accepted inputs (parseGitHubRepo):
//   https://github.com/owner/repo(.git)?(/tree/<ref>(/<subdir>)?)?
//   git@github.com:owner/repo(.git)?
//   owner/repo
//   https://codeload.github.com/owner/repo/zip/HEAD
//   https://codeload.github.com/owner/repo/zip/refs/heads/<ref>
//   https://codeload.github.com/owner/repo/zip/refs/tags/<ref>
//   https://codeload.github.com/owner/repo/zip/<ref>
//
// Note on /tree/: a ref may itself contain slashes, which is ambiguous with
// a subdir, so the first segment after /tree/ is the ref and the remainder
// (if any) is the subdir. Pass opts.ref to fetchGitHubRepo to override.

export type ParsedGitHubRepo = {
  owner: string;
  repo: string;
  /** Branch/tag name, "HEAD", or a full "refs/heads/…" / "refs/tags/…" ref. */
  ref?: string;
  /** Path inside the repo, without leading/trailing slash. */
  subdir?: string;
};

export type FetchGitHubRepoOptions = {
  /** Overrides any ref parsed from the input. */
  ref?: string;
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Download size cap in bytes. Defaults to 100 MiB. */
  maxBytes?: number;
};

export type FetchedGitHubRepo = {
  owner: string;
  repo: string;
  /** Ref actually requested; "HEAD" when the default branch was used. */
  ref: string;
  subdir?: string;
  /** Raw zip archive bytes. */
  zip: Uint8Array;
  /** Codeload URL the archive was downloaded from. */
  url: string;
};

export type RepoEntry<T> = {
  path: string;
  content: T;
};

export type GitHubRepoErrorCode =
  | "invalid-input"
  | "not-found"
  | "rate-limited"
  | "too-large"
  | "http-error"
  | "network-error";

export class GitHubRepoError extends Error {
  readonly code: GitHubRepoErrorCode;
  readonly status?: number;

  constructor(code: GitHubRepoErrorCode, message: string, status?: number) {
    super(message);
    this.name = "GitHubRepoError";
    this.code = code;
    if (status !== undefined) this.status = status;
  }
}

export const GITHUB_DEFAULT_MAX_BYTES = 100 * 1024 * 1024;

// GitHub usernames/orgs: alphanumeric or single hyphens, never leading,
// trailing, or consecutive hyphens, at most 39 characters.
const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/;
// Repo names: alphanumeric plus ".", "_", "-", at most 100 characters.
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

function invalid(message: string): GitHubRepoError {
  return new GitHubRepoError("invalid-input", message);
}

function validateOwner(owner: string): string {
  if (!OWNER_RE.test(owner)) {
    throw invalid(`Invalid GitHub owner: ${JSON.stringify(owner)}`);
  }
  return owner;
}

function validateRepo(raw: string): string {
  const repo = raw.endsWith(".git") ? raw.slice(0, -".git".length) : raw;
  if (!REPO_RE.test(repo) || repo === "." || repo === "..") {
    throw invalid(`Invalid GitHub repo: ${JSON.stringify(raw)}`);
  }
  return repo;
}

function validateRef(ref: string): string {
  const bad =
    ref.length === 0 ||
    ref === "@" ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.startsWith(".") ||
    ref.endsWith(".") ||
    ref.endsWith(".lock") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("@{") ||
    /[\s~^:?*[\\\u0000-\u001f\u007f]/.test(ref);
  if (bad) throw invalid(`Invalid GitHub ref: ${JSON.stringify(ref)}`);
  return ref;
}

function validateSubdir(raw: string): string {
  const subdir = raw.replace(/^\/+|\/+$/g, "");
  if (subdir.length === 0) {
    throw invalid(`Invalid GitHub subdir: ${JSON.stringify(raw)}`);
  }
  for (const segment of subdir.split("/")) {
    if (segment === "" || segment === "." || segment === ".." || segment.includes("\\")) {
      throw invalid(`Invalid GitHub subdir: ${JSON.stringify(raw)}`);
    }
  }
  return subdir;
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw invalid(`Malformed percent-encoding in GitHub URL segment: ${JSON.stringify(segment)}`);
  }
}

/** Split a URL pathname into decoded, non-empty segments (trailing slash ok). */
function pathSegments(url: URL): string[] {
  const raw = url.pathname.split("/").filter((s) => s.length > 0);
  return raw.map(decodeSegment);
}

function parseHttpsUrl(input: string): ParsedGitHubRepo {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw invalid(`Not a valid GitHub repo reference: ${JSON.stringify(input)}`);
  }
  if (url.protocol !== "https:") {
    throw invalid(`Only https:// GitHub URLs are accepted: ${JSON.stringify(input)}`);
  }
  if (url.username || url.password) {
    throw invalid("GitHub URLs with embedded credentials are not accepted (public repos only)");
  }
  if (url.port) {
    throw invalid(`GitHub URLs with an explicit port are not accepted: ${JSON.stringify(input)}`);
  }
  if (url.search || url.hash) {
    throw invalid(`GitHub URLs with a query string or fragment are not accepted: ${JSON.stringify(input)}`);
  }

  const segments = pathSegments(url);

  if (url.hostname === "github.com") {
    // /owner/repo(.git)?(/tree/<ref>(/<subdir>)?)?
    if (segments.length < 2) {
      throw invalid(`Expected https://github.com/<owner>/<repo>: ${JSON.stringify(input)}`);
    }
    const owner = validateOwner(segments[0]!);
    const repo = validateRepo(segments[1]!);
    if (segments.length === 2) return { owner, repo };
    if (segments[2] !== "tree" || segments.length < 4) {
      throw invalid(
        `Unsupported GitHub URL path (expected /tree/<ref>[/<subdir>]): ${JSON.stringify(input)}`,
      );
    }
    const ref = validateRef(segments[3]!);
    if (segments.length === 4) return { owner, repo, ref };
    const subdir = validateSubdir(segments.slice(4).join("/"));
    return { owner, repo, ref, subdir };
  }

  if (url.hostname === "codeload.github.com") {
    // /owner/repo/zip/(HEAD | refs/heads/<ref> | refs/tags/<ref> | <ref>)
    if (segments.length < 4 || segments[2] !== "zip") {
      throw invalid(
        `Expected https://codeload.github.com/<owner>/<repo>/zip/<ref>: ${JSON.stringify(input)}`,
      );
    }
    const owner = validateOwner(segments[0]!);
    const repo = validateRepo(segments[1]!);
    const rest = segments.slice(3);
    if (rest.length === 1 && rest[0] === "HEAD") return { owner, repo, ref: "HEAD" };
    if (rest[0] === "refs" && (rest[1] === "heads" || rest[1] === "tags")) {
      if (rest.length < 3) {
        throw invalid(`Codeload URL is missing a ref: ${JSON.stringify(input)}`);
      }
      // Keep tags distinguishable from branches for the download URL;
      // a branch is returned as its plain name.
      const name = validateRef(rest.slice(2).join("/"));
      return { owner, repo, ref: rest[1] === "tags" ? `refs/tags/${name}` : name };
    }
    return { owner, repo, ref: validateRef(rest.join("/")) };
  }

  throw invalid(
    `Unsupported host ${JSON.stringify(url.hostname)} (expected github.com or codeload.github.com)`,
  );
}

export function parseGitHubRepo(input: string): ParsedGitHubRepo {
  if (typeof input !== "string") {
    throw invalid(`GitHub repo reference must be a string, got ${typeof input}`);
  }
  const trimmed = input.trim();
  if (trimmed.length === 0) throw invalid("Empty GitHub repo reference");
  if (/\s/.test(trimmed)) {
    throw invalid(`GitHub repo reference contains whitespace: ${JSON.stringify(input)}`);
  }

  // SCP-like SSH syntax: git@github.com:owner/repo(.git)?
  if (trimmed.includes("@") && !trimmed.includes("://")) {
    const match = /^git@github\.com:([^/]+)\/([^/]+?)\/?$/.exec(trimmed);
    if (!match) {
      throw invalid(
        `Unsupported SSH GitHub reference (expected git@github.com:<owner>/<repo>): ${JSON.stringify(input)}`,
      );
    }
    return { owner: validateOwner(match[1]!), repo: validateRepo(match[2]!) };
  }

  if (trimmed.includes("://")) return parseHttpsUrl(trimmed);

  // Shorthand: owner/repo(.git)?
  const parts = trimmed.split("/");
  if (parts.length !== 2) {
    throw invalid(
      `Expected <owner>/<repo>, a github.com URL, or git@github.com:<owner>/<repo>: ${JSON.stringify(input)}`,
    );
  }
  return { owner: validateOwner(parts[0]!), repo: validateRepo(parts[1]!) };
}

function encodeRefPath(ref: string): string {
  return ref.split("/").map(encodeURIComponent).join("/");
}

function codeloadUrl(owner: string, repo: string, ref: string): string {
  const base = `https://codeload.github.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/zip`;
  if (ref === "HEAD") return `${base}/HEAD`;
  if (ref.startsWith("refs/heads/") || ref.startsWith("refs/tags/")) {
    return `${base}/${encodeRefPath(ref)}`;
  }
  return `${base}/refs/heads/${encodeRefPath(ref)}`;
}

function headerValue(response: Response, name: string): string | null {
  try {
    return response.headers?.get?.(name) ?? null;
  } catch {
    return null;
  }
}

async function readBodyCapped(response: Response, maxBytes: number, label: string): Promise<Uint8Array> {
  const tooLarge = () =>
    new GitHubRepoError(
      "too-large",
      `GitHub archive for ${label} exceeds the ${maxBytes}-byte limit`,
    );

  const contentLength = headerValue(response, "content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Best effort; the size error below is what matters.
      }
      throw tooLarge();
    }
  }

  const reader = response.body?.getReader?.();
  if (!reader) {
    const buffer = new Uint8Array(await response.arrayBuffer());
    if (buffer.byteLength > maxBytes) throw tooLarge();
    return buffer;
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      try {
        await reader.cancel();
      } catch {
        // Best effort; the size error below is what matters.
      }
      throw tooLarge();
    }
    chunks.push(value);
  }
  const zip = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    zip.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return zip;
}

/**
 * Download a public GitHub repo as a zip archive from codeload.github.com.
 * With no ref (in the input or opts), the default branch is fetched via
 * /zip/HEAD and reported as ref "HEAD". No credentials are ever sent.
 */
export async function fetchGitHubRepo(
  input: string | ParsedGitHubRepo,
  opts: FetchGitHubRepoOptions = {},
): Promise<FetchedGitHubRepo> {
  const parsed = typeof input === "string" ? parseGitHubRepo(input) : input;
  const owner = validateOwner(parsed.owner);
  const repo = validateRepo(parsed.repo);
  const ref = validateRef(opts.ref ?? parsed.ref ?? "HEAD");
  const subdir = parsed.subdir !== undefined ? validateSubdir(parsed.subdir) : undefined;

  const maxBytes = opts.maxBytes ?? GITHUB_DEFAULT_MAX_BYTES;
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw invalid(`maxBytes must be a positive number, got ${maxBytes}`);
  }
  const fetchImpl = opts.fetchImpl ?? fetch;
  const url = codeloadUrl(owner, repo, ref);
  const label = `${owner}/${repo}@${ref}`;

  let response: Response;
  try {
    response = await fetchImpl(url, {
      redirect: "follow",
      credentials: "omit",
      headers: { accept: "application/zip" },
    });
  } catch (cause) {
    throw new GitHubRepoError(
      "network-error",
      `Failed to download ${label} from ${url}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }

  if (!response.ok) {
    const status = response.status;
    if (status === 404) {
      throw new GitHubRepoError(
        "not-found",
        `GitHub repository not found (or private): ${label}`,
        status,
      );
    }
    if (status === 403 || status === 429) {
      const retryAfter = headerValue(response, "retry-after");
      throw new GitHubRepoError(
        "rate-limited",
        `GitHub rate limit or forbidden (HTTP ${status}) downloading ${label}` +
          (retryAfter ? `; retry after ${retryAfter}` : ""),
        status,
      );
    }
    throw new GitHubRepoError(
      "http-error",
      `GitHub download failed for ${label}: HTTP ${status}${response.statusText ? ` ${response.statusText}` : ""}`,
      status,
    );
  }

  const zip = await readBodyCapped(response, maxBytes, label);
  if (zip.byteLength === 0) {
    throw new GitHubRepoError("http-error", `GitHub returned an empty archive for ${label}`, response.status);
  }
  return {
    owner,
    repo,
    ref,
    ...(subdir !== undefined ? { subdir } : {}),
    zip,
    url,
  };
}

/**
 * Strip the single top-level folder (e.g. "repo-main/") that GitHub puts
 * around every entry in a repo zip. If entries do not all share one top
 * folder, paths are returned unchanged. With `subdir`, only entries under
 * that directory are kept and the subdir prefix is stripped too.
 * Input entries are not mutated; content values are passed through as-is.
 */
export function stripRepoRoot<T>(
  entries: readonly RepoEntry<T>[],
  subdir?: string,
): RepoEntry<T>[] {
  const wantedSubdir = subdir !== undefined ? validateSubdir(subdir) : undefined;

  const normalized = entries.map((entry) => {
    const path = entry.path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
    if (path.split("/").includes("..")) {
      throw invalid(`Repo entry path contains "..": ${JSON.stringify(entry.path)}`);
    }
    return { path, content: entry.content };
  });

  // The root folder is stripped only when every entry lives inside the
  // same top folder (a root-level file means there is no wrapper folder).
  let root: string | null = null;
  if (normalized.length > 0) {
    const first = normalized[0]!.path;
    const slash = first.indexOf("/");
    if (slash > 0) {
      const candidate = first.slice(0, slash);
      const allInside = normalized.every(
        (e) => e.path.startsWith(`${candidate}/`) || e.path === `${candidate}/`,
      );
      if (allInside) root = candidate;
    }
  }

  const out: RepoEntry<T>[] = [];
  for (const entry of normalized) {
    let path = root !== null ? entry.path.slice(root.length + 1) : entry.path;
    if (path.length === 0) continue; // the root folder entry itself
    if (wantedSubdir !== undefined) {
      if (!path.startsWith(`${wantedSubdir}/`)) continue;
      path = path.slice(wantedSubdir.length + 1);
      if (path.length === 0) continue;
    }
    out.push({ path, content: entry.content });
  }
  return out;
}
