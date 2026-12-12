// Settlement of accepted graph nodes and deliverables (§9.2, REQ-908, REQ-1108; issue #584). Pure rule tests.
import { describe, expect, it } from "vitest";
import { acceptanceInstant, nodeAcceptedAt } from "../src/derive.ts";
import type { Designation } from "../src/auto-review.ts";
import type { CommonFrontMatter, GraveyardFrontMatter, RecordFile, RepoContent, ReviewFrontMatter } from "../src/model.ts";
import { OBJECT_POINT_EVENTS, OBJECT_REVIEW_MATCHED_EVENT, acceptedObjects, objectPoints as allObjectPoints, type PointsPolicy } from "../src/points.ts";
import { common, conRec, ctx, emptyRepo, policy, rec, reviewRec, spcRec } from "./fixtures.ts";

// The cap tests were sized for a 10-point daily cap; they keep checking the mechanism with that number (the value in
// force is 5000 since ADR 0037, pinned in points.test.ts).
const pp = { ...(policy.points as unknown as PointsPolicy), graph_daily_cap: 1000 };
const sum = (xs: { centipoints: number }[]) => xs.reduce((a, b) => a + b.centipoints, 0);
/** Graph and deliverable entries only: matched object reviews (same function) are tested in object-review-points.test.ts. */
const objectPoints = (...args: Parameters<typeof allObjectPoints>) => allObjectPoints(...args).filter((e) => e.event !== OBJECT_REVIEW_MATCHED_EVENT);
const of = (xs: { person: number; event: string; subject: string; centipoints: number }[]) => xs.map((x) => [x.person, x.event, x.subject, x.centipoints]);

let seq = 0;
/** An object review in `reviews/` by `reviewer`, created on `created`. */
const objReview = (subject: string, reviewer: number, verdict: "valid" | "invalid" = "valid", created = "2026-12-01"): RecordFile<ReviewFrontMatter> => {
  const r = reviewRec(subject, reviewer, verdict).data;
  const id = `REV-9${String(++seq).padStart(5, "0")}`;
  return rec(`reviews/${id}.md`, { ...r, id, subject, created, updated: created } as ReviewFrontMatter);
};
const two = (subject: string, created = "2026-12-01", reviewers: [number, number] = [8, 9]) => [objReview(subject, reviewers[0], "valid", created), objReview(subject, reviewers[1], "valid", created)];
const valid = (at: string, extra: Partial<Designation> = {}): Designation => ({ object: "", verdict: "valid", severity: null, duplicate_of: null, effect: "decides", confirmed: false, at, ...extra });
const withDesignations = (m: Record<string, Designation>) => ctx({}, { designation: (id) => m[id] });
const links = (n: number) => Array.from({ length: n }, (_, i) => ({ type: "depends-on", target: `CON-t${i}` }));
const node = (path: string, id: string, type: string, extra: Record<string, unknown> = {}) => rec(path, common(id, type, extra) as unknown as CommonFrontMatter);
const grv = (id: string, kind: string, extra: Record<string, unknown> = {}) =>
  rec(`graveyard/${id}.md`, { ...common(id, "graveyard", extra), kind, subject: "TASK-000001", reason_code: "other", what_was_tried: "x", where_it_broke: "y" } as unknown as GraveyardFrontMatter);

