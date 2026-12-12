// Settlement of accepted graph nodes and deliverables into the ledger (issue #584; §9.2, REQ-901–904, REQ-908, REQ-1108).
import { cpSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRepo, type CommonFrontMatter, type GraveyardFrontMatter, type PointsPolicy, type RecordFile, type RepoContent, type ReviewFrontMatter } from "@shrincs/checker";
import { allAudit, appendAudit } from "../src/audit.ts";
import { clearDesignation } from "../src/autoreview.ts";
import { makeCtx, type Ctx } from "../src/context.ts";
import { all, openDb, run } from "../src/db.ts";
import { postLedger } from "../src/ops.ts";
import { personRow } from "../src/people.ts";
import { acceptedSince, desiredLedger, settleLedger } from "../src/settle.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import { importRepo } from "../src/tasks.ts";
import { AGENT, POLICY as REAL_POLICY, REAL_ROOT, makeEnv as makeRealEnv } from "./helpers.ts";

// These tests are about graph nodes and deliverables. Matched object reviews (review_matched_object, settled by the
// same function) are switched off here and tested in settle-object-reviews.test.ts.
const POLICY = { ...REAL_POLICY, points: { ...REAL_POLICY.points, review_matched_object: 0 } } as typeof REAL_POLICY;
const makeEnv = (o: Parameters<typeof makeRealEnv>[0] = {}) => makeRealEnv({ policy: POLICY, ...o });

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
// The cap tests below were sized for a 10-point daily cap; they keep checking the mechanism with that number.
// The value in force (5000 since ADR 0037) is pinned in launch-policy.test.ts.
const CAPPED = { ...POLICY, points: { ...POLICY.points, graph_daily_cap: 1000 } } as typeof POLICY;
const pp = CAPPED.points as unknown as PointsPolicy;
const A = 7001, B = 7002, C = 7003; // authors
const R1 = 7101, R2 = 7102; // reviewers

type Row = { seq: number; person: number; centipoints: number; event: string; subject: string; at: string; reverses: number | null };
const ledger = (ctx: Ctx) => all<Row>(ctx.db, "SELECT seq, person, centipoints, event, subject, at, reverses FROM ledger ORDER BY seq");
const objectRows = (ctx: Ctx) => ledger(ctx).filter((r) => !r.subject.startsWith("FND-"));
const findingRows = (ctx: Ctx) => ledger(ctx).filter((r) => r.subject.startsWith("FND-")).map((r) => [r.person, r.centipoints, r.event, r.subject, r.reverses]);
/** Net centipoints per person and subject (what a reader of the ledger sees after reversals). */
const net = (ctx: Ctx) => {
  const m = new Map<string, number>();
  for (const r of ledger(ctx)) m.set(`${r.person}|${r.subject}`, (m.get(`${r.person}|${r.subject}`) ?? 0) + r.centipoints);
  return Object.fromEntries([...m.entries()].filter(([, v]) => v !== 0).sort());
};
const total = (ctx: Ctx, person: number, where = (_: Row) => true) => ledger(ctx).filter((r) => r.person === person && where(r)).reduce((s, r) => s + r.centipoints, 0);

const front = (id: string, type: string, authors: number[], extra: Record<string, unknown> = {}) =>
  ({ id, type, title: id, summary: "s", authors, agent: AGENT, created: "2026-12-01", updated: "2026-12-01", license: "MIT", ...extra });
