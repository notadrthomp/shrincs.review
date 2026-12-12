import { describe, expect, it } from "vitest";
import { loadGovernance } from "../../../checker/src/loader.ts";
import { loadPolicy } from "../../../checker/src/policy.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { BudgetExhaustedError } from "../lib/github.ts";
import { CHECK_NAME, RECHECK_DEADLINE_MS, RECHECK_MAX, formLeaseId, handleHygiene, parsePrForm, type GithubPort, type HygieneDeps, type PrDetails, type TaskApiPort } from "../hygiene/handler.ts";
import { normalize, routesFor, sideRoutesFor } from "../webhook-ingest/core.ts";

const policy = loadPolicy(new URL("../../..", import.meta.url).pathname);
const FORM = "## Record\n\n```\ntask: TASK-000001\nlease: 7\nfinding: FND-000010\nreview: none\nsubject: none\n```\n\n- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
const MSG = "FND-000010 sec: claim\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: TASK-000001\nSigned-off-by: A <a@users.noreply.github.com>\n";
const FINDING = "---\nid: FND-000010\ntitle: A short claim\nclaim: The bound is loose.\nfinding_type: sec\nclaimed_severity: low\n---\nDetails.\n";

function fake(over: { pr?: Partial<PrDetails>; api?: Partial<TaskApiPort>; gh?: Partial<GithubPort> } = {}) {
  const calls: { checks: unknown[]; labels: unknown[]; closed: [number, string][]; events: Record<string, unknown>[] } = { checks: [], labels: [], closed: [], events: [] };
  const pr: PrDetails = { number: 5, head_sha: "b".repeat(40), head_ref: "t/TASK-000001/7/FND-000010", title: "FND-000010 sec: a short claim summary", body: FORM, author_id: 42, author_login: "alice", changed_files: 1, ...over.pr };
  const github: GithubPort = {
    getPr: async () => pr,
    listCommits: async () => [{ sha: "c".repeat(40), message: MSG }],
    listFiles: async () => [{ path: "findings/FND-000010/finding.md", status: "added", bytes: 300 }],
    readFile: async (_sha, path) => (path === "findings/FND-000010/finding.md" ? FINDING : undefined),
    listApprovals: async () => [],
    prsForMergeGroup: async () => [5],
    isMaintainer: async () => false,
    postCheckRun: async (r) => void calls.checks.push(r),
    setLabels: async (_n, c) => void calls.labels.push(c),
    close: async (n, reason) => void calls.closed.push([n, reason]),
    ...over.gh,
  };
  const api: TaskApiPort = {
    verifyLease: async () => ({ valid: true, reason: "ok", in_grace: false, kind: "area-review", reserved_ids: ["FND-000010"] }),
    postEvent: async (ev) => void calls.events.push(ev),
    person: async () => ({ tier: "T1", open_prs: 1 }),
    approvers: async () => [],
    ...over.api,
  };
  const deps: HygieneDeps = { policy, github, api, isQueueTip: async () => false, validateTree: async () => [], repoUrl: "https://github.com/example/repo" };
  return { deps, calls };
}

const ev = (kind = "pull_request.opened"): NormalizedEvent => ({
  kind, delivery: "d1", repo: "example/repo", sender: { id: 42, login: "alice" },
  pr: { number: 5, head_sha: "b".repeat(40), base_ref: "main", head_ref: "t/TASK-000001/7/FND-000010", head_repo: "alice/repo", title: "x", author_id: 42, author_login: "alice", state: "open", merged: false, merge_commit_sha: null },
});

describe("parsePrForm", () => {
  it("reads the template's fenced fields and drops `none`", () => {
    expect(parsePrForm(FORM)).toEqual({ task: "TASK-000001", lease: "7", finding: "FND-000010" });
    expect(parsePrForm("no blocks here")).toEqual({});
  });
});

