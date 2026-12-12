// Issue 767: a finding PR filed under a lease on the standing `unsolicited-finding` task. The task's ID is that
// literal (api/src/tasks.ts UNSOLICITED), so the template's branch `t/<TASK-id>/<lease-number>/<FND-id>` and trailer
// `Task: <TASK-id>` carry it. End to end: a real Task API issues the lease and reserves the FND ID, the hygiene
// handler verifies that lease through the real internal route, and shrincs-gate evaluates the PR.
import { describe, expect, it } from "vitest";
import { loadPolicy } from "../../../checker/src/policy.ts";
import { checkCommits, checkMainCommits, checkPrNaming, parseBranch } from "../../../checker/src/pr.ts";
import { AGENT, makeEnv, type TestEnv } from "../../../api/test/helpers.ts";
import { makeTaskApiPort, PeopleCache, type TrustedConfig } from "../hygiene/adapters.ts";
import { CHECK_NAME, handleHygiene, type GithubPort, type HygieneDeps, type PrDetails } from "../hygiene/handler.ts";
import type { GitHubClient } from "../lib/github.ts";
import { TaskApiClient } from "../lib/task-api.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const AUTHOR = 4242;
const TICK = "- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";

function clientFor(env: TestEnv): TaskApiClient {
  return new TaskApiClient({
    base: "https://api.shrincs.test", secret: async () => env.hmacKey, now: () => env.clock.now(), sleep: async () => {}, retries: 0,
    fetch: async (url, init) => {
      const u = new URL(url);
      return env.app.request(`${u.pathname}${u.search}`, init);
    },
  });
}

async function unsolicitedLease(env: TestEnv): Promise<{ lease: string; digits: string; fnd: string }> {
  const t = await env.signIn(AUTHOR, "finder");
  await env.req("PUT", "/api/v1/me/profile", { token: t, body: { capability: { tracks: ["cryptography"], tools: [] } } });
  const r = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "unsolicited-finding" } })).json()) as { lease: { id: string; kind: string; reserved_ids: string[] } };
  expect(r.lease.kind).toBe("unsolicited-finding");
  const fnd = r.lease.reserved_ids.find((id) => id.startsWith("FND-"));
  if (!fnd) throw new Error("no FND ID reserved");
  return { lease: r.lease.id, digits: String(Number(r.lease.id.slice(4))), fnd };
}

interface PrShape { branch: string; title: string; task: string; trailer: string; fnd: string; lease: string }

function deps(env: TestEnv, s: PrShape) {
  const calls: { checks: { conclusion: string; output: { summary: string } }[]; closed: [number, string][]; events: Record<string, unknown>[] } = { checks: [], closed: [], events: [] };
  const path = `findings/${s.fnd}/finding.md`;
  const finding = `---\nid: ${s.fnd}\ntask: ${s.task}\nlease: ${s.lease}\ntitle: A short claim\nclaim: The bound is loose.\nfinding_type: sec\nclaimed_severity: low\n---\nDetails.\n`;
  const body = "## Record\n\n```\ntask: " + s.task + "\nlease: " + s.lease + "\nfinding: " + s.fnd + "\nreview: none\nsubject: none\n```\n\n" + TICK;
  const pr: PrDetails = { number: 77, head_sha: "b".repeat(40), head_ref: s.branch, title: s.title, body, author_id: AUTHOR, author_login: "finder", changed_files: 1, state: "open" };
  const github: GithubPort = {
    getPr: async () => pr,
    listCommits: async () => [{ sha: "c".repeat(40), message: `${s.title}\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: ${s.trailer}\nSigned-off-by: A <4242+finder@users.noreply.github.com>\n` }],
    listFiles: async () => [{ path, status: "added", bytes: finding.length }],
    readFile: async (_sha, p) => (p === path ? finding : undefined),
    listApprovals: async () => [],
    prsForMergeGroup: async () => [77],
    isMaintainer: async () => false,
    postCheckRun: async (r) => void calls.checks.push(r),
    setLabels: async () => {},
    close: async (n, reason) => void calls.closed.push([n, reason]),
  };
  const trusted = { sha: "x", policy, governance: { maintainers: [], badges: [], exceptions: [], conflicts: [] } } as unknown as TrustedConfig;
  const gh = { repo: "shrincsnet/shrincs.review", searchIssuesCount: async () => 1 } as unknown as GitHubClient;
  const ev = { delivery: "d-767" } as NormalizedEvent;
  const real = makeTaskApiPort(clientFor(env), gh, new PeopleCache(), trusted, ev);
  const api = { ...real, postEvent: async (e: Record<string, unknown>) => (calls.events.push(e), real.postEvent(e)) };
  const d: HygieneDeps = { policy, github, api, isQueueTip: async () => false, validateTree: async () => [], repoUrl: "https://github.com/shrincsnet/shrincs.review" };
  const event: NormalizedEvent = {
    kind: "pull_request.opened", delivery: "d-767", repo: "shrincsnet/shrincs.review", sender: { id: AUTHOR, login: "finder" },
    pr: { number: 77, head_sha: pr.head_sha, base_ref: "main", head_ref: s.branch, head_repo: "finder/shrincs.review", title: s.title, author_id: AUTHOR, author_login: "finder", state: "open", merged: false, merge_commit_sha: null },
  };
  return { d, event, calls };
}

