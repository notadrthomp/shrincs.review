import { describe, expect, it } from "vitest";
import { deriveFinding } from "../src/derive.ts";
import {
  answerPoints, deliverablePoints, findingPoints, graphPoints, pointsForOutcomes, reconcileLedger, roundHalfEven, splitHalfEven, type PointsPolicy,
} from "../src/points.ts";
import { rec, bundle, ctx, findingData, policy, reviewRec } from "./fixtures.ts";

const real = policy.points as unknown as PointsPolicy;
// The cap tests were sized for the first caps (10 points a day, 3 paid reviews per pair); they keep checking the
// mechanism with those numbers. The values in force are pinned in "launch-phase caps" below.
const pp: PointsPolicy = { ...real, graph_daily_cap: 1000, pair_cap_per_30d: 3 };
const F = "FND-000001";
const sum = (xs: { centipoints: number }[]) => xs.reduce((a, b) => a + b.centipoints, 0);
const of = (xs: { person: number; event: string; centipoints: number }[]) => xs.map((x) => [x.person, x.event, x.centipoints]);

describe("rounding and splits (§9.1)", () => {
  it("rounds half to even", () => {
    expect([0.5, 1.5, 2.5, -0.5, 2.4, 2.6].map(roundHalfEven)).toEqual([0, 2, 2, 0, 2, 3]);
  });
  it("splits conserve the total exactly", () => {
    expect(splitHalfEven(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(sum(splitHalfEven(-1500, [1, 1, 1, 1, 1, 1, 1]).map((c) => ({ centipoints: c })))).toBe(-1500);
    expect(splitHalfEven(1000, [0.7, 0.3])).toEqual([700, 300]);
    expect(splitHalfEven(5, [1, 1])).toEqual([3, 2]);
  });
});

describe("finding points (§9.2)", () => {
  it("accepted: finder gets verified-severity points, matching reviewers get review points", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const o = deriveFinding(b, ctx());
    expect(of(findingPoints(b, o, pp, { ctx: ctx() }))).toEqual([
      [1, "finding-accepted", 1000],
      [2, "review-matched", 200],
      [3, "review-matched", 200],
      [4, "review-matched", 200],
    ]);
  });
  it("co-finder shares split the award (REQ-907)", () => {
    const f = findingData(F, { authors: [1, 5], co_finder_shares: { "1": 0.75, "5": 0.25 } });
    const b = bundle(f, [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const e = findingPoints(b, deriveFinding(b, ctx()), pp, { ctx: ctx() }).filter((x) => x.event === "finding-accepted");
    expect(of(e)).toEqual([[1, "finding-accepted", 750], [5, "finding-accepted", 250]]);
  });
  it("refuted: zero-sum pool never exceeds the finder penalty", () => {
    for (const sev of ["low", "medium", "high", "critical"] as const) {
      const f = findingData(F, { claimed_severity: sev });
      const b = bundle(f, [reviewRec(F, 2, "invalid"), reviewRec(F, 3, "invalid"), reviewRec(F, 4, "invalid")]);
      const e = findingPoints(b, deriveFinding(b, ctx()), pp, { ctx: ctx() });
      expect(e.find((x) => x.event === "finding-refuted")?.centipoints).toBe(pp.finding_refuted[sev]);
      expect(sum(e)).toBeLessThanOrEqual(0);
    }
  });
  it("pair cap (3 per 30 days) and linked people stop review payouts (REQ-909)", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const o = deriveFinding(b, ctx());
    const capped = findingPoints(b, o, pp, { ctx: ctx(), history: { pairPaid: (r) => (r === 2 ? 3 : 0), linked: (r) => r === 3 } });
    expect(of(capped).map((x) => x[0])).toEqual([1, 4]);
  });
  it("duplicates: matching duplicate-of reviews get 1 pt; spam penalty from the 3rd non-corroborating duplicate", () => {
    const b = bundle(findingData(F), [reviewRec(F, 2, "duplicate-of"), reviewRec(F, 3, "duplicate-of")]);
    const o = deriveFinding(b, ctx());
    expect(of(findingPoints(b, o, pp, { ctx: ctx(), history: { duplicates30d: () => 1 } }))).toEqual([[2, "review-matched", 100], [3, "review-matched", 100]]);
    const spam = findingPoints(b, o, pp, { ctx: ctx(), history: { duplicates30d: () => 2 } });
    expect(spam.at(-1)).toMatchObject({ person: 1, event: "finding-duplicate-spam", centipoints: -200 });
    const corroborating = findingPoints(b, o, pp, { ctx: ctx(), history: { duplicates30d: () => 2 }, canonicalReceivedAt: "2026-12-01T10:00:00Z" });
    expect(corroborating.some((x) => x.event === "finding-duplicate-spam")).toBe(false);
  });
  it("withdrawal after a refuting review costs the full penalty and pays refuters", () => {
    const w = rec(`findings/${F}/withdrawal.md`, { id: F, reason_code: "x", authors: [1], created: "2026-12-05" });
    const b = { ...bundle(findingData(F), [reviewRec(F, 2, "invalid", "medium", { created: "2026-12-02" })]), withdrawal: w };
    const e = findingPoints(b, deriveFinding(b, ctx()), pp, { ctx: ctx() });
    expect(of(e)).toEqual([[1, "finding-refuted", -600], [2, "refutation-correct", 600]]);
  });
  it("pointsForOutcomes shares one pair counter", () => {
    const mk = (id: string) => bundle(findingData(id), [reviewRec(id, 2, "valid"), reviewRec(id, 3, "valid"), reviewRec(id, 4, "valid")]);
    const bs = ["FND-000001", "FND-000002", "FND-000003", "FND-000004"].map(mk);
    const e = pointsForOutcomes(bs, bs.map((b) => deriveFinding(b, ctx())), pp, { ctx: ctx() });
    expect(e.filter((x) => x.person === 2 && x.event === "review-matched")).toHaveLength(3);
  });
});

describe("launch-phase caps (ADR 0037)", () => {
  it("the repository policy is points-3: 50 points of graph work a day, 10 paid reviews per pair, 0.25 point per matched object review, other amounts unchanged", () => {
    expect(real).toMatchObject({ version: "points-3", graph_daily_cap: 5000, pair_cap_per_30d: 10, graph_node: 50, graph_link: 20, review_matched_object: 25 });
    expect(real.finding_accepted).toEqual({ informational: 100, low: 300, medium: 1000, high: 3000, critical: 6000 });
    // 100 nodes of 70 cp in one day (7000 uncapped) pay 5000.
    const items = Array.from({ length: 100 }, (_, i) => ({ subject: `CON-n${i}`, authors: [1], links: 1, day: "2026-12-10" }));
    expect(sum(graphPoints(items, real))).toBe(5000);
    // The pair cap stops the 11th paid review of the same author, not the 4th.
    const b = bundle(findingData(F), [reviewRec(F, 2, "valid"), reviewRec(F, 3, "valid"), reviewRec(F, 4, "valid")]);
    const paid = (prior: number) => of(findingPoints(b, deriveFinding(b, ctx()), real, { ctx: ctx(), history: { pairPaid: (r) => (r === 2 ? prior : 0) } })).map((x) => x[0]);
    expect(paid(9)).toEqual([1, 2, 3, 4]);
    expect(paid(10)).toEqual([1, 3, 4]);
  });
});

describe("deliverables, graph and answers", () => {
  it("deliverables use fixed amounts or the locked amount within range", () => {
    expect(of(deliverablePoints({ kind: "failed-refutation", subject: "GRV-000001", authors: [1] }, pp))).toEqual([[1, "failed-refutation-accepted", 200]]);
    expect(deliverablePoints({ kind: "proof", subject: "PRF-000001", authors: [1], points_locked: 99999 }, pp)[0]?.centipoints).toBe(4000);
    expect(deliverablePoints({ kind: "explainer", subject: "EXP-01-a", authors: [1, 2] }, pp).map((x) => x.centipoints)).toEqual([400, 400]);
  });
  it("graph points cap at 10 pts per person per UTC day", () => {
    const items = Array.from({ length: 30 }, (_, i) => ({ subject: `CON-n${i}`, authors: [1], links: 1, day: "2026-12-10" }));
    expect(sum(graphPoints(items, pp))).toBe(1000);
    expect(sum(graphPoints(items.slice(0, 1), pp, { graphPointsToday: () => 990 }))).toBe(10);
  });
  it("answer points cap at 4 pts per day", () => {
    expect(answerPoints(1, true, "QST-000001", "2026-12-10", pp)[0]?.centipoints).toBe(400);
    expect(answerPoints(1, false, "QST-000001", "2026-12-10", pp, { answerPointsToday: () => 300 })[0]?.centipoints).toBe(100);
  });
});

describe("reconcileLedger (REQ-903, REQ-5104)", () => {
  it("reverses changed entries and appends new ones; unchanged entries produce nothing", () => {
    const posted = [{ person: 1, centipoints: 1000, event: "finding-accepted", subject: F, policy_version: "points-1" }];
    expect(reconcileLedger(posted, posted, "points-1")).toEqual([]);
    const r = reconcileLedger(posted, [{ ...posted[0]!, centipoints: 300 }], "points-2");
    expect(of(r)).toEqual([[1, "reversal", -1000], [1, "finding-accepted", 300]]);
    expect(reconcileLedger([...posted, ...r], [{ ...posted[0]!, centipoints: 300 }], "points-2")).toEqual([]);
  });
});