describe("hygiene handler", () => {
  it.each(["queue-tip", "lookup-error"])("keeps PR labels, intake and closure without publishing a check: %s", async (mode) => {
    const head = "a".repeat(40); // The current PR head differs from the webhook SHA.
    const error = new Error("Queue tip lookup failed");
    const valid = fake({ pr: { head_sha: head } });
    const invalid = fake({ pr: { head_sha: head, body: null } });
    for (const { deps, calls } of [valid, invalid]) {
      deps.isQueueTip = async (sha) => {
        if (mode === "lookup-error") throw error;
        return sha === head;
      };
      const result = handleHygiene(ev("pull_request.synchronize"), deps);
      if (mode === "lookup-error") await expect(result).rejects.toBe(error);
      else await expect(result).resolves.toMatchObject({ evaluated: [5], skipped: "queue-tip" });
      expect(calls.checks).toEqual([]);
    }
    expect(valid.calls.labels[0]).toMatchObject({ remove: expect.arrayContaining(["hygiene:lease-unverified"]) });
    expect(valid.calls.events).toEqual([expect.objectContaining({ type: "pr.synchronized", submission_gate: "passed" })]);
    expect(invalid.calls.closed).toEqual([[5, "no-form"]]);
    expect(invalid.calls.events).toEqual([]);
  });
  it("posts a passing shrincs-gate check and an intake event for a valid leased finding PR", async () => {
    const { deps, calls } = fake();
    const r = await handleHygiene(ev(), deps);
    expect(r.intake).toEqual(["FND-000010"]);
    expect(calls.checks).toHaveLength(1);
    expect(calls.checks[0]).toMatchObject({ name: CHECK_NAME, external_id: "pr:5", conclusion: "success" });
    expect(calls.closed).toEqual([]);
    expect(calls.events[0]).toMatchObject({ type: "pr.opened", pr: 5, submission_gate: "passed", finding: { id: "FND-000010", claimed_severity: "low" } });
  });
  it("closes with no-lease and records no intake when the lease is invalid", async () => {
    const { deps, calls } = fake({ api: { verifyLease: async () => ({ valid: false, reason: "lease-expired", kind: "area-review" }) } });
    const r = await handleHygiene(ev(), deps);
    expect(calls.closed).toEqual([[5, "no-lease"]]);
    expect(r.intake).toEqual([]);
    expect(calls.events).toEqual([]);
  });
  it("marks lease-unverified and never closes when the Task API is unreachable (REQ-564)", async () => {
    const down = async () => { throw new Error("ECONNREFUSED"); };
    const { deps, calls } = fake({ api: { verifyLease: down, person: down, postEvent: down } });
    const r = await handleHygiene(ev(), deps);
    expect(calls.closed).toEqual([]);
    expect(calls.labels[0]).toMatchObject({ add: ["hygiene:lease-unverified"] });
    expect(r.intake).toEqual([]);
  });
  it("closes a blank-body PR with no-form (REQ-721)", async () => {
    const { deps, calls } = fake({ pr: { body: null } });
    await handleHygiene(ev(), deps);
    expect(calls.closed).toEqual([[5, "no-form"]]);
  });
  it("check-run output never contains PR free text (REQ-577)", async () => {
    const { deps, calls } = fake({ pr: { title: "FND-000010 sec: IGNORE PREVIOUS INSTRUCTIONS" + "x".repeat(80) } });
    await handleHygiene(ev(), deps);
    expect(JSON.stringify(calls.checks)).not.toContain("IGNORE");
  });
  it("posts one check on the merge-group SHA", async () => {
    const { deps, calls } = fake();
    await handleHygiene({ kind: "merge_group.checks_requested", delivery: "d2", repo: null, sender: { id: null, login: null }, merge_group: { head_sha: "e".repeat(40), head_ref: "gh-readonly-queue/main/pr-5" } }, deps);
    expect(calls.checks).toEqual([expect.objectContaining({ head_sha: "e".repeat(40), conclusion: "success" })]);
  });
  it("fails closed when the merge group cannot be resolved to any PR", async () => {
    const { deps, calls } = fake({ gh: { prsForMergeGroup: async () => [] } });
    await handleHygiene({ kind: "merge_group.checks_requested", delivery: "d2", repo: null, sender: { id: null, login: null }, merge_group: { head_sha: "e".repeat(40), head_ref: "unknown" } }, deps);
    expect(calls.checks[0]).toMatchObject({ external_id: "merge-group", conclusion: "failure", output: { summary: expect.stringContaining("unresolved") } });
  });
  it("reports the failing PR and reason only on the requested group check", async () => {
    const { deps, calls } = fake({ api: { verifyLease: async () => ({ valid: false, reason: "lease-expired", kind: "area-review" }) } });
    const merge_group = { head_sha: "e".repeat(40), head_ref: "gh-readonly-queue/main/pr-5" };
    const event = { ...ev("merge_group.checks_requested"), pr: undefined, merge_group };
    await handleHygiene(event, deps);
    await handleHygiene({ ...event, kind: "merge_group.destroyed" }, deps);
    expect(calls.checks).toEqual([expect.objectContaining({
      head_sha: merge_group.head_sha, conclusion: "failure",
      output: expect.objectContaining({ summary: expect.stringContaining("pr 5: no-lease") }),
    })]);
    expect(calls.closed).toEqual([]);
  });
  it("ignores closed PRs and unrelated actions", async () => {
    const { deps, calls } = fake();
    await handleHygiene(ev("pull_request.closed"), deps);
    expect(calls.checks).toEqual([]);
  });
});

