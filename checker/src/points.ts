// Points (01 §9.1–9.3, REQ-901–909, policy/points.yaml). Pure: outcomes in, ledger entry drafts out.
// All amounts are integer centipoints. The API assigns seq/time and appends; nothing is edited (REQ-903).
import { deriveNodeStatus, nodeAcceptedAt, supersessions, type CountedReview, type DeriveContext, type FindingOutcome } from "./derive.ts";
import type { CommonFrontMatter, FindingBundle, RecordFile, RepoContent, ReviewFrontMatter, Severity } from "./model.ts";

export interface PointsPolicy {
  version: string;
  finding_accepted: Record<Severity, number>;
  finding_refuted: Record<Severity, number>;
  duplicate_spam_penalty: number;
  duplicate_free_count_30d: number;
  corroboration_window_hours: number;
  review_matched_accept: Record<Severity, number>;
  review_matched_duplicate: number;
  /** Per matched review of a curated node or deliverable (owner decision 2026-12-12). Absent or 0 = not paid. */
  review_matched_object?: number;
  base_refute_rate: Record<Severity, number>;
  failed_refutation_accepted: number;
  null_result_accepted: number;
  deliverable_range: [number, number];
  explainer_module: number;
  graph_node: number;
  graph_link: number;
  graph_daily_cap: number;
  answer_accepted: number;
  answer_accepted_badge: number;
  answer_daily_cap: number;
  question_promoted: number;
  lead_produced_finding: number;
  /** ADR 0033: asker credit when another person's finding from a follow-up's auto task is accepted. */
  follow_up_credit?: number;
  pair_cap_per_30d: number;
}

export interface LedgerDraft {
  person: number;
  centipoints: number;
  event: string;
  subject: string;
  policy_version: string;
  note?: string;
}

/** Facts from the ledger history the pure rule needs (REQ-909, §9.2 duplicates and daily caps). */
export interface PointsHistory {
  /** Paid reviews by `reviewer` on `author`'s submissions in the last 30 days, before this computation. */
  pairPaid?: (reviewer: number, author: number) => number;
  /** Maintainer-recorded identity link or one-way review exclusion (REQ-593) between two people. */
  linked?: (a: number, b: number) => boolean;
  /** Prior non-corroborating duplicates by this person in the last 30 days. */
  duplicates30d?: (person: number) => number;
  /** Graph points already posted to this person on this UTC day. */
  graphPointsToday?: (person: number, day: string) => number;
  /** Answer points already posted to this person on this UTC day. */
  answerPointsToday?: (person: number, day: string) => number;
}

/** Round half to even (banker's rounding) to an integer. */
export function roundHalfEven(x: number): number {
  const f = Math.floor(x);
  const d = x - f;
  if (Math.abs(d - 0.5) < 1e-9) return f % 2 === 0 ? f : f + 1;
  return Math.round(x);
}

/**
 * Split an integer total by weights. Each share is rounded half-even; any residue from rounding is then
 * assigned ±1 centipoint at a time by largest remainder (ties: earlier index), so the parts always sum
 * exactly to the total (REQ-906: a split never raises the total). ADR-1004.
 */
export function splitHalfEven(total: number, weights: number[]): number[] {
  const sum = weights.reduce((a, b) => a + b, 0);
  if (weights.length === 0 || sum <= 0) return weights.map(() => 0);
  const raw = weights.map((w) => (total * w) / sum);
  const parts = raw.map(roundHalfEven);
  let diff = total - parts.reduce((a, b) => a + b, 0);
  const order = raw.map((r, i) => ({ i, rem: r - Math.floor(r) })).sort((a, b) => (diff > 0 ? b.rem - a.rem : a.rem - b.rem) || a.i - b.i);
  for (let k = 0; diff !== 0 && k < order.length * 2; k++) {
    const idx = order[k % order.length]?.i ?? 0;
    const step = diff > 0 ? 1 : -1;
    parts[idx] = (parts[idx] ?? 0) + step;
    diff -= step;
  }
  return parts;
}