const con = (slug: string, authors: number[] = [A], links = 0, extra: Record<string, unknown> = {}): RecordFile<CommonFrontMatter> => ({
  path: `graph/concepts/CON-${slug}.md`, body: "",
  data: front(`CON-${slug}`, "concept", authors, { links: Array.from({ length: links }, (_, i) => ({ type: "cites", target: `CON-t${i}` })), ...extra }) as unknown as CommonFrontMatter,
});
let revSeq = 900000;
const review = (subject: string, reviewer: number, created: string, verdict = "valid"): RecordFile<ReviewFrontMatter> => {
  const id = `REV-${++revSeq}`;
  return { path: `reviews/${id}.md`, body: "", data: { ...front(id, "review", [reviewer], { created, updated: created }), subject, subject_blob_sha: "a".repeat(40), review_round: 1, lease: "LSE-000001", verdict, reproduction: "not-applicable", reviewer_confidence: 0.9 } as unknown as ReviewFrontMatter };
};
const accept = (subject: string, created = "2026-12-05") => [review(subject, R1, created), review(subject, R2, created)];
const designate = (ctx: Ctx, object: string, at: string, verdict = "valid") =>
  run(ctx.db, `INSERT OR REPLACE INTO designations (object, kind, job, content_hash, verdict, severity, confidence, duplicate_of, citations, reasoning, model, cost_micros, effect, confirmed_by, confirmed_at, at, proof_related)
    VALUES (?, 'object', 'ARJ-x', 'h', ?, NULL, 0.9, NULL, '[]', 'r', 'm', 0, 'decides', NULL, NULL, ?, 0)`, object, verdict, at);

const base = loadRepo(CONTENT);
const withObjects = (extra: { nodes?: RecordFile<CommonFrontMatter>[]; reviews?: RecordFile<ReviewFrontMatter>[]; graveyard?: RecordFile<GraveyardFrontMatter>[] }): RepoContent =>
  ({ ...base, nodes: [...base.nodes, ...(extra.nodes ?? [])], reviews: [...base.reviews, ...(extra.reviews ?? [])], graveyard: [...base.graveyard, ...(extra.graveyard ?? [])] });

describe("settlement of accepted graph nodes (issue #584)", () => {
  it("posts graph points to the author when a node is accepted, once", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    expect(objectRows(env.ctx)).toEqual([]); // the fixture's nodes are all drafts
    const node = con("a", [A], 2);
    const merged = withObjects({ nodes: [node] });
    expect(importRepo(env.ctx, "r1", "system:import", merged).ledger_posted).toBe(0); // merged is not accepted (REQ-901)
    const accepted = withObjects({ nodes: [node], reviews: accept("CON-a") });
    expect(importRepo(env.ctx, "r2", "system:import", accepted).ledger_posted).toBe(1);
    expect(objectRows(env.ctx).map((r) => [r.person, r.centipoints, r.event, r.subject])).toEqual([[A, pp.graph_node + 2 * pp.graph_link, "graph-accepted", "CON-a"]]);
    for (const id of ["r3", "r4"]) expect(importRepo(env.ctx, id, "system:import", accepted).ledger_posted).toBe(0);
    expect(settleLedger(env.ctx, accepted, "r5")).toBe(0);
    expect(objectRows(env.ctx)).toHaveLength(1);
  });

  it("posts on an accepting designation at once (ADR 0035) and reverses when it is cleared", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    const repo = withObjects({ nodes: [con("a", [A, B], 1)] });
    importRepo(env.ctx, "r1", "system:import", repo);
    designate(env.ctx, "CON-a", "2026-12-10T11:00:00.000Z");
    expect(settleLedger(env.ctx, repo, "r2")).toBe(2);
    expect(net(env.ctx)).toMatchObject({ [`${A}|CON-a`]: 35, [`${B}|CON-a`]: 35 });
    const res = clearDesignation(env.ctx, "CON-a", "operator:test", "wrong", "r3");
    expect(res.ledger_posted).toBe(2);
    const rows = objectRows(env.ctx);
    expect(rows.filter((r) => r.event === "reversal").map((r) => [r.person, r.centipoints, r.reverses])).toEqual([[A, -35, rows[0]!.seq], [B, -35, rows[1]!.seq]]);
    expect(total(env.ctx, A, (r) => r.subject === "CON-a")).toBe(0);
    expect(settleLedger(env.ctx, repo, "r4")).toBe(0);
  });

  it("reverses once when a node stops being accepted and re-posts once when it is accepted again", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    const node = con("a", [A], 1);
    const accepted = withObjects({ nodes: [node], reviews: accept("CON-a") });
    // Two refuting reviews as well: both thresholds met, so the node is a draft again (ADR 1002 item 13).
    const contested = withObjects({ nodes: [node], reviews: [...accepted.reviews.slice(base.reviews.length), review("CON-a", 7103, "2026-12-06", "invalid"), review("CON-a", 7104, "2026-12-06", "invalid")] });
    const deprecated = withObjects({ nodes: [con("a", [A], 1, { deprecated: true })], reviews: accepted.reviews.slice(base.reviews.length) });
    importRepo(env.ctx, "r1", "system:import", accepted);
    expect(total(env.ctx, A)).toBe(70);
    expect(importRepo(env.ctx, "r2", "system:import", contested).ledger_posted).toBe(1);
    expect(importRepo(env.ctx, "r3", "system:import", contested).ledger_posted).toBe(0);
    expect(total(env.ctx, A)).toBe(0);
    expect(importRepo(env.ctx, "r4", "system:import", accepted).ledger_posted).toBe(1);
    expect(total(env.ctx, A)).toBe(70);
    expect(importRepo(env.ctx, "r5", "system:import", deprecated).ledger_posted).toBe(1);
    expect(total(env.ctx, A)).toBe(0);
    const rows = objectRows(env.ctx);
    expect(rows.map((r) => r.event)).toEqual(["graph-accepted", "reversal", "graph-accepted", "reversal"]);
    // Every reversal names the row it reverses, and no row is reversed twice.
    expect(rows.filter((r) => r.event === "reversal").map((r) => r.reverses)).toEqual([rows[0]!.seq, rows[2]!.seq]);
  });

  it("re-posts the difference when a node's links or authors change, like a changed finding outcome", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    const reviews = accept("CON-a");
    importRepo(env.ctx, "r1", "system:import", withObjects({ nodes: [con("a", [A], 1)], reviews }));
    // A curator adds two links and is added to the authors (protocol: a graph-curation PR adds its curator).
    expect(importRepo(env.ctx, "r2", "system:import", withObjects({ nodes: [con("a", [A, B], 3)], reviews })).ledger_posted).toBe(3);
    expect(net(env.ctx)).toMatchObject({ [`${A}|CON-a`]: 55, [`${B}|CON-a`]: 55 });
    expect(objectRows(env.ctx).map((r) => [r.person, r.centipoints, r.event])).toEqual([[A, 70, "graph-accepted"], [A, -70, "reversal"], [A, 55, "graph-accepted"], [B, 55, "graph-accepted"]]);
  });
});