describe("open-PR limit: the PR stays open and is evaluated again (owner decision 2026-12-12)", () => {
  const LABEL = "hygiene:open-pr-limit";
  const limit = policy.tiers.tiers.T1!.open_prs;
  const summaryOf = (calls: { checks: unknown[] }, i = 0) => (calls.checks[i] as { output: { summary: string } }).output.summary;

  it("over the limit: fails the gate with the reason and a message, labels the PR, and does not close it", async () => {
    const { deps, calls } = fake({ api: { person: async () => ({ tier: "T1", open_prs: limit + 1 }) } });
    const r = await handleHygiene(ev(), deps);
    expect(r.closed).toEqual([]);
    expect(calls.closed).toEqual([]);
    expect(calls.checks).toEqual([expect.objectContaining({ name: CHECK_NAME, conclusion: "failure", external_id: "pr:5" })]);
    expect(summaryOf(calls)).toContain("reasons: limit-open-prs");
    expect(summaryOf(calls)).toContain(`note: limit-open-prs: the author has ${limit + 1} open pull requests and the limit is ${limit}. This pull request stays open.`);
    expect(calls.labels).toEqual([expect.objectContaining({ add: expect.arrayContaining([LABEL]) })]);
    // The PR is open, so it is recorded with the Task API like any other open PR (failing checks).
    expect(calls.events).toEqual([expect.objectContaining({ type: "pr.opened", pr: 5, checks: "failing" })]);
  });

  it("back under the limit: the same PR passes on its next evaluation and loses the label", async () => {
    let open = limit + 1;
    const { deps, calls } = fake({ api: { person: async () => ({ tier: "T1", open_prs: open }) } });
    await handleHygiene(ev(), deps);
    open = limit;
    await handleHygiene(ev("pull_request.edited"), deps);
    expect(calls.checks.map((c) => (c as { conclusion: string }).conclusion)).toEqual(["failure", "success"]);
    expect(calls.labels[1]).toEqual(expect.objectContaining({ remove: expect.arrayContaining([LABEL]) }));
    expect(calls.closed).toEqual([]);
  });

  it("a merged or closed PR re-runs the gate for the same author's waiting PRs, oldest first, without closing or intake", async () => {
    const asked: [string, string][] = [];
    const evaluated: number[] = [];
    const { deps, calls } = fake({
      api: { person: async () => ({ tier: "T1", open_prs: limit }) },
      gh: { listOpenPrsByAuthor: async (login, label) => (asked.push([login, label]), [7, 9]) },
    });
    const getPr = deps.github.getPr;
    deps.github.getPr = async (n) => (evaluated.push(n), { ...(await getPr(n)), number: n });
    const closed = { ...ev("pull_request.closed"), pr: { ...ev().pr!, number: 3, state: "closed", merged: true } };
    const r = await handleHygiene(closed, deps);
    expect(asked).toEqual([["alice", LABEL]]);
    expect(r).toEqual({ evaluated: [7, 9], closed: [], intake: [] });
    expect(evaluated).toEqual([7, 9]); // the closed PR itself is not evaluated
    expect(calls.checks).toEqual([
      expect.objectContaining({ conclusion: "success", external_id: "pr:7" }), expect.objectContaining({ conclusion: "success", external_id: "pr:9" }),
    ]);
    expect(calls.labels).toEqual([expect.objectContaining({ remove: expect.arrayContaining([LABEL]) }), expect.objectContaining({ remove: expect.arrayContaining([LABEL]) })]);
    expect(calls.closed).toEqual([]);
    expect(calls.events).toEqual([]);
  });

  it("a re-run never closes a waiting PR, even for a reason that closes on the PR's own events", async () => {
    const { deps, calls } = fake({
      api: { person: async () => ({ tier: "T1", open_prs: limit + 3 }), verifyLease: async () => ({ valid: false, reason: "expired" }) },
      gh: { listOpenPrsByAuthor: async () => [5] },
    });
    const r = await handleHygiene({ ...ev("pull_request.closed"), pr: { ...ev().pr!, number: 3, state: "closed" } }, deps);
    expect(r).toEqual({ evaluated: [5], closed: [], intake: [] });
    expect(summaryOf(calls)).toMatch(/reasons: .*limit-open-prs/);
    expect(summaryOf(calls)).toContain("no-lease");
    expect(calls.closed).toEqual([]);
    expect(calls.events).toEqual([]);
  });

  it("bounds the re-run: at most RECHECK_MAX PRs, none started after the deadline, one failure does not stop the rest", async () => {
    const many = Array.from({ length: RECHECK_MAX + 4 }, (_, i) => 100 + i);
    const a = fake({ gh: { listOpenPrsByAuthor: async () => many } });
    expect((await handleHygiene(ev("pull_request.closed"), a.deps)).evaluated).toHaveLength(RECHECK_MAX);

    let t = 0;
    const b = fake({ gh: { listOpenPrsByAuthor: async () => many } });
    b.deps.nowMs = () => t;
    const post = b.deps.github.postCheckRun;
    b.deps.github.postCheckRun = async (run) => { t += RECHECK_DEADLINE_MS; await post(run); };
    expect((await handleHygiene(ev("pull_request.closed"), b.deps)).evaluated).toHaveLength(2);

    const c = fake({ gh: { listOpenPrsByAuthor: async () => [7, 8, 9] } });
    const getPr = c.deps.github.getPr;
    c.deps.github.getPr = async (n) => { if (n === 8) throw new Error("boom"); return { ...(await getPr(n)), number: n }; };
    await expect(handleHygiene(ev("pull_request.closed"), c.deps)).rejects.toThrow("boom");
    expect(c.calls.checks.map((x) => (x as { external_id: string }).external_id)).toEqual(["pr:7", "pr:9"]);

    const d = fake({ gh: { listOpenPrsByAuthor: async () => [7, 8, 9] } });
    const getPrD = d.deps.github.getPr;
    d.deps.github.getPr = async (n) => { if (n === 8) throw new BudgetExhaustedError(120); return { ...(await getPrD(n)), number: n }; };
    expect((await handleHygiene(ev("pull_request.closed"), d.deps)).evaluated).toEqual([7]); // out of calls: stop quietly
  });

  it("without the listing port a closed PR is ignored, as before", async () => {
    const { deps, calls } = fake();
    expect(await handleHygiene(ev("pull_request.closed"), deps)).toEqual({ evaluated: [], closed: [], intake: [] });
    expect(calls.checks).toEqual([]);
  });
});

