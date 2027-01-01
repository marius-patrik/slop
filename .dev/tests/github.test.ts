// Public GitHub repo opening: parsing, codeload download (mocked fetch,
// no real network), and archive root stripping.
// Run: bun test tests/github.test.ts
import { describe, expect, test } from "bun:test";
import {
  GITHUB_DEFAULT_MAX_BYTES,
  GitHubRepoError,
  fetchGitHubRepo,
  parseGitHubRepo,
  stripRepoRoot,
} from "../../packages/kernel/src/github";

describe("parseGitHubRepo: accepted forms", () => {
  test("https URL, with and without .git / trailing slash", () => {
    expect(parseGitHubRepo("https://github.com/marius-patrik/slop")).toEqual({
      owner: "marius-patrik",
      repo: "slop",
    });
    expect(parseGitHubRepo("https://github.com/marius-patrik/slop.git")).toEqual({
      owner: "marius-patrik",
      repo: "slop",
    });
    expect(parseGitHubRepo("https://github.com/marius-patrik/slop/")).toEqual({
      owner: "marius-patrik",
      repo: "slop",
    });
    expect(parseGitHubRepo("  https://github.com/o/r  ")).toEqual({ owner: "o", repo: "r" });
  });

  test("https URL with /tree/<ref> and /tree/<ref>/<subdir>", () => {
    expect(parseGitHubRepo("https://github.com/o/r/tree/main")).toEqual({
      owner: "o",
      repo: "r",
      ref: "main",
    });
    expect(parseGitHubRepo("https://github.com/o/r/tree/v1.2.3/src/deep")).toEqual({
      owner: "o",
      repo: "r",
      ref: "v1.2.3",
      subdir: "src/deep",
    });
  });

  test("scp-like SSH form", () => {
    expect(parseGitHubRepo("git@github.com:o/r.git")).toEqual({ owner: "o", repo: "r" });
    expect(parseGitHubRepo("git@github.com:o/r")).toEqual({ owner: "o", repo: "r" });
  });

  test("owner/repo shorthand", () => {
    expect(parseGitHubRepo("o/r")).toEqual({ owner: "o", repo: "r" });
    expect(parseGitHubRepo("o/r.git")).toEqual({ owner: "o", repo: "r" });
    expect(parseGitHubRepo("o/.github")).toEqual({ owner: "o", repo: ".github" });
  });

  test("codeload URLs", () => {
    expect(parseGitHubRepo("https://codeload.github.com/o/r/zip/HEAD")).toEqual({
      owner: "o",
      repo: "r",
      ref: "HEAD",
    });
    expect(parseGitHubRepo("https://codeload.github.com/o/r/zip/refs/heads/main")).toEqual({
      owner: "o",
      repo: "r",
      ref: "main",
    });
    expect(
      parseGitHubRepo("https://codeload.github.com/o/r/zip/refs/heads/feat/x"),
    ).toEqual({ owner: "o", repo: "r", ref: "feat/x" });
    expect(parseGitHubRepo("https://codeload.github.com/o/r/zip/refs/tags/v1")).toEqual({
      owner: "o",
      repo: "r",
      ref: "refs/tags/v1",
    });
    expect(parseGitHubRepo("https://codeload.github.com/o/r/zip/main")).toEqual({
      owner: "o",
      repo: "r",
      ref: "main",
    });
  });
});

describe("parseGitHubRepo: rejections", () => {
  const bad = [
    "",
    "   ",
    "just-a-name",
    "o/r/extra",
    "o/",
    "/r",
    "-bad/r",
    "bad-/r",
    "ba--d/r",
    "o/r epo",
    "o/..",
    "https://gitlab.com/o/r",
    "https://www.github.com/o/r",
    "https://github.com.evil.example/o/r",
    "http://github.com/o/r",
    "https://user:secret@github.com/o/r",
    "https://token@github.com/o/r",
    "https://github.com:8443/o/r",
    "https://github.com/o",
    "https://github.com/o/r/issues/1",
    "https://github.com/o/r/tree/",
    "https://github.com/o/r/tree/main/src%5C..%5Cetc",
    "https://github.com/o/r?tab=readme",
    "git@gitlab.com:o/r.git",
    "ssh://git@github.com/o/r.git",
    "https://codeload.github.com/o/r/tar.gz/refs/heads/main",
    "https://codeload.github.com/o/r/zip/refs/heads/",
  ];
  for (const input of bad) {
    test(`rejects ${JSON.stringify(input)}`, () => {
      expect(() => parseGitHubRepo(input)).toThrow(GitHubRepoError);
    });
  }

  test("credentials rejection says so", () => {
    expect(() => parseGitHubRepo("https://user:secret@github.com/o/r")).toThrow(/credentials/);
  });
});