/** Finder shares from co_finder_shares (REQ-907) or equal. */
export function finderShares(bundle: FindingBundle): { person: number; weight: number }[] {
  const f = bundle.finding.data;
  const shares = f.co_finder_shares;
  return (f.authors ?? []).map((a) => ({ person: a, weight: shares ? (shares[String(a)] ?? 0) : 1 }));
}

export interface FindingPointsOptions {
  ctx: Pick<DeriveContext, "people">;
  history?: PointsHistory;
  /** When this finding is a duplicate: the canonical finding's receipt time, for the 24 h corroboration window. */
  canonicalReceivedAt?: string;
}

/**
 * Ledger drafts for one decided finding (§9.2). Non-terminal states yield nothing (REQ-901).
 * Pair cap and linked-people rules (REQ-909) apply to every review/refutation payout; the per-pair counts
 * include payouts made earlier in the same call through `paidInCall`.
 */
export function findingPoints(bundle: FindingBundle, outcome: FindingOutcome, pp: PointsPolicy, opts: FindingPointsOptions, paidInCall = new Map<string, number>()): LedgerDraft[] {
  const f = bundle.finding.data;
  const v = pp.version;
  const out: LedgerDraft[] = [];
  const authors = f.authors ?? [];
  const shares = finderShares(bundle);
  const toFinders = (total: number, event: string) => {
    splitHalfEven(total, shares.map((s) => s.weight)).forEach((cp, i) => {
      const person = shares[i]?.person;
      if (person !== undefined && cp !== 0) out.push({ person, centipoints: cp, event, subject: f.id, policy_version: v });
    });
  };
  const h = opts.history ?? {};
  const isLinked = (reviewer: number) => {
    return authors.some((a) => h.linked?.(reviewer, a) === true);
  };
  /** Whether a payout to `reviewer` is allowed; records it against the pair when it is. */
  const mayPay = (reviewer: number): string | undefined => {
    if (isLinked(reviewer)) return "linked";
    const author = authors[0] ?? 0;
    const key = `${reviewer}|${author}`;
    const prior = (h.pairPaid?.(reviewer, author) ?? 0) + (paidInCall.get(key) ?? 0);
    if (prior >= pp.pair_cap_per_30d) return "pair-cap";
    paidInCall.set(key, (paidInCall.get(key) ?? 0) + 1);
    return undefined;
  };
  const counted = outcome.reviews.filter((r) => r.counted);
  const refuters = counted.filter((r) => r.verdict === "invalid" || r.verdict === "not-reproducible" || r.verdict === "out-of-scope");

  const refutation = (claimed: Severity) => {
    const penalty = pp.finding_refuted[claimed];
    toFinders(penalty, "finding-refuted");
    // Q(claimed): for non-accepted outcomes `quorum_needed` is the claimed level's quorum (plus any echo-review extra).
    const pool = Math.min(Math.abs(penalty), outcome.quorum_needed * pp.base_refute_rate[claimed]);
    payEqual(refuters, pool, "refutation-correct");
  };
  const payEqual = (rs: CountedReview[], pool: number, event: string) => {
    if (rs.length === 0 || pool <= 0) return;
    const parts = splitHalfEven(pool, rs.map(() => 1));
    rs.forEach((r, i) => {
      const reason = mayPay(r.reviewer);
      // Capped or linked shares are simply not paid: the pool is never redistributed, so the sum stays ≤ 0.
      if (!reason) out.push({ person: r.reviewer, centipoints: parts[i] ?? 0, event, subject: f.id, policy_version: v, note: r.id });
    });
  };

  switch (outcome.state) {
    case "accepted": {
      const s = outcome.verified_severity ?? f.claimed_severity;
      toFinders(pp.finding_accepted[s], "finding-accepted");
      for (const r of counted.filter((x) => x.verdict === "valid" || x.verdict === "valid-narrower")) {
        if (!mayPay(r.reviewer)) out.push({ person: r.reviewer, centipoints: pp.review_matched_accept[s], event: "review-matched", subject: f.id, policy_version: v, note: r.id });
      }
      break;
    }
    case "refuted":
      refutation(f.claimed_severity);
      break;
    case "withdrawn":
      if (outcome.withdrawn_after_refutation) refutation(f.claimed_severity);
      break;
    case "duplicate": {
      for (const r of counted.filter((x) => x.verdict === "duplicate-of" && x.duplicate_of === outcome.duplicate_of)) {
        if (!mayPay(r.reviewer)) out.push({ person: r.reviewer, centipoints: pp.review_matched_duplicate, event: "review-matched", subject: f.id, policy_version: v, note: r.id });
      }
      const finder = authors[0];
      const corroborates = opts.canonicalReceivedAt !== undefined &&
        Math.abs(Date.parse(f.created) - Date.parse(opts.canonicalReceivedAt)) <= pp.corroboration_window_hours * 3_600_000;
      if (finder !== undefined && !corroborates && (h.duplicates30d?.(finder) ?? 0) >= pp.duplicate_free_count_30d) {
        out.push({ person: finder, centipoints: pp.duplicate_spam_penalty, event: "finding-duplicate-spam", subject: f.id, policy_version: v });
      }
      break;
    }
    default:
      break;
  }
  return out;
}