describe("daily cap and the backfill", () => {
  /** 18 nodes of 150 cp for A over two acceptance days (12 + 6), 3 for B, one shared A+C node on day two. */
  const nodes = [
    ...Array.from({ length: 18 }, (_, i) => con(`a${String(i).padStart(2, "0")}`, [A], 5)),
    ...Array.from({ length: 3 }, (_, i) => con(`b${i}`, [B], 5)),
    con("shared", [A, C], 5),
  ];
  const dayOf = (i: number) => (i < 12 ? "2026-12-08" : "2026-12-09");
  const stamp = (ctx: Ctx, upTo = nodes.length) => nodes.slice(0, upTo).forEach((n, i) =>
    designate(ctx, n.data.id, `${n.data.id === "CON-shared" ? "2026-12-09" : n.data.id.startsWith("CON-b") ? "2026-12-08" : dayOf(i)}T10:${String(i).padStart(2, "0")}:00.000Z`));
  const repo = withObjects({ nodes });

  it("the first settlement after a release credits everything already accepted, capped on each record's own acceptance day", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    stamp(env.ctx);
    env.clock.advance(3 * 86_400_000); // the release happens days after the work was accepted
    const posted = importRepo(env.ctx, "backfill", "system:import", repo).ledger_posted;
    // A: day one 12 x 150 = 1800 -> capped at 1000 (6 full + 100 of the 7th); day two 6 x 150 + 75 = 975, under the cap.
    const a = objectRows(env.ctx).filter((r) => r.person === A);
    expect(a.filter((r) => /CON-a(0\d|1[01])$/.test(r.subject)).map((r) => r.centipoints)).toEqual([150, 150, 150, 150, 150, 150, 100]);
    expect(total(env.ctx, A)).toBe(pp.graph_daily_cap + 975);
    expect(total(env.ctx, B)).toBe(450);
    expect(total(env.ctx, C)).toBe(75);
    expect(posted).toBe(7 + 6 + 1 + 3 + 1);
    // Entries carry the time they were posted (the ledger is never back-dated); the cap alone uses the acceptance day.
    expect(new Set(objectRows(env.ctx).map((r) => r.at))).toEqual(new Set(["2026-12-13T12:00:00.000Z"]));
    expect(importRepo(env.ctx, "again", "system:import", repo).ledger_posted).toBe(0);
  });

  it("settling as the work is accepted and settling it all at once give the same ledger", () => {
    const step = makeEnv({ root: CONTENT, policy: CAPPED });
    for (let i = 1; i <= nodes.length; i++) {
      stamp(step.ctx, i);
      settleLedger(step.ctx, repo, `s${i}`);
      settleLedger(step.ctx, repo, `s${i}-again`);
    }
    const once = makeEnv({ root: CONTENT, policy: CAPPED });
    stamp(once.ctx);
    importRepo(once.ctx, "all", "system:import", repo);
    const shape = (ctx: Ctx) => objectRows(ctx).map((r) => [r.person, r.centipoints, r.event, r.subject, r.reverses]).sort();
    expect(shape(step.ctx)).toEqual(shape(once.ctx));
    expect(objectRows(step.ctx).some((r) => r.event === "reversal")).toBe(false);
    expect(net(step.ctx)).toEqual(net(once.ctx));
  });

  it("the desired ledger is a pure function of the content: nothing is posted by computing it", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    stamp(env.ctx);
    const before = ledger(env.ctx).length;
    const a = desiredLedger(env.ctx, repo);
    expect(desiredLedger(env.ctx, repo)).toEqual(a);
    expect(ledger(env.ctx).length).toBe(before);
    expect(a.filter((d) => d.event === "graph-accepted").reduce((s, d) => s + d.centipoints, 0)).toBe(pp.graph_daily_cap + 975 + 450 + 75);
  });
});