describe("unsolicited-finding PRs (issue 767)", () => {
  it("a finding PR in the template's form passes shrincs-gate, records intake and links the lease", async () => {
    const env = makeEnv();
    const { lease, digits, fnd } = await unsolicitedLease(env);
    const { d, event, calls } = deps(env, {
      branch: `t/unsolicited-finding/${digits}/${fnd}`, title: `${fnd} sec: a short claim summary`,
      task: "unsolicited-finding", trailer: "unsolicited-finding", fnd, lease,
    });
    const r = await handleHygiene(event, d);
    expect(calls.checks).toHaveLength(1);
    expect(calls.checks[0]).toMatchObject({ name: CHECK_NAME, conclusion: "success" });
    expect(calls.checks[0]?.output.summary).toContain("errors: 0");
    expect(calls.closed).toEqual([]);
    expect(r.intake).toEqual([fnd]);
    expect(calls.events[0]).toMatchObject({ type: "pr.opened", pr: 77, lease, submission_gate: "passed", finding: { id: fnd } });
    expect(env.ctx.db.prepare("SELECT state FROM intake WHERE id = ?").get(fnd)).toMatchObject({ state: "intake" });
    expect(env.ctx.db.prepare("SELECT lease FROM prs WHERE pr = 77").get()).toMatchObject({ lease });
  });

  it("the lease number may carry the LSE- prefix, as on other finding branches", async () => {
    const env = makeEnv();
    const { lease, fnd } = await unsolicitedLease(env);
    const { d, event, calls } = deps(env, {
      branch: `t/unsolicited-finding/${lease}/${fnd}`, title: `${fnd} sec: a short claim summary`,
      task: "unsolicited-finding", trailer: "unsolicited-finding", fnd, lease,
    });
    await handleHygiene(event, d);
    expect(calls.checks[0]).toMatchObject({ conclusion: "success" });
  });

  it("an FND ID the lease did not reserve closes the PR with no-lease", async () => {
    const env = makeEnv();
    const { lease, digits } = await unsolicitedLease(env);
    const other = "FND-999999";
    const { d, event, calls } = deps(env, {
      branch: `t/unsolicited-finding/${digits}/${other}`, title: `${other} sec: a short claim summary`,
      task: "unsolicited-finding", trailer: "unsolicited-finding", fnd: other, lease,
    });
    const r = await handleHygiene(event, d);
    expect(calls.checks[0]).toMatchObject({ conclusion: "failure" });
    expect(calls.closed).toEqual([[77, "no-lease"]]);
    expect(r.intake).toEqual([]);
  });

  it("the trailer must name the branch's task: `Task: none` or another task fails pr.trailer-task", async () => {
    const env = makeEnv();
    const { lease, digits, fnd } = await unsolicitedLease(env);
    for (const trailer of ["none", "TASK-000001"]) {
      const { d, event, calls } = deps(env, {
        branch: `t/unsolicited-finding/${digits}/${fnd}`, title: `${fnd} sec: a short claim summary`,
        task: "unsolicited-finding", trailer, fnd, lease,
      });
      await handleHygiene(event, d);
      expect(calls.checks[0]?.conclusion, trailer).toBe("failure");
      expect(calls.checks[0]?.output.summary, trailer).toContain("pr.trailer-task");
    }
  });
});

describe("naming and trailers for the unsolicited-finding task ID", () => {
  const msg = (task: string) => `x\n\nAgent: a/b\nTask: ${task}\nSigned-off-by: A <a@b.c>\n`;

  it("parses the finding branch with the literal task ID; no other row accepts it", () => {
    expect(parseBranch("t/unsolicited-finding/12/FND-000123")).toEqual({ kind: "finding", task: "unsolicited-finding", lease: "LSE-000012", finding: "FND-000123" });
    expect(parseBranch("t/unsolicited-finding/12")).toBeUndefined();
    expect(parseBranch("t/unsolicited-findings/12/FND-000123")).toBeUndefined();
    expect(parseBranch("t/other-task/12/FND-000123")).toBeUndefined();
  });

  it("the PR form's task must agree with the branch", () => {
    const b = "t/unsolicited-finding/12/FND-000123";
    const title = "FND-000123 sec: a claim";
    expect(checkPrNaming(b, title, { task: "unsolicited-finding", lease: "12", finding: "FND-000123" })).toEqual([]);
    expect(checkPrNaming(b, title, { task: "TASK-000001" }).map((i) => i.rule)).toEqual(["pr.id-mismatch"]);
  });

  it("`Task: unsolicited-finding` is accepted only where the branch names that task", () => {
    expect(checkCommits([{ message: msg("unsolicited-finding") }], parseBranch("t/unsolicited-finding/12/FND-000123"))).toEqual([]);
    expect(checkCommits([{ message: msg("unsolicited-finding") }], parseBranch("t/TASK-000001/12/FND-000123")).map((i) => i.rule)).toEqual(["pr.trailer-task"]);
    expect(checkCommits([{ message: msg("unsolicited-finding") }], parseBranch("p/some-proposal")).map((i) => i.rule)).toEqual(["pr.trailer-task"]);
    expect(checkCommits([{ message: msg("unsolicited") }]).map((i) => i.rule)).toEqual(["pr.trailer-task"]);
  });

  it("the post-merge trailer audit accepts it on main", () => {
    expect(checkMainCommits([{ message: `FND-000123 sec: a claim (#9)\n\nAgent: a/b\nTask: unsolicited-finding\n\nSigned-off-by: A <a@b.c>\n` }])).toEqual([]);
  });
});