export interface DeliverableInput {
  kind: "failed-refutation" | "null-result" | "explainer" | "proof" | "proof-recheck" | "vectors" | "adapter" | "model";
  subject: string;
  authors: number[];
  /** Fixed at lease time for proofs, rechecks, vectors, adapters and model sections (REQ-904). */
  points_locked?: number;
}

const DELIVERABLE_EVENT: Record<DeliverableInput["kind"], string> = {
  "failed-refutation": "failed-refutation-accepted",
  "null-result": "null-result-accepted",
  explainer: "explainer-approved",
  proof: "proof-accepted",
  "proof-recheck": "proof-recheck-accepted",
  vectors: "vectors-accepted",
  adapter: "adapter-accepted",
  model: "model-accepted",
};

/** Points for an accepted deliverable (REQ-908), split equally among its authors. */
export function deliverablePoints(d: DeliverableInput, pp: PointsPolicy): LedgerDraft[] {
  let total: number;
  if (d.kind === "failed-refutation") total = pp.failed_refutation_accepted;
  else if (d.kind === "null-result") total = pp.null_result_accepted;
  else if (d.kind === "explainer") total = pp.explainer_module;
  else {
    const [lo, hi] = pp.deliverable_range;
    total = Math.min(hi, Math.max(lo, d.points_locked ?? lo));
  }
  return splitHalfEven(total, d.authors.map(() => 1))
    .map((cp, i) => ({ person: d.authors[i] ?? 0, centipoints: cp, event: DELIVERABLE_EVENT[d.kind], subject: d.subject, policy_version: pp.version }))
    .filter((e) => e.centipoints !== 0);
}

export interface AcceptedGraphItem {
  subject: string;
  authors: number[];
  links: number;
  /** UTC day (YYYY-MM-DD) of acceptance. */
  day: string;
}

/** Graph points: 0.5 pt per accepted node and 0.2 per link, capped at 10 pts/person/UTC day (§9.2, REQ-1108). */
export function graphPoints(items: AcceptedGraphItem[], pp: PointsPolicy, history: PointsHistory = {}): LedgerDraft[] {
  const used = new Map<string, number>();
  const out: LedgerDraft[] = [];
  for (const it of items) {
    const total = pp.graph_node + it.links * pp.graph_link;
    splitHalfEven(total, it.authors.map(() => 1)).forEach((cp, i) => {
      const person = it.authors[i];
      if (person === undefined) return;
      const key = `${person}|${it.day}`;
      const already = used.get(key) ?? history.graphPointsToday?.(person, it.day) ?? 0;
      const pay = Math.max(0, Math.min(cp, pp.graph_daily_cap - already));
      used.set(key, already + pay);
      if (pay > 0) out.push({ person, centipoints: pay, event: "graph-accepted", subject: it.subject, policy_version: pp.version });
    });
  }
  return out;
}

/** Curated graph node prefixes (REQ-1108). Only these earn `graph-accepted`. */
export const GRAPH_NODE_PREFIXES: readonly string[] = ["CON", "SPC", "COD", "IMP", "QST"];