describe("graph points (§9.2, REQ-1108)", () => {
  it("pays the node and each declared link to the author once the node is accepted, and nothing before", () => {
    const n = conRec("a", { links: links(3) });
    expect(objectPoints(emptyRepo({ nodes: [n] }), ctx(), pp)).toEqual([]);
    expect(objectPoints(emptyRepo({ nodes: [n], reviews: [objReview("CON-a", 8)] }), ctx(), pp)).toEqual([]);
    const paid = objectPoints(emptyRepo({ nodes: [n], reviews: two("CON-a") }), ctx(), pp);
    expect(of(paid)).toEqual([[1, "graph-accepted", "CON-a", pp.graph_node + 3 * pp.graph_link]]);
    expect(paid[0]?.policy_version).toBe(pp.version);
  });
  it("pays on an accepting automatic designation (ADR 0035), not on needs-info, an advisory one or a rejected node", () => {
    const repo = emptyRepo({ nodes: [conRec("a"), conRec("b"), conRec("c"), conRec("d")], reviews: [objReview("CON-d", 8, "invalid"), objReview("CON-d", 9, "invalid")] });
    const c = withDesignations({
      "CON-a": valid("2026-12-11T07:40:45.080Z"), "CON-b": valid("2026-12-11T08:00:00.000Z", { verdict: "needs-info" }),
      "CON-c": valid("2026-12-11T09:00:00.000Z", { proof_related: true }),
    });
    expect(of(objectPoints(repo, c, pp))).toEqual([[1, "graph-accepted", "CON-a", pp.graph_node]]);
  });
  it("splits a node equally among its authors, each under their own cap", () => {
    const n = conRec("a", { authors: [1, 2, 3], links: links(1) }); // 70 cp
    expect(of(objectPoints(emptyRepo({ nodes: [n], reviews: two("CON-a") }), ctx(), pp))).toEqual([
      [1, "graph-accepted", "CON-a", 24], [2, "graph-accepted", "CON-a", 23], [3, "graph-accepted", "CON-a", 23],
    ]);
  });
  it("caps each person at graph_daily_cap per UTC day of acceptance; the next day starts a fresh cap", () => {
    // 30 nodes of 70 cp on day one (2100 uncapped), 2 on day two; a co-author on one late node has their own cap.
    const nodes = Array.from({ length: 30 }, (_, i) => conRec(`n${String(i).padStart(2, "0")}`, { links: links(1), ...(i === 29 ? { authors: [1, 2] } : {}) }));
    const later = [conRec("z1"), conRec("z2")];
    const des: Record<string, Designation> = {};
    nodes.forEach((n, i) => (des[n.data.id] = valid(`2026-12-11T10:${String(i).padStart(2, "0")}:00.000Z`)));
    later.forEach((n) => (des[n.data.id] = valid("2026-12-12T00:00:01.000Z")));
    const out = objectPoints(emptyRepo({ nodes: [...later, ...nodes].reverse() }), withDesignations(des), pp);
    const mine = out.filter((e) => e.person === 1);
    const dayOne = mine.filter((e) => e.subject.startsWith("CON-n"));
    expect(sum(dayOne)).toBe(pp.graph_daily_cap);
    // In acceptance order: 14 full nodes (980), then 20 cp of the 15th, then nothing.
    expect(dayOne.map((e) => e.centipoints)).toEqual([...Array.from({ length: 14 }, () => 70), 20]);
    expect(dayOne.map((e) => e.subject)).toEqual(Array.from({ length: 15 }, (_, i) => `CON-n${String(i).padStart(2, "0")}`));
    expect(of(mine.filter((e) => e.subject.startsWith("CON-z")))).toEqual([[1, "graph-accepted", "CON-z1", 50], [1, "graph-accepted", "CON-z2", 50]]);
    // The co-author of the 30th node is far below their own cap and gets their half.
    expect(of(out.filter((e) => e.person === 2))).toEqual([[2, "graph-accepted", "CON-n29", 35]]);
    for (const p of [1, 2]) for (const day of ["2026-12-11", "2026-12-12"]) {
      const ids = new Set(acceptedObjects(emptyRepo({ nodes: [...later, ...nodes] }), withDesignations(des)).filter((a) => a.day === day).map((a) => a.subject));
      expect(sum(out.filter((e) => e.person === p && ids.has(e.subject)))).toBeLessThanOrEqual(pp.graph_daily_cap);
    }
  });
  it("is a pure function of its inputs: record order does not change the result", () => {
    const nodes = Array.from({ length: 25 }, (_, i) => conRec(`n${i}`, { links: links(i % 4), authors: i % 3 === 0 ? [1, 2] : [1] }));
    const reviews = nodes.flatMap((n, i) => two(n.data.id, i % 2 === 0 ? "2026-12-01" : "2026-12-02"));
    const a = objectPoints(emptyRepo({ nodes, reviews }), ctx(), pp);
    const b = objectPoints(emptyRepo({ nodes: [...nodes].reverse(), reviews: [...reviews].reverse() }), ctx(), pp);
    expect(b).toEqual(a);
    expect(objectPoints(emptyRepo({ nodes, reviews }), ctx(), pp)).toEqual(a);
  });
  it("only curated node types earn graph points; deprecated and superseded nodes earn nothing", () => {
    const spc = spcRec("s");
    const old = conRec("old");
    const newer = conRec("new", { links: [{ type: "supersedes", target: "CON-old" }] });
    const gone = conRec("gone", { deprecated: true });
    const prf = node("proofs/registry/PRF-000001.md", "PRF-000001", "proof");
    const repo = emptyRepo({ nodes: [spc, old, newer, gone, prf], reviews: [spc, old, newer, gone, prf].flatMap((n) => two(n.data.id)) });
    expect(of(objectPoints(repo, ctx(), pp))).toEqual([[1, "graph-accepted", "CON-new", 70], [1, "graph-accepted", "SPC-s", 70]]);
  });
  it("reviews by an author do not accept their own node", () => {
    const n = conRec("a", { authors: [1, 2] });
    expect(objectPoints(emptyRepo({ nodes: [n], reviews: [objReview("CON-a", 2), objReview("CON-a", 8)] }), ctx(), pp)).toEqual([]);
  });
});

