// Matched object reviews (policy/points.yaml `review_matched_object`, owner decision 2026-12-12). Pure rule tests.
import { describe, expect, it } from "vitest";
import type { Designation } from "../src/auto-review.ts";
import type { CommonFrontMatter, RecordFile, ReviewFrontMatter } from "../src/model.ts";
import { OBJECT_POINT_EVENTS, OBJECT_REVIEW_MATCHED_EVENT, matchedObjectReviews, objectPoints, type PointsPolicy } from "../src/points.ts";
import { common, conRec, ctx, emptyRepo, policy, rec, reviewRec } from "./fixtures.ts";

const pp = policy.points as unknown as PointsPolicy;
const CP = 25;
const reviewsOnly = (xs: { person: number; event: string; subject: string; centipoints: number }[]) =>
  xs.filter((x) => x.event === OBJECT_REVIEW_MATCHED_EVENT).map((x) => [x.person, x.subject, x.centipoints]);

let seq = 0;
const objReview = (subject: string, reviewer: number, verdict: "valid" | "valid-narrower" | "invalid" | "not-reproducible" | "needs-info" = "valid", extra: Partial<ReviewFrontMatter> = {}): RecordFile<ReviewFrontMatter> => {
  const r = reviewRec(subject, reviewer, verdict as never).data;
  const id = `REV-8${String(++seq).padStart(5, "0")}`;
  return rec(`reviews/${id}.md`, { ...r, id, subject, created: "2026-12-01", updated: "2026-12-01", ...extra } as ReviewFrontMatter);
};
const valid = (at: string): Designation => ({ object: "", verdict: "valid", severity: null, duplicate_of: null, effect: "decides", confirmed: false, at });

describe("matched object reviews (review_matched_object)", () => {
  it("the policy pays 0.25 point and the event is settled with the other object events", () => {
    expect(pp.review_matched_object).toBe(CP);
    expect(OBJECT_POINT_EVENTS).toContain(OBJECT_REVIEW_MATCHED_EVENT);
  });
  it("pays each reviewer whose verdict agrees with an accepted object, and nothing while it is undecided", () => {
    const n = conRec("a");
    expect(reviewsOnly(objectPoints(emptyRepo({ nodes: [n], reviews: [objReview("CON-a", 8)] }), ctx(), pp))).toEqual([]);
    const reviews = [objReview("CON-a", 8), objReview("CON-a", 9, "valid-narrower"), objReview("CON-a", 10, "invalid"), objReview("CON-a", 11, "needs-info")];
    const out = objectPoints(emptyRepo({ nodes: [n], reviews }), ctx(), pp);
    expect(reviewsOnly(out)).toEqual([[8, "CON-a", CP], [9, "CON-a", CP]]);
    // The entry names the review record and the policy version; the author's graph points are unchanged.
    expect(out.find((e) => e.person === 8)).toMatchObject({ note: reviews[0]!.data.id, policy_version: pp.version });
    expect(out.filter((e) => e.event === "graph-accepted").map((e) => [e.person, e.centipoints])).toEqual([[1, pp.graph_node]]);
  });
  it("pays the refuting reviewers of a rejected object, not the supporting one", () => {
    const reviews = [objReview("CON-a", 8, "invalid"), objReview("CON-a", 9, "not-reproducible"), objReview("CON-a", 10)];
    expect(reviewsOnly(objectPoints(emptyRepo({ nodes: [conRec("a")], reviews }), ctx(), pp))).toEqual([[8, "CON-a", CP], [9, "CON-a", CP]]);
  });
  it("pays a matching review of an object accepted by the automatic designation (ADR 0035)", () => {
    const c = ctx({}, { designation: (id) => (id === "CON-a" ? valid("2026-12-11T07:00:00.000Z") : undefined) });
    const repo = emptyRepo({ nodes: [conRec("a"), conRec("b")], reviews: [objReview("CON-a", 8), objReview("CON-b", 8)] });
    expect(reviewsOnly(objectPoints(repo, c, pp))).toEqual([[8, "CON-a", CP]]);
  });
  it("pays one entry per reviewer and object, whatever the number of matching review records", () => {
    const reviews = [objReview("CON-a", 8), objReview("CON-a", 8, "valid-narrower"), objReview("CON-a", 9), objReview("CON-b", 8), objReview("CON-b", 9)];
    const m = matchedObjectReviews(emptyRepo({ nodes: [conRec("a"), conRec("b")], reviews }), ctx());
    expect(m.map((x) => [x.reviewer, x.subject])).toEqual([[8, "CON-a"], [9, "CON-a"], [8, "CON-b"], [9, "CON-b"]]);
    expect(m[0]?.review).toBe(reviews[0]!.data.id); // the earliest record
  });
  it("never pays an author or co-author for reviewing their own object, and pays no proof statement check", () => {
    const own = conRec("a", { authors: [1, 2] });
    const proof = rec("proofs/PRF-000001.md", common("PRF-000001", "proof") as unknown as CommonFrontMatter);
    const reviews = [objReview("CON-a", 1), objReview("CON-a", 2), objReview("CON-a", 8), objReview("CON-a", 9), objReview("PRF-000001", 8), objReview("PRF-000001", 9)];
    expect(reviewsOnly(objectPoints(emptyRepo({ nodes: [own, proof], reviews }), ctx(), pp))).toEqual([[8, "CON-a", CP], [9, "CON-a", CP]]);
  });
  it("pays nothing for a deprecated object, for one with both thresholds met, or when the policy has no amount", () => {
    const reviews = [objReview("CON-a", 8), objReview("CON-a", 9)];
    expect(reviewsOnly(objectPoints(emptyRepo({ nodes: [conRec("a", { deprecated: true })], reviews }), ctx(), pp))).toEqual([]);
    const both = [...reviews, objReview("CON-a", 10, "invalid"), objReview("CON-a", 11, "invalid")];
    expect(reviewsOnly(objectPoints(emptyRepo({ nodes: [conRec("a")], reviews: both }), ctx(), pp))).toEqual([]);
    const { review_matched_object: _, ...without } = pp;
    expect(reviewsOnly(objectPoints(emptyRepo({ nodes: [conRec("a")], reviews }), ctx(), without))).toEqual([]);
    expect(reviewsOnly(objectPoints(emptyRepo({ nodes: [conRec("a")], reviews }), ctx(), { ...pp, review_matched_object: 0 }))).toEqual([]);
  });
  it("is a pure function of its inputs: record order does not change the result", () => {
    const nodes = Array.from({ length: 6 }, (_, i) => conRec(`n${i}`));
    const reviews = nodes.flatMap((n) => [objReview(n.data.id, 8), objReview(n.data.id, 9), objReview(n.data.id, 10, "invalid")]);
    const a = objectPoints(emptyRepo({ nodes, reviews }), ctx(), pp);
    const b = objectPoints(emptyRepo({ nodes: [...nodes].reverse(), reviews: [...reviews].reverse() }), ctx(), pp);
    expect(reviewsOnly(b)).toEqual(reviewsOnly(a));
    expect(reviewsOnly(a)).toHaveLength(12);
  });
});