/**
 * Events `objectPoints` owns. Settlement reconciles the posted ledger against it for exactly these events, so a
 * hand-posted entry under one of them is treated like any other posted entry of that event.
 */
export const OBJECT_POINT_EVENTS: readonly string[] = [
  "graph-accepted", "null-result-accepted", "failed-refutation-accepted", "vectors-accepted", "adapter-accepted", "explainer-approved",
  "object-review-matched",
];

/** Ledger event of a matched object review. Not an accepted output for tiers (it counts for T3 as a matched review). */
export const OBJECT_REVIEW_MATCHED_EVENT = "object-review-matched";

const OBJECT_SUPPORT = new Set(["valid", "valid-narrower"]);
const OBJECT_REFUTE = new Set(["invalid", "not-reproducible", "out-of-scope"]);

export interface MatchedObjectReview {
  subject: string;
  reviewer: number;
  /** The reviewer's earliest matching review record of this object. */
  review: string;
}

/**
 * Object reviews whose verdict agrees with the decided outcome of the object they review, one per reviewer and
 * object (owner decision 2026-12-12). The definition is the one the API uses to mark a review as matched for tiers
 * (`markMatched` on import): the object is a node on `main` whose derived status is accepted (a supporting verdict
 * matches) or rejected (a refuting verdict matches); every review record of the object counts, whatever its round.
 * Two cases are left out here that can never be the reviewer's own credit or have no settled rule: a review by one
 * of the object's authors, and proofs (`PRF-`, whose acceptance rule is not `deriveNodeStatus`).
 * A draft, deprecated or undecided object has no matched reviews, so an entry is reversed when the outcome changes.
 */
export function matchedObjectReviews(repo: RepoContent, ctx: DeriveContext): MatchedObjectReview[] {
  const bySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const r of repo.reviews) bySubject.set(r.data.subject, [...(bySubject.get(r.data.subject) ?? []), r]);
  const out: MatchedObjectReview[] = [];
  for (const n of repo.nodes) {
    const id = n.data.id;
    if (typeof id !== "string" || id.startsWith("PRF-")) continue;
    const reviews = bySubject.get(id);
    const authors = cleanAuthors(n.data.authors);
    if (!reviews || authors.length === 0) continue;
    const status = deriveNodeStatus(n, reviews, ctx);
    const side = status === "accepted" ? OBJECT_SUPPORT : status === "rejected" ? OBJECT_REFUTE : undefined;
    if (!side) continue;
    const seen = new Set<number>();
    const ordered = [...reviews].sort((a, b) => String(a.data.created ?? "").localeCompare(String(b.data.created ?? "")) || String(a.data.id ?? "").localeCompare(String(b.data.id ?? "")));
    for (const r of ordered) {
      const reviewer = r.data.authors?.[0];
      if (typeof reviewer !== "number" || !Number.isInteger(reviewer) || authors.includes(reviewer) || seen.has(reviewer)) continue;
      if (!side.has(String(r.data.verdict ?? ""))) continue;
      seen.add(reviewer);
      out.push({ subject: id, reviewer, review: String(r.data.id ?? "") });
    }
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject) || a.reviewer - b.reviewer);
}

export interface ObjectPointsFacts {
  /** Centipoints fixed at lease time (REQ-904) for the lease that reserved this deliverable's ID. Absent = none locked. */
  pointsLocked?: (subjectId: string) => number | null | undefined;
}

/** One accepted object and what `objectPoints` makes of it (for the public explanation and the dry run). */
export interface AcceptedObject {
  subject: string;
  event: string;
  authors: number[];
  /** Acceptance instant (`nodeAcceptedAt`) and its UTC day; the daily cap is applied on this day. */
  at: string;
  day: string;
  /** Graph nodes only: links declared in the node's front matter. */
  links?: number;
}

function cleanAuthors(a: unknown): number[] {
  return Array.isArray(a) ? [...new Set(a.filter((x): x is number => typeof x === "number" && Number.isInteger(x)))] : [];
}