describe("acceptance date", () => {
  it("is the day the second supporting review was created, or the designation time, whichever is earlier", () => {
    const n = conRec("a");
    const reviews = [objReview("CON-a", 8, "valid", "2026-12-03"), objReview("CON-a", 9, "valid", "2026-12-05"), objReview("CON-a", 7, "valid", "2026-12-09")];
    expect(nodeAcceptedAt(n, [], ctx())).toBeUndefined();
    expect(nodeAcceptedAt(n, reviews.slice(0, 1), ctx())).toBeUndefined();
    expect(nodeAcceptedAt(n, reviews, ctx())).toBe("2026-12-05T23:59:59.999Z");
    expect(nodeAcceptedAt(n, reviews, withDesignations({ "CON-a": valid("2026-12-04T10:00:00.000Z") }))).toBe("2026-12-04T10:00:00.000Z");
    expect(nodeAcceptedAt(n, reviews, withDesignations({ "CON-a": valid("2026-12-07T10:00:00.000Z") }))).toBe("2026-12-05T23:59:59.999Z");
    // Reviews dated the designation's own day never move the acceptance earlier (a bare date is the end of its day).
    expect(nodeAcceptedAt(n, two("CON-a", "2026-12-04"), withDesignations({ "CON-a": valid("2026-12-04T10:00:00.000Z") }))).toBe("2026-12-04T10:00:00.000Z");
    expect(nodeAcceptedAt(n, [], withDesignations({ "CON-a": valid("2026-12-04T10:00:00.000Z", { verdict: "needs-info" }) }))).toBeUndefined();
    // Designated again after an edit: the run of accepting designations began earlier, and that date stands.
    expect(nodeAcceptedAt(n, [], withDesignations({ "CON-a": valid("2026-12-08T10:00:00.000Z", { accepted_since: "2026-12-04T10:00:00.000Z" }) }))).toBe("2026-12-04T10:00:00.000Z");
  });
  it("reads bare dates as the end of the UTC day and normalises timestamps", () => {
    expect(acceptanceInstant("2026-12-11")).toBe("2026-12-11T23:59:59.999Z");
    expect(acceptanceInstant("2026-12-11T20:00:00-05:00")).toBe("2026-12-12T01:00:00.000Z");
    expect(acceptanceInstant("soon")).toBe("9999-12-31T23:59:59.999Z");
  });
  it("applies the cap on the acceptance day, not the day the node was written", () => {
    const nodes = Array.from({ length: 12 }, (_, i) => conRec(`n${String(i).padStart(2, "0")}`, { links: links(5), created: "2026-12-01" })); // 150 cp each
    const reviews = nodes.flatMap((n, i) => two(n.data.id, i < 6 ? "2026-12-02" : "2026-12-03"));
    const out = objectPoints(emptyRepo({ nodes, reviews }), ctx(), pp);
    expect(sum(out)).toBe(1800); // 900 a day: under the cap on both days
    const oneDay = objectPoints(emptyRepo({ nodes, reviews: nodes.flatMap((n) => two(n.data.id, "2026-12-02")) }), ctx(), pp);
    expect(sum(oneDay)).toBe(pp.graph_daily_cap);
  });
});