describe("re-designation after an edit", () => {
  /** What the API records for one automatic designation: the audit entry and the (single) designations row. */
  const record = (ctx: Ctx, object: string, at: string, verdict = "valid", extra: Record<string, unknown> = {}) => {
    appendAudit(ctx.db, { at, actor: "system:auto-review", op: "auto-review.designate", object, new_state: verdict, request_id: "t", data: { verdict, at, ...extra } });
    designate(ctx, object, at, verdict);
  };
  const cleared = (ctx: Ctx, object: string, at: string) => {
    appendAudit(ctx.db, { at, actor: "operator:test", op: "auto-review.clear", object, new_state: "cleared", request_id: "t" });
    run(ctx.db, "DELETE FROM designations WHERE object = ?", object);
  };

  it("keeps the first acceptance date, so an edit cannot move a node to a day with a fresh cap", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    // Day one: 8 nodes of 150 cp, capped at 1000 (6 full, 100 of the 7th, nothing for the 8th).
    const nodes = Array.from({ length: 8 }, (_, i) => con(`e${i}`, [A], 5));
    nodes.forEach((n, i) => record(env.ctx, n.data.id, `2026-12-08T10:0${i}:00.000Z`));
    const repo = withObjects({ nodes });
    importRepo(env.ctx, "r1", "system:import", repo);
    expect(total(env.ctx, A)).toBe(pp.graph_daily_cap);
    const before = objectRows(env.ctx).length;
    // Day two: the 8th and the 1st node are edited and designated again.
    record(env.ctx, "CON-e7", "2026-12-09T09:00:00.000Z");
    record(env.ctx, "CON-e0", "2026-12-09T09:01:00.000Z");
    expect(acceptedSince(env.ctx).get("CON-e7")).toBe("2026-12-08T10:07:00.000Z");
    expect(settleLedger(env.ctx, repo, "r2")).toBe(0);
    expect(objectRows(env.ctx)).toHaveLength(before);
    expect(total(env.ctx, A)).toBe(pp.graph_daily_cap);
  });

  it("a clear or a non-accepting designation ends the run; a later acceptance is dated anew", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    record(env.ctx, "CON-x", "2026-12-08T10:00:00.000Z");
    record(env.ctx, "CON-x", "2026-12-09T10:00:00.000Z");
    record(env.ctx, "CON-y", "2026-12-08T10:00:00.000Z");
    record(env.ctx, "CON-y", "2026-12-09T10:00:00.000Z", "needs-info");
    record(env.ctx, "CON-z", "2026-12-08T10:00:00.000Z", "valid", { proof_related: true });
    expect(Object.fromEntries(acceptedSince(env.ctx))).toEqual({ "CON-x": "2026-12-08T10:00:00.000Z" });
    record(env.ctx, "CON-y", "2026-12-10T10:00:00.000Z");
    cleared(env.ctx, "CON-x", "2026-12-10T11:00:00.000Z");
    expect(Object.fromEntries(acceptedSince(env.ctx))).toEqual({ "CON-y": "2026-12-10T10:00:00.000Z" });
    record(env.ctx, "CON-x", "2026-12-11T10:00:00.000Z");
    appendAudit(env.ctx.db, { at: "2026-12-11T12:00:00.000Z", actor: "operator:test", op: "auto-review.prover-verified", object: "CON-z", new_state: "prover-verified", request_id: "t", data: { at: "2026-12-11T12:00:00.000Z" } });
    expect(Object.fromEntries(acceptedSince(env.ctx))).toEqual({ "CON-x": "2026-12-11T10:00:00.000Z", "CON-y": "2026-12-10T10:00:00.000Z", "CON-z": "2026-12-11T12:00:00.000Z" });
  });
});

