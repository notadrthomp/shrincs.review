import { describe, expect, it } from "vitest";
import { AnonymousTokenSource, StaticTokenSource } from "../lib/broker-client.ts";
import { fakeFetch, jsonResponse, type FakeRoute } from "../lib/fakes.ts";
import { API_VERSION, BudgetExhaustedError, assertOrgRepo, assertOrgWrite, GitHubClient, GitHubError, RateLimitedError, USER_AGENT, hookDeliveryId, isJsonBody, parseHookDeliveries, parseLink } from "../lib/github.ts";

const API = "https://api.github.test";
const REPO = "shrincsnet/shrincs.review";

function client(routes: FakeRoute[], o: Partial<ConstructorParameters<typeof GitHubClient>[0]> = {}) {
  const f = fakeFetch(...routes);
  const sleeps: number[] = [];
  const gh = new GitHubClient({
    tokens: new StaticTokenSource("ghs_testtoken"), repo: REPO, baseUrl: API, fetch: f, sleep: async (ms) => void sleeps.push(ms), random: () => 1, now: () => 1_700_000_000_000, ...o,
  });
  return { gh, f, sleeps };
}

describe("GitHubClient", () => {
  it("sends bearer auth, API version, user agent and JSON accept", async () => {
    const { gh, f } = client([(r) => (r.url.pathname === `/repos/${REPO}/pulls/5` ? jsonResponse({ number: 5 }) : undefined)]);
    expect((await gh.getPr(5)).number).toBe(5);
    const h = f.requests[0]!.headers;
    expect(h.authorization).toBe("Bearer ghs_testtoken");
    expect(h["x-github-api-version"]).toBe(API_VERSION);
    expect(h["user-agent"]).toBe(USER_AGENT);
    expect(h.accept).toBe("application/vnd.github+json");
  });

  it("sends no Authorization header with the anonymous token source (public repo after launch)", async () => {
    const { gh, f } = client([(r) => (r.url.pathname === `/repos/${REPO}/pulls/5` ? jsonResponse({ number: 5 }) : undefined)], { tokens: new AnonymousTokenSource() });
    await gh.getPr(5);
    expect(f.requests[0]!.headers.authorization).toBeUndefined();
  });

  it("follows Link rel=next pagination with per_page=100", async () => {
    const path = `/repos/${REPO}/pulls/7/files`;
    const { gh, f } = client([(r) => {
      if (r.url.pathname !== path) return undefined;
      const page = Number(r.url.searchParams.get("page") ?? 1);
      const link = page < 3 ? `<${API}${path}?per_page=100&page=${page + 1}>; rel="next", <${API}${path}?per_page=100&page=3>; rel="last"` : "";
      return jsonResponse([{ filename: `f${page}.md`, status: "added" }], 200, link ? { link } : {});
    }]);
    const files = await gh.listPrFiles(7);
    expect(files.map((x) => x.filename)).toEqual(["f1.md", "f2.md", "f3.md"]);
    expect(f.requests[0]!.url.searchParams.get("per_page")).toBe("100");
    expect(gh.used).toBe(3);
  });

  it("refuses to follow pagination links to another origin (token never leaves the API host)", async () => {
    const path = `/repos/${REPO}/pulls/7/commits`;
    const { gh, f } = client([(r) => (r.url.pathname === path ? jsonResponse([{ sha: "a" }], 200, { link: `<https://evil.test${path}?page=2>; rel="next"` }) : undefined)]);
    await expect(gh.listPrCommits(7)).rejects.toThrow(/refusing to send credentials/);
    expect(f.requests.every((r) => r.url.origin === API)).toBe(true);
  });

  it("retries 502 with exponential backoff, then succeeds", async () => {
    let n = 0;
    const { gh, sleeps } = client([() => (++n < 3 ? new Response("bad gateway", { status: 502 }) : jsonResponse({ number: 1 }))], { backoffMs: 100 });
    expect((await gh.getPr(1)).number).toBe(1);
    expect(sleeps).toEqual([100, 200]);
    expect(gh.used).toBe(3);
  });

  it("gives up on persistent 5xx after maxRetries", async () => {
    const { gh } = client([() => new Response("{}", { status: 503 })], { maxRetries: 2 });
    await expect(gh.getPr(1)).rejects.toBeInstanceOf(GitHubError);
    expect(gh.used).toBe(3);
  });

  it.each([503, 429])("makes one check creation attempt on HTTP %i with noRetry, then retries normally", async (status) => {
    let attempts = 0;
    const { gh, f, sleeps } = client([() => ++attempts < 3 ? jsonResponse({}, status, { "retry-after": "1" }) : jsonResponse({ id: 7 })]);
    const input = { name: "ci", head_sha: "a".repeat(40) };
    await expect(gh.createCheckRun(input, { noRetry: true })).rejects.toMatchObject({ status });
    expect(f.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
    await expect(gh.createCheckRun(input)).resolves.toEqual({ id: 7 });
    expect(f.requests).toHaveLength(3);
  });

  it("propagates a network failure without replaying a check update with noRetry", async () => {
    const failure = new TypeError("connection reset");
    const { gh, f, sleeps } = client([() => { throw failure; }]);
    await expect(gh.updateCheckRun(7, { status: "completed", conclusion: "success" }, { noRetry: true })).rejects.toBe(failure);
    expect(f.requests).toHaveLength(1);
    expect(sleeps).toEqual([]);
  });

  it("waits Retry-After on a secondary rate limit, then retries", async () => {
    let n = 0;
    const { gh, sleeps } = client([() => (++n === 1 ? jsonResponse({ message: "You have exceeded a secondary rate limit" }, 403, { "retry-after": "7" }) : jsonResponse({ number: 2 }))]);
    expect((await gh.getPr(2)).number).toBe(2);
    expect(sleeps).toEqual([7000]);
  });

  it("waits until x-ratelimit-reset on a primary limit, and refuses waits longer than maxWaitMs", async () => {
    let n = 0;
    const reset = String(1_700_000_000 + 5);
    const { gh, sleeps } = client([() => (++n === 1 ? jsonResponse({ message: "API rate limit exceeded" }, 403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": reset }) : jsonResponse({ number: 3 }))]);
    expect((await gh.getPr(3)).number).toBe(3);
    expect(sleeps).toEqual([6000]);
    const far = client([() => jsonResponse({ message: "secondary rate limit" }, 403, { "retry-after": "3600" })]);
    await expect(far.gh.getPr(3)).rejects.toBeInstanceOf(RateLimitedError);
  });

  it("treats a 403 secondary-rate-limit body without headers as a 60 s wait", async () => {
    let n = 0;
    const { gh, sleeps } = client([() => (++n === 1 ? jsonResponse({ message: "You have exceeded a secondary rate limit." }, 403) : jsonResponse({ number: 4 }))]);
    await gh.getPr(4);
    expect(sleeps).toEqual([60_000]);
  });

  it("does not retry a plain 403/404 and reports the status", async () => {
    const { gh } = client([() => jsonResponse({ message: "Resource not accessible by integration" }, 403)]);
    const e = await gh.getPr(9).catch((x) => x);
    expect(e).toBeInstanceOf(GitHubError);
    expect(e.status).toBe(403);
    expect(gh.used).toBe(1);
  });

  it("stops at the per-invocation budget, counting retries", async () => {
    const { gh, f } = client([() => new Response("", { status: 500 })], { budget: 3, maxRetries: 10 });
    await expect(gh.getPr(1)).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(f.requests.length).toBe(3);
    await expect(gh.getPr(2)).rejects.toBeInstanceOf(BudgetExhaustedError);
    expect(f.requests.length).toBe(3);
    expect(gh.remaining).toBe(0);
  });

  it("reads raw file content and maps 404 to undefined", async () => {
    const { gh, f } = client([(r) => {
      if (r.url.pathname === `/repos/${REPO}/contents/findings/FND-000001/finding.md`) return new Response("---\nid: x\n---\n", { headers: { "content-type": "text/plain" } });
      if (r.url.pathname.startsWith(`/repos/${REPO}/contents/`)) return jsonResponse({ message: "Not Found" }, 404);
      return undefined;
    }]);
    expect(await gh.getFileContent("abc", "findings/FND-000001/finding.md")).toContain("id: x");
    expect(f.requests[0]!.url.searchParams.get("ref")).toBe("abc");
    expect(f.requests[0]!.headers.accept).toBe("application/vnd.github.raw+json");
    expect(await gh.getFileContent("abc", "missing.md")).toBeUndefined();
  });

  it("returns raw YAML/JSON file bodies served as application/vnd.github.raw+json unparsed (real GitHub type)", async () => {
    const RAW = "application/vnd.github.raw+json; charset=utf-8"; // observed 2026-12-10, GET contents ?ref=main
    const yaml = "# Paths each kind may touch\nplatform:\n  - \"api/**\"\n";
    const json = '{"roots":[]}\n';
    const { gh } = client([(r) => {
      const p = r.url.pathname;
      if (p === `/repos/${REPO}/contents/policy/paths.yaml`) return new Response(yaml, { headers: { "content-type": RAW } });
      if (p === `/repos/${REPO}/contents/policy/content-lint.yaml`) return new Response("# REQ-576 lint\nrules: []\n", { headers: { "content-type": RAW } });
      if (p === `/repos/${REPO}/contents/x/roots.json`) return new Response(json, { headers: { "content-type": RAW } });
      if (p === `/repos/${REPO}/contents/policy`) return jsonResponse([{ name: "paths.yaml", path: "policy/paths.yaml", type: "file", size: 10 }]);
      return undefined;
    }]);
    expect(await gh.getFileContent("main", "policy/paths.yaml")).toBe(yaml);
    expect(await gh.getFileContent("main", "policy/content-lint.yaml")).toMatch(/^# REQ-576/);
    expect(await gh.getFileContent("main", "x/roots.json")).toBe(json); // a .json file stays text
    expect(await gh.getFileContent("main", "policy")).toBeUndefined(); // directory listing (application/json)
  });

  it("classifies JSON bodies by media type, not by the substring json", () => {
    expect(isJsonBody("application/json; charset=utf-8")).toBe(true);
    expect(isJsonBody("application/vnd.github+json")).toBe(true);
    expect(isJsonBody("application/problem+json")).toBe(true);
    expect(isJsonBody("application/vnd.github.raw+json; charset=utf-8")).toBe(false);
    expect(isJsonBody("application/vnd.github.v3.raw")).toBe(false);
    expect(isJsonBody("application/vnd.github.html+json")).toBe(false);
    expect(isJsonBody("text/plain")).toBe(false);
    expect(isJsonBody("")).toBe(false);
  });

  it("creates check runs, sets/removes labels (404 on remove is fine) and closes PRs", async () => {
    const { gh, f } = client([(r) => {
      if (r.method === "POST" && r.url.pathname.endsWith("/check-runs")) return jsonResponse({ id: 11 }, 201);
      if (r.method === "PATCH" && r.url.pathname.endsWith("/check-runs/11")) return jsonResponse({ id: 11 });
      if (r.method === "POST" && r.url.pathname.endsWith("/issues/5/labels")) return jsonResponse([]);
      if (r.method === "DELETE" && r.url.pathname.endsWith("/issues/5/labels/hygiene%3Alease-unverified")) return jsonResponse({ message: "Label does not exist" }, 404);
      if (r.method === "PATCH" && r.url.pathname.endsWith("/pulls/5")) return jsonResponse({ state: "closed" });
      return undefined;
    }]);
    expect((await gh.createCheckRun({ name: "shrincs-gate", head_sha: "a".repeat(40), status: "in_progress" })).id).toBe(11);
    await gh.updateCheckRun(11, { status: "completed", conclusion: "success" });
    await gh.addLabels(5, ["kind:finding"]);
    await gh.removeLabel(5, "hygiene:lease-unverified");
    await gh.closePr(5);
    expect(JSON.parse(f.requests[0]!.body)).toMatchObject({ name: "shrincs-gate", status: "in_progress" });
    expect(JSON.parse(f.requests[4]!.body)).toEqual({ state: "closed" });
  });

  it("lists one author's open PRs with a label, oldest first, leaving plain issues out", async () => {
    const { gh, f } = client([(r) => (r.url.pathname === `/repos/${REPO}/issues`
      ? jsonResponse([{ number: 7, pull_request: { url: "x" } }, { number: 8 }, { number: 9, pull_request: { url: "y" } }]) : undefined)]);
    expect(await gh.listOpenPrNumbers("alice", "hygiene:open-pr-limit")).toEqual([7, 9]);
    const q = f.requests[0]!.url.searchParams;
    expect([q.get("state"), q.get("creator"), q.get("labels"), q.get("sort"), q.get("direction")]).toEqual(["open", "alice", "hygiene:open-pr-limit", "created", "asc"]);
    // Without a label: every open PR of the author (the open-PR count after one of them closed).
    expect(await gh.listOpenPrNumbers("alice")).toEqual([7, 9]);
    expect(f.requests[1]!.url.searchParams.has("labels")).toBe(false);
  });

  it("enqueues through GraphQL and surfaces GraphQL errors", async () => {
    let fail = false;
    const { gh, f } = client([(r) => {
      if (r.url.pathname !== "/graphql") return undefined;
      return fail ? jsonResponse({ errors: [{ type: "UNPROCESSABLE", message: "x" }] }) : jsonResponse({ data: { enqueuePullRequest: { mergeQueueEntry: { position: 2, state: "QUEUED" } } } });
    }]);
    expect(await gh.enqueuePullRequest("PR_node", "b".repeat(40))).toEqual({ position: 2, state: "QUEUED" });
    expect(JSON.parse(f.requests[0]!.body).variables).toEqual({ id: "PR_node", oid: "b".repeat(40) });
    fail = true;
    await expect(gh.enqueuePullRequest("PR_node")).rejects.toThrow(/UNPROCESSABLE/);
  });

  it("downloads a tarball by following the redirect without the Authorization header", async () => {
    const sha = "c".repeat(40);
    const { gh, f } = client([(r) => {
      if (r.url.pathname === `/repos/${REPO}/tarball/${sha}`) return new Response(null, { status: 302, headers: { location: "https://codeload.github.test/x.tar.gz?token=signed" } });
      if (r.url.host === "codeload.github.test") return new Response("TARBYTES", { headers: { "content-length": "8" } });
      return undefined;
    }]);
    const d = await gh.downloadArchive(sha);
    expect(await new Response(d.body).text()).toBe("TARBYTES");
    expect(d.length).toBe(8);
    expect(f.requests[1]!.headers.authorization).toBeUndefined();
    await expect(gh.downloadArchive("main")).rejects.toThrow(/full commit SHA/);
  });

  it("gets a release by tag (404 → undefined) and lists hook deliveries with a cursor", async () => {
    const { gh } = client([(r) => {
      if (r.url.pathname === `/repos/${REPO}/releases/tags/v1`) return jsonResponse({ id: 1, tag_name: "v1", assets: [] });
      if (r.url.pathname.startsWith(`/repos/${REPO}/releases/tags/`)) return jsonResponse({}, 404);
      if (r.url.pathname === "/app/hook/deliveries") return jsonResponse([{ id: 9, guid: "g" }], 200, { link: `<${API}/app/hook/deliveries?per_page=100&cursor=abc>; rel="next"` });
      return undefined;
    }]);
    expect((await gh.getReleaseByTag("v1"))?.id).toBe(1);
    expect(await gh.getReleaseByTag("v2")).toBeUndefined();
    const d = await gh.listHookDeliveries();
    expect(d.deliveries[0]!.id).toBe("9");
    expect(d.next).toBe("abc");
  });

  it("keeps int64 hook delivery IDs exact (a JSON number above 2^53 loses digits)", () => {
    const d = parseHookDeliveries('[{"id":9007199254740993,"guid":"g","status_code":502,"duration":0.5},{"id":12,"guid":"h"}]');
    expect(d.map((x) => x.id)).toEqual(["9007199254740993", "12"]);
    expect(JSON.parse('{"id":9007199254740993}').id).toBe(9007199254740992); // what plain JSON.parse does
    expect(() => parseHookDeliveries('{"message":"x"}')).toThrow(/array/);
    expect(hookDeliveryId(42)).toBe("42");
    expect(() => hookDeliveryId(2 ** 53)).toThrow();
    expect(() => hookDeliveryId("0")).toThrow();
  });

  it("parses Link headers", () => {
    expect(parseLink('<https://a/x?page=2>; rel="next", <https://a/x?page=5>; rel="last"')).toEqual({ next: "https://a/x?page=2", last: "https://a/x?page=5" });
    expect(parseLink(null)).toEqual({});
  });
});

describe("no writes outside the shrincsnet organisation (protocol F4, ADR 0018)", () => {
  it("refuses a client for a repository outside the organisation", () => {
    for (const repo of ["bitcoin/bips", "bitcoin/bitcoin", "SHRINCS/shrincs-bip", "alice/shrincs.review", "shrincsnet", "shrincsnet/a/b"]) {
      expect(() => assertOrgRepo(repo)).toThrow(/outside the shrincsnet organisation/);
      expect(() => new GitHubClient({ tokens: new StaticTokenSource("t"), repo, baseUrl: API })).toThrow(/protocol F4/);
    }
    expect(() => assertOrgRepo("shrincsnet/shrincs.review")).not.toThrow();
    expect(() => assertOrgRepo("ShrincsNet/bitcoin-dev")).not.toThrow();
  });
  it("refuses non-read requests to paths outside the organisation, before any network call", async () => {
    const { gh, f } = client([() => jsonResponse({})]);
    for (const path of ["/repos/bitcoin/bips/issues/2407/comments", "/repos/SHRINCS/shrincs-bip/pulls", "/user/starred/bitcoin/bitcoin", "/repos/alice/shrincs.review/forks", "/gists"]) {
      await expect(gh.request("POST", path, { body: {} })).rejects.toThrow(/protocol F4/);
      await expect(gh.request("PUT", path)).rejects.toThrow(/protocol F4/);
    }
    expect(f.requests).toHaveLength(0);
    expect(() => assertOrgWrite("GET", "/repos/bitcoin/bips/pulls/2407")).not.toThrow(); // reading is fine
    expect(() => assertOrgWrite("POST", "/repos/shrincsnet/shrincs.review/check-runs")).not.toThrow();
    expect(() => assertOrgWrite("POST", "/graphql")).not.toThrow();
    expect(() => assertOrgWrite("POST", "/app/installations/1/access_tokens")).not.toThrow();
  });
});
