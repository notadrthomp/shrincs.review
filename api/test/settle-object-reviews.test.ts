// Matched object reviews in the ledger, and T3 on the review record alone (owner decision 2026-12-12, ADR 0032
// amendment). The ledger entries and the tier's matched_reviews count come from the same definition of "matched".
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRepo, type CommonFrontMatter, type PointsPolicy, type RecordFile, type RepoContent, type ReviewFrontMatter } from "@shrincs/checker";
import { allAudit } from "../src/audit.ts";
import { makeCtx, type Ctx } from "../src/context.ts";
import { all, openDb } from "../src/db.ts";
import { ACCEPTED_EVENTS, computeTier, personRow, projectInputs } from "../src/people.ts";
import { rebuildFromAudit } from "../src/snapshot.ts";
import { importRepo } from "../src/tasks.ts";
import { AGENT, LEGACY_POLICY, POLICY, REAL_ROOT, makeEnv } from "./helpers.ts";

const CONTENT = resolve(REAL_ROOT, "tests", "fixtures", "content");
const EVENT = "object-review-matched";
const CP = 25;
const A = 7001; // author
const R1 = 7101, R2 = 7102, R3 = 7103, R4 = 7104; // reviewers

type Row = { seq: number; person: number; centipoints: number; event: string; subject: string; reverses: number | null };
const ledger = (ctx: Ctx) => all<Row>(ctx.db, "SELECT seq, person, centipoints, event, subject, reverses FROM ledger ORDER BY seq");
const reviewRows = (ctx: Ctx) => ledger(ctx).filter((r) => r.event === EVENT).map((r) => [r.person, r.subject, r.centipoints]);
const netOf = (ctx: Ctx, person: number) => ledger(ctx).filter((r) => r.person === person).reduce((s, r) => s + r.centipoints, 0);

const front = (id: string, type: string, authors: number[], extra: Record<string, unknown> = {}) =>
  ({ id, type, title: id, summary: "s", authors, agent: AGENT, created: "2026-12-01", updated: "2026-12-01", license: "MIT", ...extra });
const con = (slug: string, authors: number[] = [A]): RecordFile<CommonFrontMatter> =>
  ({ path: `graph/concepts/CON-${slug}.md`, body: "", data: front(`CON-${slug}`, "concept", authors, { links: [] }) as unknown as CommonFrontMatter });
let revSeq = 800000;
const review = (subject: string, reviewer: number, created = "2026-12-05", verdict = "valid"): RecordFile<ReviewFrontMatter> => {
  const id = `REV-${++revSeq}`;
  return { path: `reviews/${id}.md`, body: "", data: { ...front(id, "review", [reviewer], { created, updated: created }), subject, subject_blob_sha: "a".repeat(40), review_round: 1, lease: "LSE-000001", verdict, reproduction: "not-applicable", reviewer_confidence: 0.9 } as unknown as ReviewFrontMatter };
};
const base = loadRepo(CONTENT);
const withObjects = (nodes: RecordFile<CommonFrontMatter>[], reviews: RecordFile<ReviewFrontMatter>[]): RepoContent =>
  ({ ...base, nodes: [...base.nodes, ...nodes], reviews: [...base.reviews, ...reviews] });