describe("deliverables, other events and the finding path", () => {
  const grv = (id: string, kind: string, authors: number[]): RecordFile<GraveyardFrontMatter> =>
    ({ path: `graveyard/${id}.md`, body: "", data: { ...front(id, "graveyard", authors), kind, subject: "TASK-000001", reason_code: "other", what_was_tried: "x", where_it_broke: "y" } as unknown as GraveyardFrontMatter });
  const tvs: RecordFile<CommonFrontMatter> = { path: "crosstest/vectors/TVS-000900.md", body: "", data: front("TVS-000900", "test-vector-set", [A]) as unknown as CommonFrontMatter };
  const exp: RecordFile<CommonFrontMatter> = { path: "explainer/modules/EXP-01-a.md", body: "", data: front("EXP-01-a", "explainer", [B]) as unknown as CommonFrontMatter };

  it("pays accepted null results, failed refutations and explainer modules; vector sets only what the lease locked", () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    const repo = withObjects({
      nodes: [tvs, exp], graveyard: [grv("GRV-000901", "null-result", [A]), grv("GRV-000902", "failed-refutation", [A, B]), grv("GRV-000903", "null-result", [C])],
      reviews: [...accept("TVS-000900"), ...accept("EXP-01-a"), ...accept("GRV-000901"), ...accept("GRV-000902"), review("GRV-000903", R1, "2026-12-05")],
    });
    importRepo(env.ctx, "r1", "system:import", repo);
    expect(net(env.ctx)).toMatchObject({ [`${A}|GRV-000901`]: 100, [`${A}|GRV-000902`]: 100, [`${B}|GRV-000902`]: 100, [`${B}|EXP-01-a`]: 800 });
    expect(objectRows(env.ctx).some((r) => r.subject === "TVS-000900" || r.subject === "GRV-000903")).toBe(false);
    // A lease on a fixed-points task reserved the vector set's ID: REQ-904 pays exactly that amount.
    run(env.ctx.db, `INSERT INTO leases (id, task, slot, holder, kind, agent, issued_at, last_heartbeat_at, expires_at, hard_deadline, points_locked, state, last_checkpoint_at)
      VALUES ('LSE-000900', 'TASK-000001', 1, ?, 'crosstest-vectors', '{}', 't', 't', 't', 't', 700, 'fulfilled', 't')`, A);
    run(env.ctx.db, "INSERT INTO lease_ids (id, lease, prefix, person, at) VALUES ('TVS-000900', 'LSE-000900', 'TVS', ?, 't')", A);
    expect(importRepo(env.ctx, "r2", "system:import", repo).ledger_posted).toBe(1);
    expect(objectRows(env.ctx).filter((r) => r.subject === "TVS-000900").map((r) => [r.person, r.centipoints, r.event])).toEqual([[A, 700, "vectors-accepted"]]);
    expect(importRepo(env.ctx, "r3", "system:import", repo).ledger_posted).toBe(0);
  });

  it("leaves the finding path and events it does not own untouched", () => {
    const plain = makeEnv({ root: CONTENT, policy: CAPPED });
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    const answer = postLedger(env.ctx, { person: A, centipoints: 200, event: "answer-accepted", subject: "QST-000001" }, "test", "hand");
    const repo = withObjects({ nodes: [con("a", [A], 2), con("b", [B])], reviews: [...accept("CON-a"), ...accept("CON-b")] });
    importRepo(env.ctx, "r1", "system:import", repo);
    importRepo(env.ctx, "r2", "system:import", repo);
    expect(findingRows(env.ctx)).toEqual(findingRows(plain.ctx));
    expect(findingRows(env.ctx).length).toBeGreaterThan(0);
    expect(ledger(env.ctx).filter((r) => r.reverses === answer)).toEqual([]);
    expect(total(env.ctx, A, (r) => r.subject === "QST-000001")).toBe(200);
    expect(net(env.ctx)).toMatchObject({ [`${A}|CON-a`]: 90, [`${B}|CON-b`]: 50 });
  });

  it("graph points are accepted outputs: three accepted nodes promote their author to T2", async () => {
    const env = makeEnv({ root: CONTENT, policy: CAPPED });
    await env.signIn(A, "curator");
    expect(personRow(env.ctx, A)?.tier).toBe("T1");
    const nodes = [con("a"), con("b"), con("c")];
    importRepo(env.ctx, "r1", "system:import", withObjects({ nodes, reviews: nodes.flatMap((n) => accept(n.data.id)) }));
    expect(personRow(env.ctx, A)?.tier).toBe("T2");
  });
});

