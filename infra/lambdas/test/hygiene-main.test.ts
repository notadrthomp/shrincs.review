// hygiene main with a fake GitHub (incl. a real tar.gz of the PR head) and a fake Task API verifying HMAC.
import { mkdtempSync, readFileSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { gzipSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { verifyInternal } from "../../../checker/src/internal-hmac.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { StaticTokenSource } from "../lib/broker-client.ts";
import { FakeInvoker, MemoryObjectStore, StaticSecrets, fakeFetch, jsonResponse, type FakeRequest } from "../lib/fakes.ts";
import { extractTarGz, safeRelative, TarLimitError } from "../lib/tar.ts";
import { configFromEnv, makeHygieneHandler, REQUIRED_ENV } from "../hygiene/main.ts";
import { TrustedConfigLoader } from "../hygiene/adapters.ts";
import { normalize, type NormalizedEvent } from "../webhook-ingest/core.ts";
import type { HygieneResult } from "../hygiene/handler.ts";

const ROOT = new URL("../../..", import.meta.url).pathname;
const REPO = "shrincsnet/shrincs.review";
const GH = "https://api.github.test";
const API = "https://staging.shrincs.test";
const HMAC = "hmac-test";
const MAIN = "f".repeat(40);
const HEAD = "b".repeat(40);
// GitHub's test merge of HEAD into MAIN (`refs/pull/5/merge`): the tree `validate` runs on.
const MERGE = "e".repeat(40);

// ---- tiny ustar writer for tests
function header(name: string, size: number, type = "0"): Buffer {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100, "ascii");
  h.write("0000000\0", 108, "ascii");
  h.write("0000000\0", 116, "ascii");
  h.write(size.toString(8).padStart(11, "0") + "\0", 124, "ascii");
  h.write("00000000000\0", 136, "ascii");
  h.write("        ", 148, "ascii");
  h.write(type, 156, "ascii");
  h.write("ustar\0", 257, "ascii");
  h.write("00", 263, "ascii");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148, "ascii");
  return h;
}
function entry(name: string, data: Buffer | string, type = "0"): Buffer {
  const d = Buffer.from(data);
  return Buffer.concat([header(name, d.length, type), d, Buffer.alloc((512 - (d.length % 512)) % 512)]);
}
function pax(path: string): Buffer {
  const rec = (n: number) => `${n} path=${path}\n`;
  let len = rec(0).length;
  while (rec(len).length !== len) len = rec(len).length;
  return entry("pax", rec(len), "x");
}
function tgz(...entries: Buffer[]): Buffer {
  return gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));
}

describe("tar extractor", () => {
  it("extracts regular files under the stripped top directory, honours pax paths and skips links and traversal", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tar-"));
    const long = `top/${"d".repeat(120)}/long.md`;
    const r = await extractTarGz(
      [tgz(entry("pax_global_header", "52 comment=abc\n", "g"), entry("top/", "", "5"), entry("top/a/b.md", "hello"), pax(long), entry("ignored-name", "LONG"), entry("top/link", "", "2"), entry("top/../escape.md", "x"))],
      dir,
    );
    expect(r.files).toBe(2);
    expect(r.special).toEqual(["link"]);
    expect(readFileSync(join(dir, "a/b.md"), "utf8")).toBe("hello");
    expect(readFileSync(join(dir, "d".repeat(120), "long.md"), "utf8")).toBe("LONG");
    expect(existsSync(join(dir, "link"))).toBe(false);
    expect(readdirSync(join(dir, ".."))).not.toContain("escape.md");
    expect(safeRelative("top/../x")).toBeUndefined();
  });

  it("enforces size limits (tar-bomb)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tar-"));
    const big = tgz(entry("top/big.bin", Buffer.alloc(300_000)));
    await expect(extractTarGz([big], dir, { maxCompressedBytes: 1e9, maxTotalBytes: 100_000, maxEntries: 10, maxFileBytes: 1e9 })).rejects.toBeInstanceOf(TarLimitError);
    const r = await extractTarGz([big], dir, { maxCompressedBytes: 1e9, maxTotalBytes: 1e9, maxEntries: 10, maxFileBytes: 1000 });
    expect(r.skipped).toEqual(["big.bin"]);
  });
});

// ---- hygiene end to end with fakes
const FORM = "## Record\n\n```\ntask: TASK-000001\nlease: 7\nfinding: FND-000005\nreview: none\nsubject: none\n```\n\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
const MSG = "FND-000005 docs: claim\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000001\nSigned-off-by: A <a@users.noreply.github.com>\n";
const FIXTURE = join(ROOT, "tests/fixtures/content");

function walk(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((d) => (d.isDirectory() ? walk(join(dir, d.name)) : [join(dir, d.name)]));
}

interface HeadOpts {
  /** The author's open PRs in the issues listing (PR 5 is the one that carries `hygiene:open-pr-limit`). */
  openPrs?: number[];
  /** The PR's files listing (default: the one finding file). */
  files?: Record<string, unknown>[];
  /** Extra tarball entries, named relative to the repository root. */
  extra?: { name: string; data: string; type: string }[];
  changedFiles?: number;
  /** Extra tarball entries only the merge result holds (what `main` adds to the head tree). */
  mergeExtra?: { name: string; data: string }[];
  /** `mergeable` / `merge_commit_sha` of each successive PR read (the last one repeats). Default: merged at MERGE. */
  mergeable?: { mergeable: boolean | null; merge_commit_sha: string | null }[];
  /** Parents of the test merge commit (default: MAIN, HEAD). */
  mergeParents?: string[];
  /** Rewrites the trusted `policy/rates.yaml` served from main (default: the repository's file as it is). */
  rates?: (yaml: string) => string;
}