describe("settlement of matched object reviews", () => {
  it("posts one entry per reviewer and object once the outcome is decided; a second run posts nothing", () => {
    const env = makeEnv({ root: CONTENT });
    expect(reviewRows(env.ctx)).toEqual([]);
    const node = con("a");
    const one = review("CON-a", R1);
    importRepo(env.ctx, "r1", "system:import", withObjects([node], [one]));
    expect(reviewRows(env.ctx)).toEqual([]); // one supporting review: still a draft
    const decided = withObjects([node], [one, review("CON-a", R2), review("CON-a", R3, "2026-12-05", "invalid")]);
    // The author's graph points and the two matching reviewers; the refuting reviewer earns nothing.
    expect(importRepo(env.ctx, "r2", "system:import", decided).ledger_posted).toBe(3);
    expect(reviewRows(env.ctx)).toEqual([[R1, "CON-a", CP], [R2, "CON-a", CP]]);
    expect(netOf(env.ctx, R3)).toBe(0);
    expect(importRepo(env.ctx, "r3", "system:import", decided).ledger_posted).toBe(0);
    expect((POLICY.points as unknown as PointsPolicy).review_matched_object).toBe(CP);
  });

  it("reverses the entries when the outcome changes, and posts them again when it is restored", () => {
    const env = makeEnv({ root: CONTENT });
    const node = con("a");
    const support = [review("CON-a", R1), review("CON-a", R2)];
    const accepted = withObjects([node], support);
    // Two refuting reviews as well: both thresholds are met, so the node is a draft again (ADR 1002).
    const contested = withObjects([node], [...support, review("CON-a", R3, "2026-12-06", "invalid"), review("CON-a", R4, "2026-12-06", "invalid")]);
    importRepo(env.ctx, "r1", "system:import", accepted);
    expect(netOf(env.ctx, R1)).toBe(CP);
    importRepo(env.ctx, "r2", "system:import", contested);
    expect([netOf(env.ctx, R1), netOf(env.ctx, R2), netOf(env.ctx, R3)]).toEqual([0, 0, 0]);
    const rows = ledger(env.ctx).filter((r) => r.person === R1);
    expect(rows.map((r) => r.event)).toEqual([EVENT, "reversal"]);
    expect(rows[1]?.reverses).toBe(rows[0]?.seq);
    expect(importRepo(env.ctx, "r3", "system:import", contested).ledger_posted).toBe(0);
    importRepo(env.ctx, "r4", "system:import", accepted);
    expect(netOf(env.ctx, R1)).toBe(CP);
    expect(ledger(env.ctx).filter((r) => r.person === R1).map((r) => r.event)).toEqual([EVENT, "reversal", EVENT]);
  });

  it("backfills on the first settlement after the release, and a rebuild from the audit log reproduces it", () => {
    // Before the release: the policy has no amount, so the decided reviews are in the repository but unpaid.
    const policy = structuredClone(POLICY);
    (policy.points as Record<string, unknown>).review_matched_object = 0;
    const env = makeEnv({ root: CONTENT, policy });
    const nodes = [con("a"), con("b")];
    const repo = withObjects(nodes, nodes.flatMap((n) => [review(n.data.id, R1), review(n.data.id, R2)]));
    importRepo(env.ctx, "r1", "system:import", repo);
    expect(reviewRows(env.ctx)).toEqual([]);
    // The release: same database, the new policy value. The next import posts everything already decided, once.
    const released = makeCtx({ db: env.ctx.db, clock: env.clock, github: env.gh, repoRoot: CONTENT, config: env.ctx.config, secrets: env.ctx.secrets, policy: POLICY, random: () => 0 });
    expect(importRepo(released, "r2", "system:import", repo).ledger_posted).toBe(4);
    expect(reviewRows(released)).toEqual([[R1, "CON-a", CP], [R1, "CON-b", CP], [R2, "CON-a", CP], [R2, "CON-b", CP]]);
    expect(importRepo(released, "r3", "system:import", repo).ledger_posted).toBe(0);

    const fresh = makeCtx({ db: openDb(":memory:"), clock: env.clock, github: env.gh, repoRoot: CONTENT, config: env.ctx.config, secrets: env.ctx.secrets, policy: POLICY, random: () => 0 });
    rebuildFromAudit(fresh, allAudit(released.db));
    const dump = (ctx: Ctx) => JSON.stringify(all(ctx.db, "SELECT * FROM ledger ORDER BY seq"));
    expect(dump(fresh)).toBe(dump(released));
    expect(importRepo(fresh, "after-rebuild", "system:import", repo).ledger_posted).toBe(0);
  });

  it("agrees with the tier's matched-review count, and is not an accepted output", async () => {
    const env = makeEnv({ root: CONTENT });
    await env.signIn(R1, "reviewer-one");
    const nodes = [con("a"), con("b"), con("c"), con("d")];
    // R1 matches three objects and misses one (CON-d is accepted against R1's refuting verdict).
    const reviews = [
      ...nodes.slice(0, 3).flatMap((n) => [review(n.data.id, R1), review(n.data.id, R2)]),
      review("CON-d", R1, "2026-12-05", "invalid"), review("CON-d", R2), review("CON-d", R3),
    ];
    importRepo(env.ctx, "r1", "system:import", withObjects(nodes, reviews));
    const paid = reviewRows(env.ctx).filter((r) => r[0] === R1);
    const inputs = projectInputs(env.ctx, R1, env.clock.now());
    expect(paid).toHaveLength(3);
    expect(inputs.matched_reviews).toBe(paid.length);
    expect(inputs.match_rate).toBe(0.75);
    expect(ACCEPTED_EVENTS.has(EVENT)).toBe(false);
    expect(inputs.accepted_outputs).toBe(0);
    expect(personRow(env.ctx, R1)?.tier).toBe("T1"); // three paid reviews would be T2 if they were accepted outputs
  });
});