describe("rebuild", () => {
  it("a rebuild from the repository and the audit log reproduces the ledger exactly, and the next import adds nothing", () => {
    // An on-disk copy of the fixture with a second supporting review, so CON-one-time-signature is accepted.
    const root = mkdtempSync(join(tmpdir(), "shrincs-settle-"));
    cpSync(CONTENT, root, { recursive: true });
    writeFileSync(join(root, "reviews", "REV-000101.md"), [
      "---", "id: REV-000101", "type: review", "title: Object review of CON-one-time-signature", "summary: Second fixture object review.", "authors:", "  - 9000005",
      "agent:", "  tool: fixture-agent-cli", "  model: fixture-model-b", "  autonomy: supervised", "  operator_reviewed: true", "  protocol_version: 0.1.0",
      "created: 2026-12-03", "updated: 2026-12-03", "license: MIT", "links:", "  - type: reviews", "    target: CON-one-time-signature",
      "subject: CON-one-time-signature", "subject_blob_sha: a3dbc4b644a9a2c51e74509ded5c46ccf31d84c6", "review_round: 1", "lease: LSE-000201", "verdict: valid",
      "reproduction: not-applicable", "reviewer_confidence: 0.9", "---", "Agrees with the first review.", "",
    ].join("\n"));
    const env = makeEnv({ root });
    const graph = objectRows(env.ctx).filter((r) => r.event === "graph-accepted");
    expect(graph.map((r) => r.subject)).toEqual(["CON-one-time-signature"]);
    expect(findingRows(env.ctx).length).toBeGreaterThan(0);

    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: root, config: env.ctx.config, secrets: env.ctx.secrets, policy: POLICY, random: () => 0 });
    rebuildFromAudit(fresh, allAudit(env.ctx.db));
    const dump = (ctx: Ctx) => JSON.stringify(all(ctx.db, "SELECT * FROM ledger ORDER BY seq"));
    expect(dump(fresh)).toBe(dump(env.ctx));
    expect(importRepo(fresh, "after-rebuild").ledger_posted).toBe(0);
    expect(dump(fresh)).toBe(dump(env.ctx));

    // With no audit log at all, a second API on the same content settles to the same entries.
    const again = makeEnv({ root });
    const shape = (ctx: Ctx) => ledger(ctx).map((r) => [r.seq, r.person, r.centipoints, r.event, r.subject, r.reverses]);
    expect(shape(again.ctx)).toEqual(shape(env.ctx));
  });
});