function github(opts: HeadOpts = {}) {
  const checks: Record<string, unknown>[] = [];
  const labels: { add?: string[]; remove?: string }[] = [];
  const closed: number[] = [];
  // The PR head tree: the checker's fixture content repo (valid on its own), which already holds FND-000005.
  const top = `shrincsnet-shrincs.review-${HEAD.slice(0, 7)}`;
  const tar = tgz(...walk(FIXTURE).map((abs) => entry(`${top}/${relative(FIXTURE, abs)}`, readFileSync(abs))), ...(opts.extra ?? []).map((e) => entry(`${top}/${e.name}`, e.data, e.type)));
  const mergeTar = tgz(...walk(FIXTURE).map((abs) => entry(`${top}/${relative(FIXTURE, abs)}`, readFileSync(abs))), ...(opts.extra ?? []).map((e) => entry(`${top}/${e.name}`, e.data, e.type)), ...(opts.mergeExtra ?? []).map((e) => entry(`${top}/${e.name}`, e.data)));
  let prReads = 0;
  const mergeState = () => {
    const seq = opts.mergeable ?? [{ mergeable: true, merge_commit_sha: MERGE }];
    return seq[Math.min(prReads++, seq.length - 1)]!;
  };
  const files = opts.files ?? [{ filename: "findings/FND-000005/finding.md", status: "added", additions: 7, deletions: 0, changes: 7 }];
  const dirFiles = (dir: string) => readdirSync(join(ROOT, dir)).filter((f) => f.endsWith(".yaml")).map((name) => ({ name, path: `${dir}/${name}`, type: "file", size: 1 }));
  const route = (r: FakeRequest): Response | undefined => {
    if (r.url.origin === "https://codeload.github.test") return new Response(new Uint8Array(r.url.pathname === "/merge.tar.gz" ? mergeTar : tar));
    if (r.url.origin !== GH) return undefined;
    const p = r.url.pathname.replace(`/repos/${REPO}`, "");
    if (r.headers.authorization !== "Bearer ghs_hygiene") return jsonResponse({ message: "Bad credentials" }, 401);
    if (p === "/git/ref/heads/main") return jsonResponse({ object: { sha: MAIN } });
    if (p === "/git/matching-refs/heads/gh-readonly-queue/main/") return jsonResponse([]);
    const dir = /^\/contents\/(policy|governance)$/.exec(p);
    if (dir && r.url.searchParams.get("ref") === MAIN) return jsonResponse(dirFiles(dir[1]!));
    const file = /^\/contents\/((?:policy|governance)\/[a-z0-9-]+\.yaml)$/.exec(p);
    if (file) return new Response(file[1] === "policy/rates.yaml" && opts.rates ? opts.rates(readFileSync(join(ROOT, file[1]), "utf8")) : readFileSync(join(ROOT, file[1]!), "utf8"), { headers: { "content-type": "application/vnd.github.raw+json; charset=utf-8" } });
    if (p === "/pulls/5" && r.method === "GET") {
      return jsonResponse({ number: 5, node_id: "PR_5", state: "open", title: "FND-000005 docs: explainer wording about tree height", body: FORM, user: { id: 42, login: "alice" }, changed_files: opts.changedFiles ?? files.length, head: { sha: HEAD, ref: "t/TASK-000001/7/FND-000005", repo: { full_name: "alice/shrincs.review" } }, base: { sha: MAIN, ref: "main" }, labels: [{ name: "triage:needs-info" }, { name: "hygiene:lease-unverified" }], ...mergeState() });
    }
    if (p === `/git/commits/${MERGE}`) return jsonResponse({ sha: MERGE, parents: (opts.mergeParents ?? [MAIN, HEAD]).map((sha) => ({ sha })) });
    if (p === "/pulls/5/commits") return jsonResponse([{ sha: "c".repeat(40), commit: { message: MSG } }]);
    if (p === "/pulls/5/files") return jsonResponse(files);
    if (p === "/pulls/5/reviews") return jsonResponse([]);
    if (p === `/tarball/${HEAD}`) return new Response(null, { status: 302, headers: { location: "https://codeload.github.test/t.tar.gz" } });
    // The merge result: the PR's test merge commit, or a merge group's own commit.
    if (/^\/tarball\/[0-9a-f]{40}$/.test(p)) return new Response(null, { status: 302, headers: { location: "https://codeload.github.test/merge.tar.gz" } });
    if (p === "/check-runs" && r.method === "POST") {
      checks.push(JSON.parse(r.body));
      return jsonResponse({ id: 1 }, 201);
    }
    if (p === "/issues/5/labels" && r.method === "POST") {
      labels.push({ add: JSON.parse(r.body).labels });
      return jsonResponse([]);
    }
    if (p.startsWith("/issues/5/labels/") && r.method === "DELETE") {
      labels.push({ remove: decodeURIComponent(p.split("/").pop()!) });
      return jsonResponse([]);
    }
    if (p === "/pulls/5" && r.method === "PATCH") {
      closed.push(5);
      return jsonResponse({});
    }
    if (r.url.pathname === "/search/issues") return jsonResponse({ total_count: 1 });
    if (p === "/issues" && r.method === "GET" && opts.openPrs) {
      const waiting = r.url.searchParams.get("labels") === "hygiene:open-pr-limit";
      return jsonResponse([{ number: 2 }, ...opts.openPrs.filter((n) => !waiting || n === 5).map((n) => ({ number: n, pull_request: {} }))]);
    }
    return undefined;
  };
  return { route, checks, labels, closed };
}

function taskApi(leaseValid = true) {
  const events: { delivery: string; body: Record<string, unknown> }[] = [];
  const route = (r: FakeRequest): Response | undefined => {
    if (r.url.origin !== API) return undefined;
    if (r.url.pathname === "/api/v1/snapshot") return jsonResponse({ people: [{ id: 42, login: "alice", tier: "T1" }] });
    const v = verifyInternal(HMAC, { timestamp: r.headers["x-shrincs-timestamp"], delivery: r.headers["x-shrincs-delivery"], signature: r.headers["x-shrincs-signature-256"] }, r.method === "GET" ? "" : r.body, new Date());
    if (!v.ok) return jsonResponse({ error: "unauthenticated", reason: v.reason }, 401);
    if (r.url.pathname === "/internal/leases/verify") return jsonResponse(leaseValid ? { lease: "7", valid: true, reason: "ok", in_grace: false, kind: "area-review", reserved_ids: ["FND-000005"] } : { lease: "7", valid: false, reason: "lease-expired", kind: "area-review" });
    if (r.url.pathname === "/internal/events") {
      events.push({ delivery: v.delivery, body: JSON.parse(r.body) });
      return jsonResponse({ delivery: v.delivery, result: {} });
    }
    return undefined;
  };
  return { route, events };
}

const env = { CONTENT_REPO: REPO, TASK_API_BASE: API, INTERNAL_HMAC_SECRET_ARN: "arn:hmac", BROKER_FUNCTION_NAME: "shrincs-review-broker-hygiene", AWS_REGION: "us-east-1", GITHUB_API_BASE: GH };
const quiet = { debug() {}, info() {}, warn() {}, error() {}, child() { return this; } };

const prEvent = (kind = "pull_request.opened"): NormalizedEvent => ({
  kind, delivery: "4f6c1d7e-0000-1111-2222-333344445555", repo: REPO, sender: { id: 42, login: "alice" },
  pr: { number: 5, head_sha: HEAD, base_ref: "main", head_ref: "t/TASK-000001/7/FND-000005", head_repo: "alice/shrincs.review", title: "x", author_id: 42, author_login: "alice", state: "open", merged: false, merge_commit_sha: null },
});

function setup(leaseValid = true, opts: HeadOpts = {}) {
  const gh = github(opts);
  const api = taskApi(leaseValid);
  const f = fakeFetch(gh.route, api.route);
  const scratchDir = mkdtempSync(join(tmpdir(), "hyg-"));
  const broker = new FakeInvoker({ "shrincs-review-broker-hygiene": () => ({ token: "ghs_hygiene", expires_at: new Date(Date.now() + 3600_000).toISOString(), permissions: { contents: "read" } }) });
  const h = makeHygieneHandler(configFromEnv(env), { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: broker, fetch: f, sleep: async () => {}, scratchDir, logger: quiet });
  return { h, gh, api, f, scratchDir, broker };
}