/**
 * Accepted curated nodes and deliverables in a repo, in settlement order (acceptance instant, then ID). "Accepted"
 * is the published derived status (`deriveNodeStatus`: counted object reviews and the ADR 0035 designation);
 * deprecated or superseded nodes are not accepted. Proofs (`PRF-`) are left out: their REQ-908 rule (checker
 * verdict plus statement-check quorum) is not what `deriveNodeStatus` evaluates.
 */
export function acceptedObjects(repo: RepoContent, ctx: DeriveContext): AcceptedObject[] {
  const sup = supersessions(repo);
  const bySubject = new Map<string, RecordFile<ReviewFrontMatter>[]>();
  for (const r of repo.reviews) bySubject.set(r.data.subject, [...(bySubject.get(r.data.subject) ?? []), r]);
  const out: AcceptedObject[] = [];
  const consider = (n: RecordFile<CommonFrontMatter>, event: string | undefined, links?: number) => {
    const id = n.data.id;
    if (!event || typeof id !== "string") return;
    const reviews = bySubject.get(id) ?? [];
    if (deriveNodeStatus(n, reviews, ctx, sup.get(id)) !== "accepted") return;
    const at = nodeAcceptedAt(n, reviews, ctx);
    const authors = cleanAuthors(n.data.authors);
    if (!at || authors.length === 0) return;
    out.push({ subject: id, event, authors, at, day: at.slice(0, 10), ...(links === undefined ? {} : { links }) });
  };
  for (const n of repo.nodes) {
    const prefix = String(n.data.id ?? "").split("-")[0] ?? "";
    if (GRAPH_NODE_PREFIXES.includes(prefix)) consider(n, "graph-accepted", Array.isArray(n.data.links) ? n.data.links.length : 0);
    else consider(n, prefix === "TVS" ? "vectors-accepted" : prefix === "ADP" ? "adapter-accepted" : prefix === "EXP" ? "explainer-approved" : undefined);
  }
  for (const g of repo.graveyard) {
    consider(g as RecordFile<CommonFrontMatter>, g.data.kind === "null-result" ? "null-result-accepted" : g.data.kind === "failed-refutation" ? "failed-refutation-accepted" : undefined);
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || a.subject.localeCompare(b.subject));
}

const DELIVERABLE_KIND: Record<string, DeliverableInput["kind"]> = {
  "null-result-accepted": "null-result", "failed-refutation-accepted": "failed-refutation", "vectors-accepted": "vectors",
  "adapter-accepted": "adapter", "explainer-approved": "explainer",
};

/**
 * Ledger drafts for every accepted curated node and deliverable (§9.2, REQ-908, REQ-1108; issue #584). A pure
 * function of the repo, the derive context (designations) and the lease facts, so re-running it or rebuilding
 * from the same inputs gives the same entries.
 * - Graph: `graph_node` plus `graph_link` per declared link, split equally among the node's authors, capped at
 *   `graph_daily_cap` per person per UTC day of acceptance, in acceptance order (then node ID).
 * - Deliverables: the amounts of `deliverablePoints`, split equally among the authors; no cap. Null results and
 *   failed refutations (`GRV-`) and explainer modules have a policy amount; vector sets and adapters are paid
 *   only the amount their lease locked.
 * - Matched object reviews: `review_matched_object` to the reviewer, one entry per reviewer and object
 *   (`matchedObjectReviews`); no cap, no split.
 */
export function objectPoints(repo: RepoContent, ctx: DeriveContext, pp: PointsPolicy, facts: ObjectPointsFacts = {}): LedgerDraft[] {
  const accepted = acceptedObjects(repo, ctx);
  const graph = accepted.filter((a) => a.event === "graph-accepted").map((a) => ({ subject: a.subject, authors: a.authors, links: a.links ?? 0, day: a.day }));
  const out = graphPoints(graph, pp);
  for (const a of accepted) {
    const kind = DELIVERABLE_KIND[a.event];
    if (!kind) continue;
    if (kind === "vectors" || kind === "adapter") {
      // REQ-904: these are "fixed per task at lease time". A lease on a `by-outcome` task fixed nothing, and the
      // policy names no amount for that case, so nothing is posted until the owner decides one (issue #584).
      const locked = facts.pointsLocked?.(a.subject);
      if (typeof locked !== "number") continue;
      out.push(...deliverablePoints({ kind, subject: a.subject, authors: a.authors, points_locked: locked }, pp));
    } else out.push(...deliverablePoints({ kind, subject: a.subject, authors: a.authors }, pp));
  }
  const perReview = pp.review_matched_object ?? 0;
  if (perReview > 0) {
    for (const m of matchedObjectReviews(repo, ctx)) {
      out.push({ person: m.reviewer, centipoints: perReview, event: OBJECT_REVIEW_MATCHED_EVENT, subject: m.subject, policy_version: pp.version, note: m.review });
    }
  }
  return out;
}

