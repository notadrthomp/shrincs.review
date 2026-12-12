// ADR 0032: launch review and tier policy, against the real policy/*.yaml values.
import { describe, expect, it } from "vitest";
import { linkSubmission } from "../src/leases.ts";
import { postLedger } from "../src/ops.ts";
import { personRow } from "../src/people.ts";
import { importRepo, markMatched } from "../src/tasks.ts";
import { AGENT, MIN, POLICY, REAL_ROOT, makeEnv, type TestEnv } from "./helpers.ts";

const profile = { capability: { tracks: ["cryptography", "engineering", "formal-methods"], tools: ["python", "lean"] } };

async function contributor(env: TestEnv, id: number, login: string): Promise<string> {
  const t = await env.signIn(id, login);
  expect((await env.req("PUT", "/api/v1/me/profile", { token: t, body: profile })).status).toBe(200);
  return t;
}

describe("launch policy (ADR 0032)", () => {
  it("policy values: open tiers, T1 limits at T3 values, faster promotion, longer leases", () => {
    const t = POLICY.tiers as unknown as { launch_open_tiers: boolean; tiers: Record<string, Record<string, number>> };
    expect(t.launch_open_tiers).toBe(true);
    // Launch-phase limits (ADR 0037, tiers-4): T1 keeps the T3 values, which rose; promotion is faster still.
    expect(t.tiers.T1).toMatchObject({ leases: 12, open_prs: 50, submissions_per_day: 200 });
    expect(t.tiers.T2).toMatchObject({ accepted_outputs: 1, distinct_days: 1 });
    expect(t.tiers.T3).toMatchObject({ matched_reviews: 5, distinct_days: 1, match_rate: 0.8 });
    expect(POLICY.leases.expire_after_silence_minutes).toBe(60);
    expect(POLICY.leases.max_extensions).toBe(4);
    expect(POLICY.leases.ttl_hours).toMatchObject({ "area-review": 24, "object-review": 12, "finding-review": 24, "lead-research": 24, "graph-curation": 6, reproduce: 12, "crosstest-vectors": 24 });
    expect((POLICY.quorum as unknown as { independence: { reviewed_author_per_30d: number } }).independence.reviewed_author_per_30d).toBe(0);
  });

  it("launch-phase limits (ADR 0037): the repository policy carries the owner's values and the API loads it", () => {
    const t = POLICY.tiers as unknown as { version: string; recheck_per_day: number; entry_bar: Record<string, number>; tiers: Record<string, Record<string, number | null>> };
    expect(t.version).toBe("tiers-4");
    expect(t.entry_bar.account_age_days).toBe(90);
    expect(t.tiers.T0).toEqual({ leases: 0, open_prs: 0, submissions_per_day: 0 });
    for (const k of ["T1", "T2", "T3", "E"]) expect(t.tiers[k]).toMatchObject({ leases: 12, open_prs: 50, submissions_per_day: 200 });
    expect(t.tiers.M).toEqual({ leases: 20, open_prs: 100, submissions_per_day: null });
    expect(t.tiers.T2).toMatchObject({ accepted_outputs: 1, distinct_days: 1, no_reversal_days: 7 });
    expect(t.recheck_per_day).toBe(10);
    const r = POLICY.rates as unknown as Record<string, unknown> & { follow_ups: Record<string, unknown>; implementer_focus: Record<string, unknown> };
    expect(r.version).toBe("rates-6");
    expect(r.follow_ups).toMatchObject({ per_pr: 3, per_person_window: 200, window_days: 7, auto_tasks_per_person_per_day: 25 });
    expect(r.implementer_focus).toMatchObject({ auto_tasks_per_person_per_day: 25 });
    expect(r).toMatchObject({ questions_per_day: 100, pushes_per_hour: 200 });
    // Not part of the decision: request rate limits, sign-in limits, body sizes and the runner job quota.
    expect(r).toMatchObject({
      public_reads_per_minute: 120, public_burst: 30, contributor_mutations_per_minute: 30, signin_start_per_hour_per_address: 30,
      signin_start_global_per_hour: 300, job_quota_per_day: 5, public_body_limit_bytes: 65536, internal_body_limit_bytes: 524288,
    });
    const p = POLICY.points as unknown as Record<string, unknown>;
    expect(p).toMatchObject({ version: "points-3", graph_daily_cap: 5000, pair_cap_per_30d: 10, graph_node: 50, graph_link: 20, review_matched_object: 25 });
    expect(POLICY.leases.version).toBe("leases-4");
    expect(POLICY.leases.notes_per_lease).toBe(40);
    expect(POLICY.leases.hoarding).toEqual({ cannot_assess_per_24h: 6, cooldown_hours: 2, expiries_per_7d: 10, non_submitted_releases_per_7d: 15, slot_penalty_days: 2, min_slots: 1 });
    // The API boots and imports the repository's own content on this policy (what content sync does after the merge).
    const real = makeEnv({ root: REAL_ROOT });
    expect(real.ctx.policy.tiers.version).toBe("tiers-4");
    expect(importRepo(real.ctx, "launch-phase").retired).toBe(0);
    expect(real.ctx.governance.badges.map((b) => [b.id, b.path, b.granted_by, String(b.date)])).toEqual([[3104223, 4, "Rob1Ham", "2026-12-12"], [86306035, 4, "Rob1Ham", "2026-12-12"]]);
  });

  it("review tasks are claimable within about a minute of the merged submission reaching the API", async () => {
    const env = makeEnv();
    const tasks = (await (await env.req("GET", "/api/v1/tasks")).json()) as { tasks: { kind: string; available_at: string }[] };
    const fr = tasks.tasks.find((t) => t.kind === "finding-review");
    const delay = new Date(fr?.available_at ?? 0).getTime() - env.clock.now().getTime();
    expect(delay).toBeGreaterThanOrEqual(0);
    expect(delay).toBeLessThanOrEqual(1 * MIN);
    env.clock.advance(1 * MIN + 1);
    const reviewer = await contributor(env, 401, "rev");
    const r = (await (await env.req("POST", "/api/v1/leases/next", { token: reviewer, body: { agent: AGENT } })).json()) as { task?: { kind: string } };
    expect(r.task?.kind).toBe("finding-review");
  });

  it("the per-author 30-day cap is off: a reviewer of the same author twice still gets the review", async () => {
    const env = makeEnv();
    env.clock.advance(2 * MIN);
    const reviewer = await contributor(env, 402, "rev2");
    env.ctx.db.prepare("INSERT INTO review_history (reviewer, author, subject, at, source) VALUES (402, 9001, 'FND-000090', ?, 'test'), (402, 9001, 'FND-000091', ?, 'test'), (402, 9001, 'FND-000092', ?, 'test')")
      .run(env.clock.now().toISOString(), env.clock.now().toISOString(), env.clock.now().toISOString());
    const r = (await (await env.req("POST", "/api/v1/leases/next", { token: reviewer, body: { agent: AGENT } })).json()) as { task?: { kind: string } };
    expect(r.task?.kind).toBe("finding-review");
  });

  it("a T1 account may claim a T2 task while launch_open_tiers is on", async () => {
    const env = makeEnv();
    const t = await contributor(env, 403, "t1");
    expect(personRow(env.ctx, 403)?.tier).toBe("T1");
    const r = await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "TASK-000003" } });
    expect(r.status).toBe(200);
  });

  it("three accepted outputs promote to T2 at once, and every import re-checks tiers", async () => {
    const env = makeEnv();
    await contributor(env, 404, "fast");
    // An accepted-output event that settlement does not own: it would reverse a hand-posted `graph-accepted` for a
    // node that is not accepted on main (issue #584; settle-objects.test.ts covers promotion by settled graph points).
    for (let i = 1; i <= 3; i++) postLedger(env.ctx, { person: 404, centipoints: 100, event: "answer-accepted", subject: `QST-launch-${i}` }, "test", `r${i}`);
    expect(personRow(env.ctx, 404)?.tier_inputs).toContain('"accepted_outputs":3');
    expect(personRow(env.ctx, 404)?.tier).toBe("T2");
    // A stale stored tier is corrected by the next import, not by a once-a-day recheck.
    env.ctx.db.prepare("UPDATE people SET tier = 'T1' WHERE id = 404").run();
    importRepo(env.ctx, "reimport");
    expect(personRow(env.ctx, 404)?.tier).toBe("T2");
  });

  it("flags (does not refuse) a submission within 5 minutes of the claim", async () => {
    const env = makeEnv();
    const t = await contributor(env, 405, "quick");
    const pkt = (await (await env.req("POST", "/api/v1/leases/claim", { token: t, body: { agent: AGENT, task: "TASK-000002" } })).json()) as { lease: { id: string } };
    const l = env.ctx.db.prepare("SELECT * FROM leases WHERE id = ?").get(pkt.lease.id) as never;
    const out = linkSubmission(env.ctx, "u405", l, { pr: 77 }, "q1");
    expect(out.flags).toEqual(["quick-submission"]);
    expect(env.ctx.db.prepare("SELECT object FROM advisory WHERE kind = 'quick-submission'").all()).toHaveLength(1);
  });

  it("marks counted reviews matched or mismatched from the decided outcome, never over an explicit result", () => {
    const env = makeEnv();
    const ins = env.ctx.db.prepare("INSERT INTO review_history (reviewer, author, subject, at, matched, source) VALUES (?, 9001, 'FND-000099', '2026-12-10', ?, 'repo')");
    ins.run(501, null);
    ins.run(502, null);
    ins.run(503, 0);
    markMatched(env.ctx, "FND-000099", "support", [{ reviewer: 501, verdict: "valid" }, { reviewer: 502, verdict: "invalid" }, { reviewer: 503, verdict: "valid" }]);
    const m = (id: number) => (env.ctx.db.prepare("SELECT matched FROM review_history WHERE reviewer = ?").get(id) as { matched: number | null }).matched;
    expect([m(501), m(502), m(503)]).toEqual([1, 0, 0]);
  });
});