describe("deliverables (REQ-908)", () => {
  it("pays accepted null results, failed refutations and explainer modules their policy amount, split equally", () => {
    const nul = grv("GRV-000001", "null-result");
    const fr = grv("GRV-000002", "failed-refutation", { authors: [1, 2] });
    const other = grv("GRV-000003", "abandoned-approach");
    const draft = grv("GRV-000004", "null-result");
    const exp = node("explainer/modules/EXP-01-a.md", "EXP-01-a", "explainer", { authors: [3] });
    const repo: RepoContent = emptyRepo({
      graveyard: [nul, fr, other, draft], nodes: [exp],
      reviews: [...two("GRV-000001"), ...two("GRV-000002"), ...two("GRV-000003"), objReview("GRV-000004", 8), ...two("EXP-01-a")],
    });
    expect(of(objectPoints(repo, ctx(), pp)).sort()).toEqual([
      [1, "failed-refutation-accepted", "GRV-000002", 100],
      [1, "null-result-accepted", "GRV-000001", pp.null_result_accepted],
      [2, "failed-refutation-accepted", "GRV-000002", 100],
      [3, "explainer-approved", "EXP-01-a", pp.explainer_module],
    ]);
  });
  it("pays vector sets and adapters only the amount their lease locked, clamped to the range; deliverables are not capped", () => {
    const tvs = Array.from({ length: 4 }, (_, i) => node(`crosstest/vectors/TVS-00000${i + 1}.md`, `TVS-00000${i + 1}`, "test-vector-set"));
    const adp = node("crosstest/adapters/ADP-x/ADP-x.md", "ADP-x", "adapter");
    const repo = emptyRepo({ nodes: [...tvs, adp], reviews: [...tvs, adp].flatMap((n) => two(n.data.id)) });
    expect(objectPoints(repo, ctx(), pp)).toEqual([]);
    expect(objectPoints(repo, ctx(), pp, { pointsLocked: () => null })).toEqual([]);
    const locked: Record<string, number> = { "TVS-000001": 500, "TVS-000002": 4000, "TVS-000003": 99999, "ADP-x": 100 };
    expect(of(objectPoints(repo, ctx(), pp, { pointsLocked: (id) => locked[id] })).sort()).toEqual([
      [1, "adapter-accepted", "ADP-x", pp.deliverable_range[0]],
      [1, "vectors-accepted", "TVS-000001", 500],
      [1, "vectors-accepted", "TVS-000002", 4000],
      [1, "vectors-accepted", "TVS-000003", pp.deliverable_range[1]],
    ]);
  });
  it("names every event it can emit in OBJECT_POINT_EVENTS", () => {
    const repo = emptyRepo({
      nodes: [conRec("a"), node("crosstest/vectors/TVS-000001.md", "TVS-000001", "test-vector-set"), node("crosstest/adapters/ADP-x/ADP-x.md", "ADP-x", "adapter"), node("explainer/modules/EXP-01-a.md", "EXP-01-a", "explainer")],
      graveyard: [grv("GRV-000001", "null-result"), grv("GRV-000002", "failed-refutation")],
    });
    repo.reviews = [...repo.nodes, ...repo.graveyard].flatMap((n) => two(String(n.data.id)));
    const events = new Set(allObjectPoints(repo, ctx(), pp, { pointsLocked: () => 300 }).map((e) => e.event));
    expect([...events].sort()).toEqual([...OBJECT_POINT_EVENTS].sort());
  });
});