describe("hygiene with verified merge group CI", () => {
  const sha = "a".repeat(40);
  const branch = `gh-readonly-queue/main/pr-5-${MAIN}`;
  const common = { delivery: "delivery", repo: REPO, sender: { id: null, login: null } };
  const request = { ...common, kind: "merge_group.checks_requested", merge_group: { head_sha: sha, head_ref: `refs/heads/${branch}` } };
  const repo = { id: 1490990366, full_name: REPO };
  const workflow = { id: 17, workflow_id: 448495780, run_number: 20, path: ".github/workflows/ci.yml", head_branch: branch, head_sha: sha, event: "merge_group" };
  function workflowEvent(attempt: number, action: "completed" | "in_progress", event = "merge_group") {
    return normalize("workflow_run", `delivery-${attempt}-${action}`, {
      action, repository: repo,
      workflow_run: { ...workflow, event, run_attempt: attempt, status: action, conclusion: action === "completed" ? "success" : null },
    });
  }
  const completion = workflowEvent(1, "completed");

  const maintainer = { id: 6456095, login: "Rob1Ham" };
  function queue(leaseValid = true, enabled = true, platform = false) {
    const filename = "infra/lambdas/hygiene/example.ts";
    const title = "infra: clarify queue checks";
    const gh = github(platform ? {
      files: [{ filename, status: "added", additions: 1, deletions: 0, changes: 1 }],
      extra: [{ name: filename, data: "// Queue checks\n", type: "0" }],
    } : {});
    const state = {
      status: "in_progress", conclusion: null as string | null, attempt: 1, head: HEAD, tip: sha, live: true, member: true,
      beforeQueueRead: async () => {}, afterCheckSnapshot: async () => {}, leaseUnavailable: false, hideNewest: false, actionsUnavailable: false,
      leaseExpired: false, beforeRunRead: () => {}, native: true, paged: false, missingRun: false,
      reviewState: "APPROVED", beforePatch: async () => {},
      rejectNextGroupFailure: false, loseSuccessPatchResponse: false, rejectCorrection: false, hideOriginal: false,
    };
    const fetch = fakeFetch(({ url, method, body }) => {
      const path = url.pathname.replace(`/repos/${REPO}`, "");
      if (platform && path === "/pulls/5" && method === "GET") return jsonResponse({
        number: 5, node_id: "PR_5", state: "open", title, body: "Clarify queue checks.", changed_files: 1,
        user: { id: 42, login: "alice" }, head: { sha: HEAD, ref: "m/queue-checks", repo: { full_name: REPO } },
        base: { sha: MAIN, ref: "main" }, labels: [], mergeable: true, merge_commit_sha: MERGE,
      });
      if (platform && path === "/pulls/5/commits") return jsonResponse([{
        sha: HEAD, commit: { message: `${title}\n\nAgent: x/y\nTask: none\nSigned-off-by: A <a@users.noreply.github.com>\n` },
      }]);
      if (platform && path === "/pulls/5/reviews") return jsonResponse([{
        id: 10, user: maintainer, state: state.reviewState, commit_id: HEAD,
      }]);
      if (platform && path === "/internal/approvals/involvement") return jsonResponse({
        authors: [42], approvers: [{ user_id: maintainer.id, tier: "T3", known: true, involved: false, reasons: [] }],
      });
      if (path === "/internal/leases/verify" && state.leaseUnavailable) return jsonResponse({}, 503);
      if (path === "/internal/leases/verify" && state.leaseExpired) return jsonResponse({ valid: false, reason: "lease-expired", kind: "area-review" });
      if (path === "/rules/branches/main") return jsonResponse(state.native ? [{
        type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci-merge-group", integration_id: 15368 }] },
      }] : []);
      if (path.startsWith("/actions/") && state.actionsUnavailable) return jsonResponse({}, 403);
      if (path === "/graphql") return state.beforeQueueRead().then(() => jsonResponse({ data: { repository: {
        ref: state.live ? { target: { oid: sha } } : null,
        mergeQueue: { configuration: { mergeMethod: "SQUASH", mergingStrategy: "ALLGREEN" } },
        pullRequest: { state: "OPEN", baseRefName: "main", headRefOid: state.head, mergeQueueEntry: state.member ? {
          baseCommit: { oid: MAIN }, headCommit: { oid: sha, parents: { totalCount: 1, nodes: [{ oid: MAIN }] } },
        } : null },
      } } }));
      if (path.startsWith("/git/matching-refs/")) return jsonResponse(state.live ? [{ object: { sha: state.tip } }] : []);
      if (path === `/commits/${sha}/check-runs`) {
        const groupChecks = gh.checks.filter(c => c.head_sha === sha && !(state.hideOriginal && c.id === 1));
        const visible = state.hideNewest ? groupChecks.slice(0, -1) : groupChecks;
        const snapshot = jsonResponse({ total_count: visible.length, check_runs: visible }, 200, state.paged ? { link: '<more>; rel="next"' } : {});
        return state.afterCheckSnapshot().then(() => snapshot);
      }
      if (path === "/check-runs" && method === "POST") {
        const check = JSON.parse(body);
        if (state.rejectNextGroupFailure && check.head_sha === sha && check.conclusion === "failure") {
          state.rejectNextGroupFailure = false;
          return jsonResponse({ message: "Service Unavailable" }, 503);
        }
        const id = gh.checks.length + 1;
        gh.checks.push({ ...check, id, app: { id: 6153614 } });
        return jsonResponse({ id }, 201);
      }
      if (path.startsWith("/check-runs/") && method === "PATCH") {
        const run = gh.checks.find(c => c.id === Number(path.split("/").pop()));
        if (run) return state.beforePatch().then(() => {
          if (state.rejectCorrection && JSON.parse(body).conclusion === "failure") return jsonResponse({}, 503);
          Object.assign(run, JSON.parse(body));
          if (state.loseSuccessPatchResponse && run.conclusion === "success") {
            state.loseSuccessPatchResponse = false;
            throw new TypeError("Connection reset after success PATCH");
          }
          return jsonResponse(run);
        });
      }
      if (path === "/actions/workflows/448495780/runs") {
        state.beforeRunRead();
        if (state.missingRun) return jsonResponse({ total_count: 0, workflow_runs: [] });
      }
      const attempt = { ...workflow, status: state.status, conclusion: state.conclusion, run_attempt: state.attempt };
      if (path === "/actions/workflows/448495780/runs") return jsonResponse({ total_count: 1, workflow_runs: [
        { ...attempt, repository: repo, head_repository: repo },
      ] });
      if (path === `/contents/${workflow.path}`) return jsonResponse({ path: workflow.path, type: "file", sha: "f26d0aff3dfb76dbb84059896f730d5657afc7d5" });
      if (path === `/actions/runs/17/attempts/${state.attempt}/jobs`) return jsonResponse({
        total_count: 1, jobs: [{ ...attempt, run_id: 17, name: "ci-merge-group" }],
      });
    }, gh.route, taskApi(leaseValid).route);
    const queueStore = new MemoryObjectStore();
    const h = makeHygieneHandler(configFromEnv({ ...env, VERIFY_MERGE_GROUP_CI: String(enabled), QUEUE_CI_BUCKET: "checkpoint" }), {
      queueStore,
      tokens: new StaticTokenSource("ghs_hygiene"), invoker: new FakeInvoker(), secrets: new StaticSecrets({ "arn:hmac": HMAC }),
      fetch, logger: quiet, sleep: async () => {},
    });
    return { h, state, checks: gh.checks, fetch, queueStore };
  }

  it("passes a fork PR without Actions and waits for the actual group job on its synthetic SHA", async () => {
    const { h, state, checks, fetch } = queue();
    await h(prEvent());
    expect(checks[0]).toMatchObject({ head_sha: HEAD, conclusion: "success" });
    expect(fetch.requests.some(r => r.url.pathname.includes("/actions/"))).toBe(false);
    await h(request);
    expect(checks[1]).toMatchObject({ head_sha: sha, status: "in_progress" });
    await expect(h(completion)).rejects.toThrow("pending after completion");
    expect(checks[1]).not.toHaveProperty("conclusion");
    state.status = "completed";
    state.conclusion = "success";
    await h(completion);
    await h(completion);
    expect(checks).toHaveLength(2);
    expect(checks[1]).toMatchObject({ status: "completed", conclusion: "success" });
    expect(fetch.requests.filter(r => r.url.pathname === "/search/issues")).toHaveLength(1); // PR only
    expect(fetch.requests.filter(r => r.method === "PATCH").map(r => r.url.pathname)).toEqual([`/repos/${REPO}/check-runs/2`]);
  });

  it("recovers from a missing initial run on a completion without redelivering the queue request", async () => {
    const { h, checks, state } = queue();
    state.missingRun = true;
    await expect(h(request)).rejects.toThrow("attempt not yet visible");
    state.missingRun = false;
    state.status = "completed";
    state.conclusion = "success";
    await h(completion);
    await h(request);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ conclusion: "success" });
  });

  it("blocks a rerun while REST still shows the previous success and keeps its failure after a delayed green webhook", async () => {
    const { h, checks, state } = queue();
    state.status = "completed";
    state.conclusion = "success";
    await h(request);
    expect(checks[0]).toMatchObject({ conclusion: "success" });
    await h(workflowEvent(2, "in_progress"));
    expect(checks[1]).toMatchObject({ status: "in_progress" });
    const rerun = workflowEvent(2, "completed");
    await expect(h(rerun)).rejects.toThrow("pending after completion");
    expect(checks[1]).not.toHaveProperty("conclusion");
    state.attempt = 2;
    state.conclusion = "failure";
    await h(rerun);
    expect(checks[1]).toMatchObject({ status: "completed", conclusion: "failure" });
    await h(completion);
    expect(checks).toHaveLength(2);
    expect(checks.map(c => c.conclusion)).toEqual(["success", "failure"]);
  });

  it("discards attempt 1's verified success if attempt 2 finishes before the final membership read", async () => {
    const { h, checks, state, fetch } = queue();
    await h(request);
    state.status = "completed";
    state.conclusion = "success";
    let reads = 0;
    state.beforeQueueRead = async () => {
      if (++reads !== 2) return;
      state.attempt = 2;
      state.conclusion = "failure";
      await h(workflowEvent(2, "completed"));
    };
    await h(completion);
    expect(checks).toHaveLength(2);
    expect(checks[0]).toMatchObject({ status: "in_progress" });
    expect(checks[1]).toMatchObject({ status: "completed", conclusion: "failure" });
    expect(fetch.requests.filter(r => r.method === "PATCH").map(r => r.url.pathname)).toEqual([`/repos/${REPO}/check-runs/2`]);
  });

  it("picks up a failed rerun on a delayed first-attempt event when its start was missed", async () => {
    const { h, checks, state } = queue();
    state.status = "completed";
    state.conclusion = "success";
    await h(request);
    state.attempt = 2;
    state.conclusion = "failure";
    await h(completion);
    expect(checks.map(c => c.conclusion)).toEqual(["success", "failure"]);
    expect(checks[1]!.external_id).toMatch(/:20:2:17$/);
  });

  it("opens a blocking check on rerun even when the Actions API is unavailable", async () => {
    const { h, checks, state } = queue();
    state.status = "completed";
    state.conclusion = "success";
    await h(request);
    state.actionsUnavailable = true;
    await h(workflowEvent(2, "in_progress"));
    await expect(h(workflowEvent(2, "completed"))).rejects.toThrow("pending after completion");
    expect(checks.map(c => c.status)).toEqual(["completed", "in_progress"]);
    expect(checks[1]).not.toHaveProperty("conclusion");
  });

  it("retries a queue request when the ref exists before membership is visible", async () => {
    const { h, checks, state } = queue();
    state.member = false;
    await expect(h(request)).rejects.toThrow("queue request not yet visible");
    expect(checks).toHaveLength(0);
    state.member = true;
    await h(request);
    expect(checks).toHaveLength(1);
    expect(checks[0]).toMatchObject({ head_sha: sha, status: "in_progress" });
  });

  it("fences reruns even during a transient membership miss", async () => {
    const { h, state, checks } = queue();
    await h(request);
    state.member = false;
    await expect(h(workflowEvent(2, "in_progress"))).rejects.toThrow("queue request not yet visible");
    state.member = true;
    state.status = "completed";
    state.conclusion = "success";
    await h(completion);
    expect(checks[0]!.status).toBe("in_progress");
    state.attempt = 2;
    state.conclusion = "failure";
    await h(workflowEvent(2, "completed"));
    expect(checks[1]!.conclusion).toBe("failure");
  });

  it("fences a newer workflow attempt even when trusted policy loading fails", async () => {
    const { h, state, checks } = queue();
    await h(request);
    const load = vi.spyOn(TrustedConfigLoader.prototype, "load").mockRejectedValueOnce(new Error("trusted policy unavailable"));
    try {
      await expect(h(workflowEvent(2, "in_progress"))).rejects.toThrow("trusted policy unavailable");
    } finally {
      load.mockRestore();
    }
    // Actions still reports the first attempt when its delayed completion arrives.
    state.status = "completed";
    state.conclusion = "success";
    await h(completion);
    expect(checks.map(c => c.conclusion)).not.toContain("success");
    state.attempt = 2;
    await h(workflowEvent(2, "completed"));
    expect(checks.at(-1)).toMatchObject({ head_sha: sha, conclusion: "success" });
  });

  it.each([2, 3, 4])("remembers newer Actions evidence at verification read %i across a stale retry", async read => {
    const { h, state, checks } = queue();
    await h(request);
    state.status = "completed";
    state.conclusion = "success";
    let reads = 0;
    state.beforeRunRead = () => { if (++reads === read) state.attempt = 2; };
    await expect(h(completion)).rejects.toThrow("queue CI changed");
    state.attempt = 1;
    await h(completion);
    expect(checks[0]).not.toHaveProperty("conclusion");
    state.attempt = 2;
    await h(workflowEvent(2, "completed"));
    expect(checks[1]!.conclusion).toBe("success");
  });

  it("treats delayed older completions as wakeups, not a completion of a newer running attempt", async () => {
    const { h, state, checks } = queue();
    await h(request);
    state.attempt = 2;
    await h(completion);
    expect(checks[1]!.status).toBe("in_progress");
  });

  it("withholds a verified success if native enforcement disappears during the canary", async () => {
    const { h, state, checks } = queue();
    state.status = "completed";
    state.conclusion = "success";
    state.native = false;
    await expect(h(request)).rejects.toThrow("native ci-merge-group requirement missing");
    expect(checks[0]).not.toHaveProperty("conclusion");
    state.native = true;
    await h(completion);
    expect(checks[0]!.conclusion).toBe("success");
  });

  it("blocks partial check lists and malformed App attempt IDs", async () => {
    const { h, state, checks } = queue();
    state.paged = true;
    await expect(h(request)).rejects.toThrow("incomplete queue checks");
    expect(checks).toHaveLength(0);
    state.paged = false;
    await h(request);
    checks[0]!.external_id += ":extra";
    await expect(h(completion)).rejects.toThrow("invalid queue attempt ID");
    expect(checks[0]).not.toHaveProperty("conclusion");
  });

  it.each(["pull_request.edited", "pull_request_review.dismissed"])("invalidates an already-green queue result on lost eligibility via %s", async kind => {
    const { h, state, checks, fetch } = queue();
    state.status = "completed";
    state.conclusion = "success";
    await h(request);
    expect(checks[0]!.conclusion).toBe("success");
    state.leaseExpired = true;
    state.hideNewest = true;
    await h(kind === "pull_request.edited" ? prEvent(kind) : {
      ...common, kind, review: { pr: 5, state: "dismissed", user_id: 7, commit_id: HEAD },
    });
    expect(checks[1]).toMatchObject({ head_sha: sha, conclusion: "failure" });
    expect(checks[2]).toMatchObject({ head_sha: HEAD, conclusion: "failure" });
    state.hideNewest = false;
    await h(completion);
    expect(checks[0]!.conclusion).toBe("failure");
    expect(checks[1]!.conclusion).toBe("failure");
    expect(fetch.requests.filter(r => r.method === "PATCH" && r.url.pathname.includes("check-runs"))).toHaveLength(2);
  });

  const edit = prEvent("pull_request.edited");
  it.each([edit, completion, request])("repairs a rejected revocation once on $kind without Actions after eligibility returns", async wake => {
    const { h, state, checks, fetch } = queue(true, true, true);
    state.status = "completed";
    state.conclusion = "success";
    await h(request);
    const groupChecks = () => checks.filter(c => c.head_sha === sha);
    expect(groupChecks()).toMatchObject([{ conclusion: "success" }]);

    state.reviewState = "DISMISSED";
    state.rejectNextGroupFailure = true;
    await expect(h(edit)).rejects.toMatchObject({ status: 503 });
    expect(groupChecks()).toMatchObject([{ conclusion: "success" }]);

    state.reviewState = "APPROVED";
    state.actionsUnavailable = true;
    const start = fetch.requests.length;
    const failure = { name: "shrincs-gate", status: "completed", conclusion: "failure" };
    await h(wake);
    expect(groupChecks()).toMatchObject([failure, failure]);
    await h(wake);
    expect(groupChecks()).toMatchObject([failure, failure]);
    expect(fetch.requests.slice(start).some(r => r.url.pathname.includes("/actions/"))).toBe(false);
  });

  it.each(["after success", "during the final check snapshot", "during PATCH", "during PATCH with lost response", "during PATCH with rejected correction"])("invalidates the group on platform approval dismissal %s", async timing => {
    const { h, state, checks, fetch } = queue(true, true, true);
    await h(request);
    expect(checks[0]).toMatchObject({ head_sha: sha, status: "in_progress" });
    expect(fetch.requests.some(r => r.url.pathname === "/internal/approvals/involvement")).toBe(true);
    state.status = "completed";
    state.conclusion = "success";
    const dismissApproval = async () => {
      state.reviewState = "DISMISSED";
      await h({
        ...common, kind: "pull_request_review.dismissed", delivery: "dismissal", sender: maintainer,
        review: { pr: 5, state: "dismissed", user_id: maintainer.id, commit_id: HEAD },
      });
    };
    if (timing === "after success") {
      await h(completion);
      expect(checks[0]).toMatchObject({ status: "completed", conclusion: "success" });
      await dismissApproval();
    } else if (timing.startsWith("during PATCH")) {
      state.beforePatch = async () => {
        state.beforePatch = async () => {};
        await dismissApproval();
      };
      if (timing === "during PATCH with lost response") {
        state.loseSuccessPatchResponse = true;
        await expect(h(completion)).rejects.toThrow("Connection reset after success PATCH");
      } else if (timing === "during PATCH with rejected correction") {
        state.rejectCorrection = true;
        await expect(h(completion)).rejects.toMatchObject({ status: 503 });
        expect(checks[0]!.conclusion).toBe("success");
        state.rejectCorrection = false;
        state.reviewState = "APPROVED";
        state.hideOriginal = true;
        await expect(h(completion)).rejects.toThrow("queue correction not yet visible");
        state.hideOriginal = false;
        await h(completion);
      } else {
        await h(completion);
      }
      expect(checks[0]!.conclusion).toBe("failure");
    } else {
      let snapshots = 0;
      state.afterCheckSnapshot = async () => {
        if (++snapshots !== 2) return;
        state.afterCheckSnapshot = async () => {};
        await dismissApproval();
      };
      await h(completion);
      expect(checks[0]!.conclusion).not.toBe("success");
    }
    const failure = { name: "shrincs-gate", status: "completed", conclusion: "failure" };
    expect(checks.slice(1)).toMatchObject([
      { ...failure, head_sha: sha },
      { ...failure, head_sha: HEAD, output: { summary: expect.stringContaining("platform-approval-required") } },
    ]);

    // Even a stale approved review read must not revive this SHA on redelivery or rerun.
    state.reviewState = "APPROVED";
    await h(completion);
    state.attempt = 2;
    await h(workflowEvent(2, "completed"));
    expect(checks).toHaveLength(3);
    expect(checks[1]).toMatchObject({ ...failure, head_sha: sha });
    expect(checks[0]!.conclusion).not.toBe("success");
  });

  it("serializes duplicate requests and completions for a single attempt", async () => {
    const { h, checks, state } = queue();
    let conflicts = 0;
    state.afterCheckSnapshot = async () => {
      await expect(h(checks.length ? completion : request)).rejects.toThrow("already being verified");
      conflicts++;
    };
    await h(request);
    expect(checks.map(c => c.status)).toEqual(["in_progress"]);
    state.status = "completed";
    state.conclusion = "success";
    await h(completion);
    expect(conflicts).toBeGreaterThanOrEqual(2);
    expect(checks.map(c => c.conclusion)).toEqual(["success"]);
  });

  it("does not reuse an older success if a rerun is ahead of the checks list", async () => {
    const { h, checks, state } = queue();
    await h(request);
    state.status = "completed";
    state.conclusion = "success";
    state.hideNewest = true;
    await h(workflowEvent(2, "in_progress"));
    state.hideNewest = false;
    await h(completion);
    expect(checks[0]).not.toHaveProperty("conclusion");
    state.attempt = 2;
    state.conclusion = "failure";
    state.afterCheckSnapshot = async () => { state.hideNewest = true; };
    await expect(h(workflowEvent(2, "completed"))).rejects.toThrow("new queue check not yet visible");
    state.afterCheckSnapshot = async () => {};
    state.hideNewest = false;
    await h(workflowEvent(2, "completed"));
    expect(checks.map(c => c.conclusion)).toEqual([undefined, "failure"]);
  });

  it("waits for lease verification even after CI succeeds, then recovers on retry", async () => {
    const { h, checks, state } = queue();
    await h(request);
    state.status = "completed";
    state.conclusion = "success";
    state.leaseUnavailable = true;
    await expect(h(completion)).rejects.toThrow("queued PR lease unverified");
    expect(checks[0]).not.toHaveProperty("conclusion");
    state.leaseUnavailable = false;
    await h(completion);
    expect(checks[0]).toMatchObject({ conclusion: "success" });
  });

  it.each([true, false])("never publishes a PR or review gate for a queue tip, even with a stale webhook head (verification %s)", async enabled => {
    const { h, checks, state } = queue(true, enabled);
    state.tip = HEAD;
    const ev = prEvent();
    ev.pr!.head_sha = MAIN;
    await h(ev);
    await h({ ...common, kind: "pull_request_review.submitted", review: { pr: 5, state: "approved", user_id: 7, commit_id: MAIN } });
    expect(checks).toHaveLength(0);
  });

  it("keeps a gate failure binding even with green CI", async () => {
    const { h, checks, state } = queue(false);
    state.status = "completed";
    state.conclusion = "success";
    await h(request);
    expect(checks[0]).toMatchObject({ conclusion: "failure" });
  });

  it("never updates foreign or superseded checks and ignores destroyed or unrelated events", async () => {
    const { h, checks, state, queueStore, fetch } = queue();
    await h({ ...request, kind: "merge_group.destroyed" });
    await h(workflowEvent(3, "completed", "pull_request"));
    expect(queueStore.objects.size).toBe(0);
    expect(fetch.requests).toHaveLength(0);
    expect(checks).toHaveLength(0);
    await h(request);
    checks[0]!.app = { id: 999 };
    state.status = "completed";
    state.conclusion = "success";
    await h(completion);
    expect(checks[1]).toMatchObject({ conclusion: "success", app: { id: 6153614 } });
    checks[0]!.app = { id: 6153614 };
    await h(workflowEvent(1, "completed", "pull_request"));
    state.head = MAIN;
    await expect(h(completion)).rejects.toThrow("conflicting queue check identity");
    state.head = HEAD;
    state.live = false;
    expect(await h(completion)).toMatchObject({ skipped: "inactive-group" });
    expect(checks).toHaveLength(2);
    expect(checks[0]).not.toHaveProperty("conclusion");
  });
});