/** Answer points: 2 pts (4 for badge holders), capped at 4 pts/person/UTC day (§9.2). */
export function answerPoints(answerer: number, badge: boolean, subject: string, day: string, pp: PointsPolicy, history: PointsHistory = {}): LedgerDraft[] {
  const already = history.answerPointsToday?.(answerer, day) ?? 0;
  const pay = Math.max(0, Math.min(badge ? pp.answer_accepted_badge : pp.answer_accepted, pp.answer_daily_cap - already));
  return pay > 0 ? [{ person: answerer, centipoints: pay, event: "answer-accepted", subject, policy_version: pp.version }] : [];
}

/** All finding ledger drafts for a set of outcomes, sharing one pair-cap counter (REQ-909). */
export function pointsForOutcomes(
  bundles: FindingBundle[],
  outcomes: FindingOutcome[],
  pp: PointsPolicy,
  opts: Omit<FindingPointsOptions, "canonicalReceivedAt">,
): LedgerDraft[] {
  const byId = new Map(bundles.map((b) => [b.finding.data.id, b]));
  const paid = new Map<string, number>();
  const out: LedgerDraft[] = [];
  for (const o of outcomes) {
    const b = byId.get(o.id);
    if (!b) continue;
    const canon = o.duplicate_of ? byId.get(o.duplicate_of)?.finding.data.created : undefined;
    out.push(...findingPoints(b, o, pp, { ...opts, canonicalReceivedAt: canon }, paid));
  }
  return out;
}

/**
 * Bring a posted ledger in line with a recomputed one without editing history (REQ-312, REQ-903, REQ-5104):
 * for each (person, event, subject) whose posted sum differs, append a `reversal` of the posted sum and,
 * when the new amount is non-zero, a fresh entry.
 */
export function reconcileLedger(posted: LedgerDraft[], desired: LedgerDraft[], policyVersion: string): LedgerDraft[] {
  const key = (e: LedgerDraft) => `${e.person}|${e.event}|${e.subject}`;
  const sum = (list: LedgerDraft[]) => {
    const m = new Map<string, { e: LedgerDraft; cp: number }>();
    for (const e of list) {
      if (e.event === "reversal") continue;
      const k = key(e);
      m.set(k, { e, cp: (m.get(k)?.cp ?? 0) + e.centipoints });
    }
    return m;
  };
  // Reversals in the posted ledger carry the reversed event in `note` as "reversal-of:<event>".
  const p = sum(posted);
  for (const e of posted) {
    if (e.event !== "reversal" || !e.note?.startsWith("reversal-of:")) continue;
    const k = `${e.person}|${e.note.slice("reversal-of:".length)}|${e.subject}`;
    const cur = p.get(k);
    if (cur) cur.cp += e.centipoints;
  }
  const d = sum(desired);
  const out: LedgerDraft[] = [];
  for (const k of [...new Set([...p.keys(), ...d.keys()])].sort()) {
    const have = p.get(k)?.cp ?? 0;
    const want = d.get(k);
    if (have === (want?.cp ?? 0)) continue;
    const base = (want ?? p.get(k))?.e;
    if (!base) continue;
    if (have !== 0) out.push({ person: base.person, centipoints: -have, event: "reversal", subject: base.subject, policy_version: policyVersion, note: `reversal-of:${base.event}` });
    if (want && want.cp !== 0) out.push({ ...want.e, centipoints: want.cp, policy_version: policyVersion });
  }
  return out;
}