type FetchCall = { url: string; init?: RequestInit };

function mockFetch(
  respond: (url: string) => Response | Promise<Response>,
): { fetchImpl: typeof fetch; calls: FetchCall[] } {
  const calls: FetchCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return respond(url);
  }) as typeof fetch;
  return { fetchImpl, calls };
}

const zipResponse = (bytes = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3])) =>
  new Response(bytes, { status: 200, headers: { "content-type": "application/zip" } });

describe("fetchGitHubRepo", () => {
  test("no ref: downloads /zip/HEAD, sends no credentials", async () => {
    const { fetchImpl, calls } = mockFetch(() => zipResponse());
    const result = await fetchGitHubRepo("o/r", { fetchImpl });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://codeload.github.com/o/r/zip/HEAD");
    expect(calls[0]!.init?.redirect).toBe("follow");
    expect(calls[0]!.init?.credentials).toBe("omit");
    const headers = new Headers(calls[0]!.init?.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(result.owner).toBe("o");
    expect(result.repo).toBe("r");
    expect(result.ref).toBe("HEAD");
    expect(result.url).toBe("https://codeload.github.com/o/r/zip/HEAD");
    expect([...result.zip]).toEqual([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);
  });

  test("ref from /tree/ URL and opts.ref override use refs/heads", async () => {
    const a = mockFetch(() => zipResponse());
    const fromTree = await fetchGitHubRepo("https://github.com/o/r/tree/feat/src", {
      fetchImpl: a.fetchImpl,
    });
    expect(a.calls[0]!.url).toBe("https://codeload.github.com/o/r/zip/refs/heads/feat");
    expect(fromTree.ref).toBe("feat");
    expect(fromTree.subdir).toBe("src");

    const b = mockFetch(() => zipResponse());
    await fetchGitHubRepo("o/r", { ref: "feat/x", fetchImpl: b.fetchImpl });
    expect(b.calls[0]!.url).toBe("https://codeload.github.com/o/r/zip/refs/heads/feat/x");

    const c = mockFetch(() => zipResponse());
    await fetchGitHubRepo("https://codeload.github.com/o/r/zip/refs/tags/v1", {
      fetchImpl: c.fetchImpl,
    });
    expect(c.calls[0]!.url).toBe("https://codeload.github.com/o/r/zip/refs/tags/v1");
  });

  test("accepts a pre-parsed repo object", async () => {
    const { fetchImpl, calls } = mockFetch(() => zipResponse());
    const result = await fetchGitHubRepo(parseGitHubRepo("o/r"), { fetchImpl });
    expect(result.repo).toBe("r");
    expect(calls[0]!.url).toContain("/o/r/");
  });

  test("404 is a clear not-found/private error", async () => {
    const { fetchImpl } = mockFetch(() => new Response("nope", { status: 404 }));
    const err = await fetchGitHubRepo("o/missing", { fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(GitHubRepoError);
    expect(err.code).toBe("not-found");
    expect(err.status).toBe(404);
    expect(err.message).toMatch(/not found \(or private\)/);
  });

  test("403/429 are rate-limited, other statuses are http-error", async () => {
    const limited = mockFetch(
      () => new Response("", { status: 429, headers: { "retry-after": "60" } }),
    );
    const err429 = await fetchGitHubRepo("o/r", { fetchImpl: limited.fetchImpl }).catch((e) => e);
    expect(err429.code).toBe("rate-limited");
    expect(err429.message).toMatch(/retry after 60/);

    const forbidden = mockFetch(() => new Response("", { status: 403 }));
    const err403 = await fetchGitHubRepo("o/r", { fetchImpl: forbidden.fetchImpl }).catch(
      (e) => e,
    );
    expect(err403.code).toBe("rate-limited");

    const broken = mockFetch(() => new Response("", { status: 500, statusText: "Server Error" }));
    const err500 = await fetchGitHubRepo("o/r", { fetchImpl: broken.fetchImpl }).catch((e) => e);
    expect(err500.code).toBe("http-error");
    expect(err500.message).toMatch(/HTTP 500/);
  });

  test("network failure is wrapped", async () => {
    const fetchImpl = (async () => {
      throw new Error("socket hang up");
    }) as typeof fetch;
    const err = await fetchGitHubRepo("o/r", { fetchImpl }).catch((e) => e);
    expect(err).toBeInstanceOf(GitHubRepoError);
    expect(err.code).toBe("network-error");
    expect(err.message).toMatch(/socket hang up/);
  });

  test("size cap: content-length over the cap fails fast", async () => {
    const { fetchImpl } = mockFetch(
      () =>
        new Response(new Uint8Array(10), {
          status: 200,
          headers: { "content-length": "1000000" },
        }),
    );
    const err = await fetchGitHubRepo("o/r", { fetchImpl, maxBytes: 100 }).catch((e) => e);
    expect(err.code).toBe("too-large");
  });

  test("size cap: streamed body over the cap is rejected", async () => {
    const { fetchImpl } = mockFetch(() => zipResponse(new Uint8Array(64)));
    const err = await fetchGitHubRepo("o/r", { fetchImpl, maxBytes: 10 }).catch((e) => e);
    expect(err).toBeInstanceOf(GitHubRepoError);
    expect(err.code).toBe("too-large");
    expect(err.message).toMatch(/10-byte limit/);
  });

  test("size cap: body exactly at the cap is accepted; default is 100 MiB", async () => {
    expect(GITHUB_DEFAULT_MAX_BYTES).toBe(100 * 1024 * 1024);
    const { fetchImpl } = mockFetch(() => zipResponse(new Uint8Array(10)));
    const result = await fetchGitHubRepo("o/r", { fetchImpl, maxBytes: 10 });
    expect(result.zip.byteLength).toBe(10);
  });

  test("invalid maxBytes and invalid input reject before fetching", async () => {
    const { fetchImpl, calls } = mockFetch(() => zipResponse());
    await expect(fetchGitHubRepo("o/r", { fetchImpl, maxBytes: 0 })).rejects.toThrow(
      GitHubRepoError,
    );
    await expect(fetchGitHubRepo("https://gitlab.com/o/r", { fetchImpl })).rejects.toThrow(
      GitHubRepoError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("stripRepoRoot", () => {
  const entries = [
    { path: "r-main/", content: "" },
    { path: "r-main/README.md", content: "readme" },
    { path: "r-main/src/index.ts", content: "code" },
    { path: "r-main/src/deep/util.ts", content: "util" },
    { path: "r-main/docs/guide.md", content: "guide" },
  ];

  test("strips the single top folder and drops the root entry", () => {
    expect(stripRepoRoot(entries)).toEqual([
      { path: "README.md", content: "readme" },
      { path: "src/index.ts", content: "code" },
      { path: "src/deep/util.ts", content: "util" },
      { path: "docs/guide.md", content: "guide" },
    ]);
  });

  test("subdir filters and strips the subdir prefix", () => {
    expect(stripRepoRoot(entries, "src")).toEqual([
      { path: "index.ts", content: "code" },
      { path: "deep/util.ts", content: "util" },
    ]);
    expect(stripRepoRoot(entries, "/src/")).toEqual(stripRepoRoot(entries, "src"));
    expect(stripRepoRoot(entries, "nope")).toEqual([]);
  });

  test("no shared top folder: paths unchanged", () => {
    const flat = [
      { path: "README.md", content: 1 },
      { path: "src/index.ts", content: 2 },
    ];
    expect(stripRepoRoot(flat)).toEqual(flat);
    expect(stripRepoRoot(flat, "src")).toEqual([{ path: "index.ts", content: 2 }]);
  });

  test("generic over content, does not mutate input", () => {
    const bytes = new Uint8Array([1, 2]);
    const input = [{ path: "r-main/a.bin", content: bytes }];
    const out = stripRepoRoot(input);
    expect(out[0]!.path).toBe("a.bin");
    expect(out[0]!.content).toBe(bytes);
    expect(input[0]!.path).toBe("r-main/a.bin");
  });

  test("empty input and traversal rejection", () => {
    expect(stripRepoRoot([])).toEqual([]);
    expect(() => stripRepoRoot([{ path: "r-main/../evil", content: "" }])).toThrow(
      GitHubRepoError,
    );
    expect(() => stripRepoRoot(entries, "../etc")).toThrow(GitHubRepoError);
  });
});