describe("hygiene main", () => {
  it("exports REQUIRED_ENV", () => {
    expect(REQUIRED_ENV).toEqual(["CONTENT_REPO", "TASK_API_BASE", "INTERNAL_HMAC_SECRET_ARN", "BROKER_FUNCTION_NAME", "AWS_REGION"]);
    expect(() => configFromEnv({ ...env, BROKER_FUNCTION_NAME: "" })).toThrow(/BROKER_FUNCTION_NAME/);
  });

  it("evaluates a leased finding PR end to end: trusted policy from main, head tarball, check run, labels, signed intake", async () => {
    const s = setup();
    const r = await s.h(prEvent());
    expect(r).toEqual({ evaluated: [5], closed: [], intake: ["FND-000005"] });
    expect(s.broker.calls[0]).toMatchObject({ name: "shrincs-review-broker-hygiene", payload: { action: "token" } });
    expect(s.gh.checks).toEqual([expect.objectContaining({ name: "shrincs-gate", head_sha: HEAD, status: "completed", conclusion: "success" })]);
    // Differential labels: the stale hygiene label goes; triage:* is never touched.
    expect(s.gh.labels).toEqual([{ remove: "hygiene:lease-unverified" }]);
    expect(s.api.events).toHaveLength(1);
    expect(s.api.events[0]!.delivery).toBe("4f6c1d7e-0000-1111-2222-333344445555-hyg");
    expect(s.api.events[0]!.body).toMatchObject({ type: "pr.opened", pr: 5, submission_gate: "passed", finding: { id: "FND-000005" } });
    // No PR comments, and the token never left the API origin.
    expect(s.f.requests.some((q) => q.url.pathname.endsWith("/comments"))).toBe(false);
    expect(s.f.requests.filter((q) => q.url.origin !== GH).every((q) => q.headers.authorization === undefined)).toBe(true);
    // Scratch trees are cleaned up.
    await new Promise((res) => setTimeout(res, 20));
    expect(readdirSync(s.scratchDir).filter((d) => d.startsWith("tree-"))).toEqual([]);
  });

  it("checks a rename's old path, refuses symlinks and unreadable paths, and fails a cut-short file list", async () => {
    const f = (filename: string, status = "added", previous_filename?: string) => ({ filename, status, additions: 1, deletions: 0, changes: 1, previous_filename });
    const s = setup(true, {
      files: [
        f("findings/FND-000005/finding.md"),
        // Moved out of a platform path into an allowed record path: only the new path used to be checked.
        f("findings/FND-000005/evidence/app.md", "renamed", "api/src/app.ts"),
        f("findings/FND-000005/evidence/link.md"),
        f("findings/FND-000005/evidence/sub"),
      ],
      extra: [
        { name: "findings/FND-000005/evidence/app.md", data: "moved\n", type: "0" },
        { name: "findings/FND-000005/evidence/link.md", data: "", type: "2" }, // symlink
      ],
    });
    await s.h(prEvent());
    const summary = (s.gh.checks[0] as { conclusion: string; output: { summary: string } });
    expect(summary.conclusion).toBe("failure");
    expect(summary.output.summary).toContain("platform-approval-required");
    expect(summary.output.summary).toContain('- paths.not-allowed "api/src/app.ts"');
    expect(summary.output.summary).toContain('- paths.special "findings/FND-000005/evidence/link.md"');
    expect(summary.output.summary).toContain('- paths.unreadable "findings/FND-000005/evidence/sub"');
    expect(s.api.events.map((e) => [e.body.checks, e.body.submission_gate])).toEqual([["failing", undefined]]); // no intake

    const cut = setup(true, { changedFiles: 3001 });
    await cut.h(prEvent());
    const c = cut.gh.checks[0] as { conclusion: string; output: { summary: string } };
    expect(c.conclusion).toBe("failure");
    expect(c.output.summary).toContain('- paths.incomplete "files"');
    expect(c.output.summary).toContain("platform-approval-required");
  });

  // ADR 0016: tree-wide rules apply to the MERGED tree. The head tree alone is what a stale branch looks like.
  describe("validates the merge result, not the bare head", () => {
    const WORDS = ["counter", "fallback", "merkle", "tweak", "chain", "leaf", "root", "index", "nonce", "digest", "batch", "path"];
    const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
    const base = readFileSync(join(FIXTURE, "findings/FND-000005/finding.md"), "utf8");
    /** FND-000005's fixture text as record `id`, created `back` days ago, carrying follow-ups `ns` by the same author. */
    const finding = (id: string, back: number, ns: number[]) => base
      .replace("id: FND-000005", `id: ${id}`)
      .replace(/^title: .*$/m, `title: Distinct fixture claim ${id} about ${WORDS[ns[0]! % 12]} handling`)
      .replace(/^created: .*$/m, `created: ${day(back)}`).replace(/^updated: .*$/m, `updated: ${day(back)}`)
      .replace(/^claimed_severity:/m, `follow_ups:\n${ns.map((n) => `  - title: "Follow-up ${n}: does ${WORDS[n % 12]} handling ${n} hold under restore?"\n    question: "Question number ${n} about a distinct property ${"abcdefghijklmnopqrstuvwxyz"[n % 26]}${n} of the scheme."\n    why: "It sits outside the scope of this lease."\n    targets: [CON-merkle-tree]`).join("\n")}\nclaimed_severity:`);
    // The PR's own record asks three follow-up questions; on its own branch that is within every limit.
    const own = { name: "findings/FND-000005/finding.md", data: finding("FND-000005", 0, [1, 2, 3]), type: "0" };
    // `main` has since gained nine more follow-ups by the same person (three merged records): twelve in the window.
    // The limit in force is 200 (ADR 0037); these tests keep the 10 they were written for, to show the merged tree is
    // what the trusted policy is applied to.
    const rates = (yaml: string) => {
      expect(yaml).toContain("per_person_window: 200,");
      return yaml.replace("per_person_window: 200,", "per_person_window: 10,");
    };
    const onMain = [["FND-000101", [4, 5, 6]], ["FND-000102", [7, 8, 9]], ["FND-000103", [10, 11, 12]]].map(([id, ns]) => ({ name: `findings/${id}/finding.md`, data: finding(id as string, 1, ns as number[]) }));
    const check = (s: ReturnType<typeof setup>) => s.gh.checks[0] as { conclusion: string; output: { summary: string } } | undefined;
    const tarballs = (s: ReturnType<typeof setup>) => s.f.requests.filter((q) => q.url.pathname.includes("/tarball/")).map((q) => q.url.pathname.split("/").pop());

    it("passes when the merge result is clean, validating the test merge commit", async () => {
      const s = setup(true, { extra: [own] });
      await s.h(prEvent());
      expect(check(s)?.output.summary).toContain("reasons: ok\nerrors: 0");
      expect(tarballs(s).sort()).toEqual([HEAD, MERGE]);
      expect(s.f.requests.some((q) => q.url.pathname.endsWith(`/git/commits/${MERGE}`))).toBe(true);
    });
    it("fails a stale branch that is only over the follow-up rate limit once merged (the case of PRs 557, 569, 573, 585, 591, 600)", async () => {
      const s = setup(true, { extra: [own], mergeExtra: onMain, rates });
      const r = await s.h(prEvent()) as HygieneResult;
      expect(check(s)?.conclusion).toBe("failure");
      expect(check(s)?.output.summary).toContain("reasons: schema");
      expect(check(s)?.output.summary).toContain("- follow-up.rate-limit ");
      expect(r.closed).toEqual([]);
      expect(r.intake).toEqual([]);
    });
    it("uses the test merge even when GitHub built it on an older base commit (the tree CI's check ran on)", async () => {
      const s = setup(true, { extra: [own], mergeExtra: onMain, rates, mergeParents: ["9".repeat(40), HEAD] });
      await s.h(prEvent());
      expect(check(s)?.output.summary).toContain("- follow-up.rate-limit ");
    });
    it("waits for GitHub to compute the test merge, then validates it", async () => {
      const s = setup(true, { extra: [own], mergeExtra: onMain, rates, mergeable: [{ mergeable: null, merge_commit_sha: null }, { mergeable: null, merge_commit_sha: MERGE }, { mergeable: true, merge_commit_sha: MERGE }] });
      await s.h(prEvent());
      expect(check(s)?.output.summary).toContain("- follow-up.rate-limit ");
    });
    it.each([
      ["GitHub has not computed it", { mergeable: [{ mergeable: null, merge_commit_sha: null }] }],
      ["the test merge is of an older head", { mergeParents: [MAIN, "9".repeat(40)] }],
    ])("posts nothing and fails the invocation (so it is retried) when %s", async (_why, o) => {
      const s = setup(true, { extra: [own], ...o });
      await expect(s.h(prEvent())).rejects.toThrow("hygiene: merge result of PR 5 not yet available");
      expect(s.gh.checks).toEqual([]);
      expect(s.gh.closed).toEqual([]);
      expect(s.api.events).toEqual([]);
      expect(tarballs(s)).not.toContain(MERGE);
    });
    it("fails, without closing, a PR that conflicts with its base; the head tree is still validated", async () => {
      const s = setup(true, { extra: [own], mergeable: [{ mergeable: false, merge_commit_sha: MERGE }] });
      const r = await s.h(prEvent()) as HygieneResult;
      expect(check(s)?.conclusion).toBe("failure");
      expect(check(s)?.output.summary).toContain('- tree.merge-conflict "merge"');
      expect(r.closed).toEqual([]);
      expect(tarballs(s)).toEqual([HEAD]);
    });
    it("validates the merge group's own commit for a merge group, without asking for a test merge", async () => {
      const group = "a".repeat(40);
      const s = setup(true, { extra: [own], mergeExtra: onMain, mergeable: [{ mergeable: null, merge_commit_sha: null }] });
      const rules = (r: FakeRequest) => (r.url.pathname.endsWith("/rules/branches/main") ? jsonResponse([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "ci-merge-group", integration_id: 15368 }] } }]) : undefined);
      const f = fakeFetch(rules, s.gh.route, s.api.route);
      const h = makeHygieneHandler(configFromEnv(env), { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: new FakeInvoker(), tokens: new StaticTokenSource("ghs_hygiene"), fetch: f, sleep: async () => {}, scratchDir: s.scratchDir, logger: quiet });
      await h({ kind: "merge_group.checks_requested", delivery: "d-mg", repo: REPO, sender: { id: null, login: null }, merge_group: { head_sha: group, head_ref: `refs/heads/gh-readonly-queue/main/pr-5-${MAIN}` } } as NormalizedEvent);
      expect(s.gh.checks).toEqual([expect.objectContaining({ head_sha: group, external_id: "merge-group", conclusion: "failure" })]);
      expect((s.gh.checks[0] as { output: { summary: string } }).output.summary).toContain("pr 5: schema");
      expect(f.requests.filter((q) => q.url.pathname.includes("/tarball/")).map((q) => q.url.pathname.split("/").pop()).sort()).toEqual([group, HEAD]);
    });
  });

  it("closes with no-lease (PATCH state=closed, no comment) when the lease is invalid", async () => {
    const s = setup(false);
    const r = await s.h(prEvent());
    expect((r as HygieneResult).closed).toEqual([5]);
    expect(s.gh.closed).toEqual([5]);
    expect(s.api.events).toEqual([]);
  });

  it("after a merged PR, runs the gate again for the author's PR that waits on the open-PR limit, counting from the issues listing", async () => {
    const closedEvent = { ...prEvent("pull_request.closed"), pr: { ...prEvent().pr!, number: 3, state: "closed", merged: true } };
    const limit = loadPolicy(ROOT).tiers.tiers.T1!.open_prs;
    // Still over the limit: the waiting PR fails again, keeps its label and stays open.
    const over = setup(true, { openPrs: [5, ...Array.from({ length: limit }, (_, i) => 20 + i)] });
    expect(await over.h(closedEvent)).toEqual({ evaluated: [5], closed: [], intake: [] });
    expect(over.gh.checks).toEqual([expect.objectContaining({ head_sha: HEAD, conclusion: "failure", external_id: "pr:5" })]);
    expect((over.gh.checks[0] as { output: { summary: string } }).output.summary).toContain(`note: limit-open-prs: the author has ${limit + 1} open pull requests and the limit is ${limit}.`);
    expect(over.gh.labels).toContainEqual({ add: ["hygiene:open-pr-limit"] });
    expect(over.gh.closed).toEqual([]);
    // Back under the limit: it passes. No close, no intake, and the search index is not asked.
    const under = setup(true, { openPrs: [5, 20] });
    expect(await under.h(closedEvent)).toEqual({ evaluated: [5], closed: [], intake: [] });
    expect(under.gh.checks).toEqual([expect.objectContaining({ head_sha: HEAD, conclusion: "success", external_id: "pr:5" })]);
    expect(under.gh.closed).toEqual([]);
    expect(under.api.events).toEqual([]);
    const issueQueries = under.f.requests.filter((r) => r.url.pathname === `/repos/${REPO}/issues`).map((r) => [r.url.searchParams.get("creator"), r.url.searchParams.get("labels")]);
    expect(issueQueries).toEqual([["alice", "hygiene:open-pr-limit"], ["alice", null]]);
    expect(under.f.requests.some((r) => r.url.pathname === "/search/issues")).toBe(false);
    // Nothing waits: one listing call and nothing else is evaluated.
    const none = setup(true, { openPrs: [20] });
    expect(await none.h(closedEvent)).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(none.gh.checks).toEqual([]);
  });

  it("ignores events for other repositories and acknowledges SQS batches", async () => {
    const s = setup();
    expect(await s.h({ ...prEvent(), repo: "other/repo" })).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(await s.h({ Records: [{ messageId: "m", body: "{}" }] })).toEqual({ batchItemFailures: [] });
    expect(s.f.requests).toEqual([]);
  });

  it("uses a static token source when given (no broker)", async () => {
    const gh = github();
    const api = taskApi();
    const h = makeHygieneHandler(configFromEnv(env), { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: new FakeInvoker(), tokens: new StaticTokenSource("ghs_hygiene"), fetch: fakeFetch(gh.route, api.route), sleep: async () => {}, scratchDir: mkdtempSync(join(tmpdir(), "hyg-")), logger: quiet });
    expect(((await h(prEvent("pull_request.synchronize"))) as HygieneResult).evaluated).toEqual([5]);
    expect(api.events[0]!.body.type).toBe("pr.synchronized");
  });

  // Staging, session 3: `GET .../git/ref/heads/main -> 404` before main exists made every event a FunctionError
  // (plus two async retries). Now: one structured warn line and a clean, neutral result; nothing is touched.
  for (const status of [404, 409]) {
    it(`finishes cleanly with hygiene.base-missing when main does not exist yet (${status})`, async () => {
      const gh = github();
      const api = taskApi();
      const lines: { level: string; msg: string; data?: Record<string, unknown> }[] = [];
      const logger = { ...quiet, warn: (msg: string, data?: Record<string, unknown>) => void lines.push({ level: "warn", msg, data }), error: (msg: string, data?: Record<string, unknown>) => void lines.push({ level: "error", msg, data }) };
      const missing = (r: FakeRequest) => (r.url.pathname === `/repos/${REPO}/git/ref/heads/main` ? jsonResponse({ message: status === 404 ? "Not Found" : "Git Repository is empty." }, status) : undefined);
      const f = fakeFetch(missing, gh.route, api.route);
      const h = makeHygieneHandler(configFromEnv(env), { secrets: new StaticSecrets({ "arn:hmac": HMAC }), invoker: new FakeInvoker(), tokens: new StaticTokenSource("ghs_hygiene"), fetch: f, sleep: async () => {}, scratchDir: mkdtempSync(join(tmpdir(), "hyg-")), logger: logger as never });
      expect(await h(prEvent())).toEqual({ evaluated: [], closed: [], intake: [], skipped: "base-missing" });
      expect(lines).toEqual([{ level: "warn", msg: "hygiene.base-missing", data: expect.objectContaining({ branch: "main", status, pr: 5 }) }]);
      expect(gh.checks).toEqual([]);
      expect(gh.labels).toEqual([]);
      expect(gh.closed).toEqual([]);
      expect(api.events).toEqual([]);
      expect(f.requests).toHaveLength(1); // only the ref lookup; it is not retried
    });
  }
});