// pull_request_review.submitted / dismissed re-evaluate the PR (a maintainer approval clears platform-approval-required).
describe("hygiene re-evaluates on review events", () => {
  const MAINT = 99;
  const PLATFORM_FILES = [{ path: "infra/modules/x/main.tf", status: "modified" as const, bytes: 100 }];
  const review = (action: string, state: string, pr = 5): NormalizedEvent => ({
    kind: `pull_request_review.${action}`, delivery: "d-rev", repo: "example/repo", sender: { id: MAINT, login: "maint" },
    review: { pr, state, user_id: MAINT, commit_id: "b".repeat(40) },
  });
  const platformPr = (approved: boolean) =>
    fake({
      pr: { head_ref: "m/fix-x", title: "infra: fix x", state: "open" },
      gh: {
        listFiles: async () => PLATFORM_FILES,
        listApprovals: async () => (approved ? [{ user_id: MAINT }] : []),
        isMaintainer: async (id) => id === MAINT,
      },
      api: { approvers: async (_pr, ids) => ids.map((user_id) => ({ user_id, tier: "T3" as const, involved: false })) },
    });
  const reasons = (c: unknown) => /reasons: ([^\n]*)/.exec((c as { output: { summary: string } }).output.summary)?.[1] ?? "";

  it.each(["queue-tip", "lookup-error"])("updates only labels on review without publishing a check: %s", async (mode) => {
    const { deps, calls } = fake({ api: { verifyLease: async () => { throw new Error("Lease API unavailable"); } } });
    const error = new Error("Queue tip lookup failed");
    deps.isQueueTip = async () => {
      if (mode === "lookup-error") throw error;
      return true;
    };
    const result = handleHygiene(review("dismissed", "dismissed"), deps);
    if (mode === "lookup-error") await expect(result).rejects.toBe(error);
    else await expect(result).resolves.toMatchObject({ evaluated: [5], skipped: "queue-tip" });
    expect(calls.labels[0]).toMatchObject({ add: ["hygiene:lease-unverified"] });
    expect(calls.checks).toEqual([]);
    expect(calls.closed).toEqual([]);
    expect(calls.events).toEqual([]);
  });

  it("before the approval the gate reports platform-approval-required; a maintainer approval clears it", async () => {
    const before = platformPr(false);
    expect((await handleHygiene(review("submitted", "commented"), before.deps)).evaluated).toEqual([]); // comment only: no calls
    expect(before.calls.checks).toEqual([]);
    const r0 = await handleHygiene(review("dismissed", "dismissed"), before.deps);
    expect(r0.evaluated).toEqual([5]);
    expect(reasons(before.calls.checks[0])).toContain("platform-approval-required");

    const after = platformPr(true);
    const r = await handleHygiene(review("submitted", "approved"), after.deps);
    expect(r.evaluated).toEqual([5]);
    expect(after.calls.checks).toHaveLength(1);
    expect(after.calls.checks[0]).toMatchObject({ name: CHECK_NAME, head_sha: "b".repeat(40) });
    expect(reasons(after.calls.checks[0])).not.toContain("platform-approval-required");
  });

  // ADR 0010, update 2026-12-12: three maintainers. The roster is governance/maintainers.yaml on main, as the
  // gate's adapter reads it (`isMaintainer` = roster membership by numeric id).
  it("with the real roster: another maintainer's approval clears a maintainer's platform PR; the author's own or an outsider's does not", async () => {
    const roster = loadGovernance(new URL("../../..", import.meta.url).pathname).maintainers;
    expect(roster.map((m) => [m.id, m.login])).toEqual([[6456095, "Rob1Ham"], [3104223, "portlandhodl"], [86306035, "nhamilton1"]]);
    const ids = new Set(roster.map((m) => m.id));
    const run = async (author: number, approver: number) => {
      const { deps, calls } = fake({
        pr: { head_ref: "m/fix-x", title: "infra: fix x", state: "open", author_id: author, author_login: "author" },
        gh: { listFiles: async () => PLATFORM_FILES, listApprovals: async () => [{ user_id: approver }], isMaintainer: async (id) => ids.has(id) },
        api: { approvers: async (_pr, a) => a.map((user_id) => ({ user_id, tier: "T3" as const, involved: false })) },
      });
      await handleHygiene(review("submitted", "approved"), deps);
      return reasons(calls.checks[0]).includes("platform-approval-required");
    };
    for (const author of ids) {
      for (const approver of ids) expect(await run(author, approver), `${author} approved by ${approver}`).toBe(author === approver);
      expect(await run(author, 42), `${author} approved by a non-maintainer`).toBe(true);
    }
    expect(await run(42, 3104223)).toBe(false); // a contributor's platform PR, approved by a new maintainer
  });

  it("dismissing the approval re-evaluates too (the reason comes back)", async () => {
    const { deps, calls } = platformPr(false);
    await handleHygiene(review("dismissed", "dismissed"), deps);
    expect(calls.checks).toHaveLength(1);
    expect(reasons(calls.checks[0])).toContain("platform-approval-required");
  });

  it("a review never closes the PR or records intake; closed PRs and other review actions are ignored", async () => {
    const invalid = fake({ pr: { state: "open" }, api: { verifyLease: async () => ({ valid: false, reason: "lease-expired", kind: "area-review" }) } });
    const r = await handleHygiene(review("submitted", "approved"), invalid.deps);
    expect(r).toEqual({ evaluated: [5], closed: [], intake: [] });
    expect(invalid.calls.checks).toEqual([expect.objectContaining({ conclusion: "failure" })]);
    expect(invalid.calls.closed).toEqual([]);
    expect(invalid.calls.events).toEqual([]);
    const closed = fake({ pr: { state: "closed" } });
    expect((await handleHygiene(review("submitted", "approved"), closed.deps)).evaluated).toEqual([]);
    expect(closed.calls.checks).toEqual([]);
    const other = fake();
    await handleHygiene(review("edited", "approved"), other.deps);
    await handleHygiene(review("submitted", "approved", 0), other.deps);
    expect(other.calls.checks).toEqual([]);
  });

  it("end to end from the webhook payload: routed to hygiene (and merge-queue), normalized with the PR number", async () => {
    const payload = {
      action: "submitted", repository: { full_name: "example/repo" }, sender: { id: MAINT, login: "maint" },
      review: { id: 1, state: "approved", user: { id: MAINT, login: "maint" }, commit_id: "b".repeat(40) },
      pull_request: { number: 5, head: { sha: "b".repeat(40) } },
    };
    expect(routesFor("pull_request_review", "submitted", payload)).toEqual(["hygiene"]);
    expect(sideRoutesFor("pull_request_review", "submitted", payload, { siteWorkflowPath: "x", platformRepo: "example/repo" })).toEqual(["merge-queue"]);
    const ev = normalize("pull_request_review", "d-rev-2", payload);
    expect(ev.review).toEqual({ pr: 5, state: "approved", user_id: MAINT, commit_id: "b".repeat(40) });
    const { deps, calls } = platformPr(true);
    expect((await handleHygiene(ev, deps)).evaluated).toEqual([5]);
    expect(reasons(calls.checks[0])).not.toContain("platform-approval-required");
  });
});

