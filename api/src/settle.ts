// Ledger settlement (01 §9, REQ-901–903, REQ-908, REQ-1108, REQ-5104). After each import of `main` and each
// designation change, recompute the points that the published rules assign (checker `deriveFinding` +
// `pointsForOutcomes` for decided findings; `objectPoints` for accepted graph nodes, deliverables and matched object
// reviews, issue #584)
// and append the difference to the ledger: new entries for new outcomes, reversal entries when an outcome changed.
// Entries are never edited or deleted. Runs inside the API so the ledger stays the single source of credit.
// The first run after a release that widens the rules is the backfill: everything already accepted on `main` is
// "new" to the ledger and is posted once, with daily caps applied on each record's own acceptance day.
import {
  FOLLOW_UP_SUBJECT_PREFIX, OBJECT_POINT_EVENTS, deriveFinding, objectPoints, pointsForOutcomes, reconcileLedger, splitHalfEven,
  type FindingBundle, type FindingOutcome, type LedgerDraft, type PointsPolicy, type RepoContent,
} from "@shrincs/checker";
import type { Ctx } from "./context.ts";
import { all, get } from "./db.ts";
import { postLedger } from "./ops.ts";
import { deriveCtx } from "./tasks.ts";

interface LedgerRow {
  seq: number;
  person: number;
  centipoints: number;
  event: string;
  subject: string;
  policy_version: string;
  reverses: number | null;
}

/** Ledger rows in the shape `reconcileLedger` expects (reversals carry `reversal-of:<event>`). */
function postedDrafts(rows: LedgerRow[]): LedgerDraft[] {
  const bySeq = new Map(rows.map((r) => [r.seq, r]));
  return rows.map((r) => {
    const d: LedgerDraft = { person: r.person, centipoints: r.centipoints, event: r.event, subject: r.subject, policy_version: r.policy_version };
    if (r.event === "reversal") {
      const of = r.reverses !== null ? bySeq.get(r.reverses)?.event : undefined;
      d.note = `reversal-of:${of ?? "unknown"}`;
    }
    return d;
  });
}

const OBJECT_EVENTS = new Set(OBJECT_POINT_EVENTS);

/**
 * Entries this settlement owns: everything on a finding, and the graph, deliverable and matched-object-review
 * events of `objectPoints` (a reversal belongs to the event it reverses). Other events (answers, questions, leads)
 * are left alone.
 */
function isSettled(d: LedgerDraft): boolean {
  if (d.subject.startsWith("FND-")) return true;
  const event = d.event === "reversal" ? (d.note?.startsWith("reversal-of:") ? d.note.slice("reversal-of:".length) : "") : d.event;
  return OBJECT_EVENTS.has(event);
}

/** Centipoints fixed at lease time (REQ-904) for the lease that reserved a deliverable's ID; null when none. */
function pointsLocked(ctx: Ctx): (subject: string) => number | null {
  return (subject) => get<{ points_locked: number | null }>(ctx.db, "SELECT l.points_locked FROM lease_ids i JOIN leases l ON l.id = i.lease WHERE i.id = ?", subject)?.points_locked ?? null;
}

/**
 * When each object's current unbroken run of accepting designations began, from the audit log (which a rebuild
 * replays, so the answer survives one). A graph-curation edit makes the automatic reviewer designate the node
 * again; without this the node's acceptance, and with it its place under the daily cap, would move to the day of
 * the edit. A clear, or a designation that does not accept (needs-info, invalid, advisory), ends the run.
 */
export function acceptedSince(ctx: Ctx): Map<string, string> {
  const rows = all<{ object: string; op: string; at: string; data: string | null }>(ctx.db,
    "SELECT object, op, at, data FROM audit WHERE op IN ('auto-review.designate', 'auto-review.prover-verified', 'auto-review.clear') ORDER BY seq");
  const cur = new Map<string, { valid: boolean; advisory: boolean; since?: string }>();
  for (const r of rows) {
    if (r.op === "auto-review.clear") {
      cur.delete(r.object);
      continue;
    }
    const d = (r.data ? JSON.parse(r.data) : {}) as Record<string, unknown>;
    const at = typeof d.at === "string" ? d.at : r.at;
    const prev = cur.get(r.object);
    const next = r.op === "auto-review.designate" ? { valid: d.verdict === "valid", advisory: d.proof_related === true } : { valid: prev?.valid === true, advisory: false };
    cur.set(r.object, { ...next, ...(next.valid && !next.advisory ? { since: prev?.since ?? at } : {}) });
  }
  return new Map([...cur.entries()].filter((e): e is [string, { valid: boolean; advisory: boolean; since: string }] => e[1].since !== undefined).map(([k, v]) => [k, v.since]));
}