describe("T3 without T2 (owner decision 2026-12-12)", () => {
  // The thresholds are whatever policy/tiers.yaml says (they are loosened separately); the tests follow them.
  const T2 = POLICY.tiers.tiers.T2 as unknown as { accepted_outputs: number; distinct_days: number };
  const T3 = POLICY.tiers.tiers.T3 as unknown as { matched_reviews: number; distinct_days: number; match_rate: number };
  const none = { accepted_outputs: 0, accepted_distinct_days: 0, reversal_last_30d: false, matched_reviews: 0, matched_distinct_days: 0, match_rate: 0, independence_violations: 0 };
  const reviewer = { ...none, matched_reviews: T3.matched_reviews, matched_distinct_days: T3.distinct_days, match_rate: T3.match_rate };
  const author = { ...none, accepted_outputs: T2.accepted_outputs, accepted_distinct_days: T2.distinct_days };
  const ctxOf = (policy = POLICY) => makeEnv({ root: CONTENT, policy }).ctx;

  it("a person who only reviews reaches T3 on matched reviews, distinct days and match rate", () => {
    const ctx = ctxOf();
    expect(computeTier(ctx, true, none)).toBe("T1");
    expect(computeTier(ctx, true, reviewer)).toBe("T3");
    expect(computeTier(ctx, true, { ...reviewer, reversal_last_30d: true })).toBe("T3"); // a reversal blocks T2 only
    expect(computeTier(ctx, false, reviewer)).toBe("T0"); // the entry bar still comes first
  });
  it("each T3 requirement of policy/tiers.yaml still holds", () => {
    const ctx = ctxOf();
    expect(computeTier(ctx, true, { ...reviewer, matched_reviews: T3.matched_reviews - 1 })).toBe("T1");
    expect(computeTier(ctx, true, { ...reviewer, matched_distinct_days: T3.distinct_days - 1 })).toBe("T1");
    expect(computeTier(ctx, true, { ...reviewer, match_rate: T3.match_rate - 0.01 })).toBe("T1");
    expect(computeTier(ctx, true, { ...reviewer, independence_violations: 1 })).toBe("T1");
    // The thresholds are read from the policy in force (the pre-launch policy: 30 matched reviews on 7 days).
    const legacy = ctxOf(LEGACY_POLICY);
    expect(computeTier(legacy, true, { ...none, matched_reviews: 29, matched_distinct_days: 7, match_rate: 0.8 })).toBe("T1");
    expect(computeTier(legacy, true, { ...none, matched_reviews: 30, matched_distinct_days: 6, match_rate: 0.8 })).toBe("T1");
    expect(computeTier(legacy, true, { ...none, matched_reviews: 30, matched_distinct_days: 7, match_rate: 0.8 })).toBe("T3");
  });
  it("T2 is unchanged: accepted outputs reach T2, and T2 plus the review record is T3 as before", () => {
    const ctx = ctxOf();
    expect(computeTier(ctx, true, author)).toBe("T2");
    expect(computeTier(ctx, true, { ...author, reversal_last_30d: true })).toBe("T1");
    expect(computeTier(ctx, true, { ...author, accepted_outputs: T2.accepted_outputs - 1 })).toBe("T1");
    expect(computeTier(ctx, true, { ...author, accepted_distinct_days: T2.distinct_days - 1 })).toBe("T1");
    expect(computeTier(ctx, true, { ...reviewer, ...{ accepted_outputs: author.accepted_outputs, accepted_distinct_days: author.accepted_distinct_days } })).toBe("T3");
    expect(computeTier(ctx, true, { ...author, matched_reviews: T3.matched_reviews - 1, matched_distinct_days: T3.distinct_days, match_rate: 1 })).toBe("T2");
  });
  it("an import promotes a reviewer with ten matched object reviews on two days from T1 to T3", async () => {
    const env = makeEnv({ root: CONTENT });
    await env.signIn(R1, "reviewer-one");
    expect(personRow(env.ctx, R1)?.tier).toBe("T1");
    const nodes = Array.from({ length: 10 }, (_, i) => con(`n${i}`));
    const reviews = nodes.flatMap((n, i) => [review(n.data.id, R1, i < 5 ? "2026-12-05" : "2026-12-06"), review(n.data.id, R2)]);
    importRepo(env.ctx, "r1", "system:import", withObjects(nodes, reviews));
    const p = personRow(env.ctx, R1);
    expect(p?.tier).toBe("T3");
    expect(JSON.parse(p?.tier_inputs ?? "{}")).toMatchObject({ accepted_outputs: 0, matched_reviews: 10, matched_distinct_days: 2, computed_tier: "T3" });
    expect(netOf(env.ctx, R1)).toBe(10 * CP);
  });
});