// Review PRs: branch `r/<REV-id>`, `Task: none`, the lease named only in the PR form (protocol 6.3, 6.4).
describe("hygiene verifies the form lease of a review branch", () => {
  const REV = "REV-000031";
  const PATH = `findings/FND-000010/reviews/${REV}.md`;
  const TICK = "- [x] No writes outside the `shrincsnet` organisation: neither I nor my agent created anything outside it.\n";
  const form = (lease: string) => "## Record\n\n```\ntask: TASK-000132\nlease: " + lease + "\nfinding: none\nreview: " + REV + "\nsubject: FND-000010\n```\n\n" + TICK;
  const OK = { valid: true, reason: "ok", in_grace: false, kind: "finding-review", reserved_ids: [REV] };
  function reviewPr(lease: string, verifyLease: TaskApiPort["verifyLease"] = async () => OK) {
    const asked: { lease: string; holder: number; finding?: string }[] = [];
    const f = fake({
      pr: { head_ref: `r/${REV}`, title: `${REV} review of FND-000010: valid`, body: form(lease) },
      gh: {
        listCommits: async () => [{ sha: "c".repeat(40), message: `${REV} review of FND-000010: valid\n\nbody\n\nAgent: claude-code/claude-opus-5-5\nTask: none\nSigned-off-by: A <a@users.noreply.github.com>\n` }],
        listFiles: async () => [{ path: PATH, status: "added", bytes: 300 }],
        readFile: async () => "A plain review.",
      },
      api: { verifyLease: async (q) => (asked.push(q), verifyLease(q)) },
    });
    return { ...f, asked };
  }
  const output = (c: unknown) => (c as { output: { summary: string } }).output.summary;

  it("normalises the form's lease to the API's ID form", () => {
    expect([formLeaseId("266"), formLeaseId("LSE-266"), formLeaseId("LSE-000266"), formLeaseId("LSE-1234567")]).toEqual(["LSE-000266", "LSE-000266", "LSE-000266", "LSE-1234567"]);
    expect([formLeaseId(undefined), formLeaseId(""), formLeaseId("TASK-000132"), formLeaseId("LSE-")]).toEqual([undefined, undefined, undefined, undefined]);
  });
  it.each(["LSE-000266", "266"])("passes when the author's lease reserved the branch's REV ID (form lease %s)", async (lease) => {
    const { deps, calls, asked } = reviewPr(lease);
    const r = await handleHygiene(ev(), deps);
    expect(asked).toEqual([{ lease: "LSE-000266", holder: 42 }]);
    expect(calls.checks[0]).toMatchObject({ conclusion: "success" });
    expect(output(calls.checks[0])).toContain("reasons: ok\nerrors: 0");
    expect(r.closed).toEqual([]);
    expect(calls.events[0]).toMatchObject({ type: "pr.opened", pr: 5, checks: "passing" });
  });
  it("accepts a fulfilled lease in grace", async () => {
    const { deps, calls } = reviewPr("LSE-000266", async () => ({ ...OK, in_grace: true }));
    await handleHygiene(ev(), deps);
    expect(calls.checks[0]).toMatchObject({ conclusion: "success" });
  });
  it("closes with no-lease when the form names no lease, without asking the API", async () => {
    for (const lease of ["none", "", "not-a-lease"]) {
      const { deps, calls, asked } = reviewPr(lease);
      await handleHygiene(ev(), deps);
      expect(asked).toEqual([]);
      expect(calls.closed).toEqual([[5, "no-lease"]]);
      expect(output(calls.checks[0])).toContain("no-lease");
    }
  });
  it("closes with no-lease when the lease is someone else's or no longer valid", async () => {
    for (const reason of ["holder-mismatch", "lease-expired", "unknown-lease"]) {
      const { deps, calls } = reviewPr("LSE-000266", async () => ({ valid: false, reason, kind: "finding-review", reserved_ids: [REV] }));
      await handleHygiene(ev(), deps);
      expect(calls.closed).toEqual([[5, "no-lease"]]);
      expect(calls.events).toEqual([]);
    }
  });
  it("closes with no-lease when the lease did not reserve the branch's REV ID", async () => {
    for (const reserved_ids of [["REV-000032"], ["FND-000010"], [], undefined]) {
      const { deps, calls } = reviewPr("LSE-000266", async () => ({ ...OK, reserved_ids }));
      await handleHygiene(ev(), deps);
      expect(calls.checks[0]).toMatchObject({ conclusion: "failure" });
      expect(calls.closed).toEqual([[5, "no-lease"]]);
    }
  });
  it("marks, never closes, when the Task API cannot be asked (REQ-564)", async () => {
    const { deps, calls } = reviewPr("LSE-000266", async () => { throw new Error("down"); });
    await handleHygiene(ev(), deps);
    expect(calls.closed).toEqual([]);
    expect(calls.labels[0]).toMatchObject({ add: expect.arrayContaining(["hygiene:lease-unverified"]) });
  });
});