/** Everything the published rules assign right now, for the given repo content. Pure read: posts nothing. */
export function desiredLedger(ctx: Ctx, repo: RepoContent): LedgerDraft[] {
  const base = deriveCtx(ctx);
  const since = acceptedSince(ctx);
  const dctx: typeof base = {
    ...base,
    designation: (id) => {
      const d = base.designation?.(id);
      const s = since.get(id);
      return d && s ? { ...d, accepted_since: s } : d;
    },
  };
  const outcomes = repo.findings.map((b) => deriveFinding(b, dctx));
  const pp = ctx.policy.points as unknown as PointsPolicy;
  return [
    ...pointsForOutcomes(repo.findings, outcomes, pp, { ctx: dctx }),
    ...followUpCredit(ctx, repo.findings, outcomes, pp),
    ...objectPoints(repo, dctx, pp, { pointsLocked: pointsLocked(ctx) }),
  ].filter(isSettled);
}

/** Latest not-yet-reversed row for the reversed (person, event, subject). */
function reversalTarget(rows: LedgerRow[], d: LedgerDraft): number | null {
  const event = d.note?.startsWith("reversal-of:") ? d.note.slice("reversal-of:".length) : undefined;
  const reversed = new Set(rows.map((r) => r.reverses).filter((x): x is number => x !== null));
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]!;
    if (r.person === d.person && r.subject === d.subject && r.event === event && !reversed.has(r.seq)) return r.seq;
  }
  return null;
}

export function settleLedger(ctx: Ctx, repo: RepoContent, requestId: string): number {
  const pp = ctx.policy.points as unknown as PointsPolicy;
  const desired = desiredLedger(ctx, repo);
  const rows = all<LedgerRow>(ctx.db, "SELECT seq, person, centipoints, event, subject, policy_version, reverses FROM ledger ORDER BY seq");
  const posted = postedDrafts(rows).filter(isSettled);
  const delta = reconcileLedger(posted, desired, pp.version);
  for (const d of delta) {
    // A reversal must point at the row it reverses, so the next settlement counts it (and never reverses twice).
    const reverses = d.event === "reversal" ? reversalTarget(rows, d) : null;
    postLedger(ctx, { person: d.person, centipoints: d.centipoints, event: d.event, subject: d.subject }, "system:settle", requestId, reverses);
  }
  return delta.length;
}

/**
 * ADR 0033: when a finding written under a follow-up's auto task (synthetic lead-research, subject `LEAD-auto-…`) is
 * accepted, the asker(s) who are not among its authors share `follow_up_credit`. Event `follow-up-credit` is not an
 * accepted output for tiers. Reconciled like any finding entry, so a later reversal of the outcome reverses it too.
 */
export function followUpCredit(ctx: Ctx, bundles: FindingBundle[], outcomes: FindingOutcome[], pp: PointsPolicy): LedgerDraft[] {
  const credit = pp.follow_up_credit ?? 0;
  if (credit <= 0) return [];
  const byId = new Map(bundles.map((b) => [b.finding.data.id, b]));
  const out: LedgerDraft[] = [];
  for (const o of outcomes) {
    if (o.state !== "accepted") continue;
    const f = byId.get(o.id)?.finding.data;
    if (!f || typeof f.task !== "string") continue;
    const t = get<{ subject: string | null; subject_authors: string }>(ctx.db, "SELECT subject, subject_authors FROM tasks WHERE id = ? AND synthetic = 1 AND kind = 'lead-research'", f.task);
    if (!t?.subject?.startsWith(FOLLOW_UP_SUBJECT_PREFIX)) continue;
    const authors = new Set(f.authors ?? []);
    const askers = (JSON.parse(t.subject_authors || "[]") as number[]).filter((a) => !authors.has(a));
    if (askers.length === 0) continue;
    const parts = splitHalfEven(credit, askers.map(() => 1));
    askers.forEach((a, i) => {
      if ((parts[i] ?? 0) > 0) out.push({ person: a, centipoints: parts[i] ?? 0, event: "follow-up-credit", subject: f.id, policy_version: pp.version, note: String(t.subject) });
    });
  }
  return out;
}
