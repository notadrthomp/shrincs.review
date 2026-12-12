// People, tiers (01 §2.3, policy/tiers.yaml), probation, limits, conflicts and badges.
import { activeException, activeImplementers, type SnapshotThroughput, type Tier, type TierException } from "@shrincs/checker";
import { appendAudit } from "./audit.ts";
import type { Ctx } from "./context.ts";
import { all, get, run, tx } from "./db.ts";
import type { Viewer } from "./github.ts";
import { ApiError, DAY, TIER_RANK, iso, parseJson, utcDay } from "./util.ts";
import { getControl } from "./controls.ts";
import { throughputOf, type PersonThroughput } from "./throughput.ts";

export type TierSource = "computed" | "exception" | "maintainer";

export interface PersonRow {
  id: number;
  login: string;
  created_at: string;
  tier: string;
  tier_inputs: string;
  tier_checked_at: string | null;
  capability: string;
  cooldown_until: string | null;
  probation_started: string | null;
  suspended_reason: string | null;
  updated_at: string;
}

export interface Capability {
  tracks: string[];
  tools: string[];
  time_budget_minutes?: number;
  languages?: string[];
}

export const ACCEPTED_EVENTS = new Set([
  "finding-accepted", "review-matched", "refutation-correct", "failed-refutation-accepted", "null-result-accepted",
  "proof-accepted", "proof-recheck-accepted", "vectors-accepted", "adapter-accepted", "model-accepted",
  "explainer-approved", "graph-accepted", "answer-accepted",
]);

export function personRow(ctx: Ctx, id: number): PersonRow | undefined {
  return get<PersonRow>(ctx.db, "SELECT * FROM people WHERE id = ?", id);
}

export function requirePerson(ctx: Ctx, id: number): PersonRow {
  const p = personRow(ctx, id);
  if (!p) throw new ApiError("unauthenticated", "unknown-person");
  return p;
}

export function isMaintainer(ctx: Ctx, id: number): boolean {
  return ctx.governance.maintainers.some((m) => m.id === id);
}

export function isBadge(ctx: Ctx, id: number): boolean {
  return ctx.governance.badges.some((b) => b.id === id && !b.revoked);
}

/** Listed in the maintainer-curated conflicts register (governance/conflicts.yaml, REQ-204). No self-declarations (ADR 0019). */
export function isConflicted(ctx: Ctx, p: PersonRow): boolean {
  return ctx.governance.conflicts.some((c) => c.id === p.id || (c.login && c.login.toLowerCase() === p.login.toLowerCase()))
    || isImplementerId(ctx, p.id);
}

/** Implementers (roster or accepted reservation) are conflicted on every SHRINCS finding (ADR 0025). */
export function isImplementerId(ctx: Ctx, id: number): boolean {
  if (activeImplementers(ctx.governance, ctx.now()).some((e) => e.id === id)) return true;
  return !!get<{ person: number }>(ctx.db, "SELECT person FROM implementer_accepted WHERE person = ?", id);
}

/** The tier input each entry-bar requirement is measured by. */
const ENTRY_REQUIREMENTS = [
  ["account_age_days", "account_age_days"],
  ["min_contributions", "contributions"],
  ["min_distinct_months", "distinct_months"],
] as const;

type EntryRequirement = (typeof ENTRY_REQUIREMENTS)[number][0];

/**
 * The entry-bar requirements in force, from policy/tiers.yaml `entry_bar`. A requirement that is absent, 0 or not a
 * positive number is not in force: it neither gates entry nor is reported as missing. Since tiers-3 (owner decision
 * 2026-12-12) only `account_age_days` is in force.
 */
export function entryRequirements(ctx: Ctx): { requirement: EntryRequirement; input: string; required: number }[] {
  const bar = (ctx.policy.tiers.entry_bar ?? {}) as Record<string, unknown>;
  return ENTRY_REQUIREMENTS
    .map(([requirement, input]) => ({ requirement, input, required: Number(bar[requirement]) }))
    .filter((r) => Number.isFinite(r.required) && r.required > 0);
}

/** True when the given tier inputs meet every entry-bar requirement in force. */
function meetsEntryBar(ctx: Ctx, inputs: Record<string, unknown>): boolean {
  return entryRequirements(ctx).every((r) => Number(inputs[r.input] ?? 0) >= r.required);
}

/** Days of public contributions collected for the tier inputs (shown, not gating). */
function contributionWindowDays(ctx: Ctx): number {
  const w = (ctx.policy.tiers.entry_bar as { window_days?: [number, number] } | undefined)?.window_days;
  return Array.isArray(w) && Number(w[1]) > 0 ? Number(w[1]) : 365;
}

/**
 * Entry bar (C28) from public GitHub data only. The contribution counts are always collected and stored as tier
 * inputs; whether they gate entry depends on the requirements in force (entryRequirements).
 */
export function entryBar(ctx: Ctx, viewer: Viewer, now: Date): { meets: boolean; inputs: Record<string, number | string | boolean> } {
  const windowDays = contributionWindowDays(ctx);
  const ageDays = Math.floor((now.getTime() - new Date(viewer.createdAt).getTime()) / DAY);
  const windowStart = new Date(now.getTime() - windowDays * DAY).toISOString().slice(0, 7);
  let total = 0;
  let months = 0;
  for (const [month, n] of Object.entries(viewer.contributionsByMonth)) {
    if (month < windowStart || n <= 0) continue;
    total += n;
    months++;
  }
  const measured = { account_age_days: ageDays, contributions: total, distinct_months: months };
  const meets = meetsEntryBar(ctx, measured);
  return { meets, inputs: { ...measured, window_days: windowDays, entry_bar_met: meets } };
}

/**
 * Stored entry-bar inputs, checked again against the policy in force (no GitHub call). Used when the tier is
 * recomputed without fresh GitHub data (import, outcome, exception sync), so that a change of `entry_bar` reaches
 * people who are already signed in. The account age moves forward from the stored GitHub creation date; the
 * contribution counts stay as last collected. Rows without stored inputs (never checked against GitHub) are left
 * as they are, and the stored inputs are only rewritten when the result changes.
 */
function reevaluateEntry(ctx: Ctx, p: PersonRow, entry: Record<string, unknown>, now: Date): Record<string, unknown> {
  if (typeof entry.account_age_days !== "number") return entry;
  const created = new Date(p.created_at).getTime();
  const age = Number.isFinite(created) ? Math.max(entry.account_age_days, Math.floor((now.getTime() - created) / DAY)) : entry.account_age_days;
  const meets = meetsEntryBar(ctx, { ...entry, account_age_days: age });
  return meets === (entry.entry_bar_met === true) ? entry : { ...entry, account_age_days: age, entry_bar_met: meets };
}

/** Project-record inputs for T2/T3 (01 §2.3). */
export function projectInputs(ctx: Ctx, id: number, now: Date): Record<string, number | boolean> {
  const since30 = iso(new Date(now.getTime() - 30 * DAY));
  const entries = all<{ seq: number; event: string; centipoints: number; at: string; reverses: number | null }>(
    ctx.db, "SELECT seq, event, centipoints, at, reverses FROM ledger WHERE person = ?", id,
  );
  const reversed = new Set(entries.filter((e) => e.reverses !== null).map((e) => e.reverses));
  const accepted = entries.filter((e) => ACCEPTED_EVENTS.has(e.event) && e.centipoints > 0 && !reversed.has(e.seq));
  const acceptedDays = new Set(accepted.map((e) => utcDay(e.at))).size;
  const recentReversal = entries.some((e) => e.event === "reversal" && e.at >= since30);
  const reviews = all<{ matched: number | null; at: string; violation: number }>(ctx.db, "SELECT matched, at, violation FROM review_history WHERE reviewer = ?", id);
  const decided = reviews.filter((r) => r.matched !== null);
  const matched = decided.filter((r) => r.matched === 1);
  const points = entries.reduce((s, e) => s + e.centipoints, 0);
  const refuted = entries.filter((e) => e.event === "finding-refuted").length;
  const findingsAccepted = entries.filter((e) => e.event === "finding-accepted" && !reversed.has(e.seq)).length;
  return {
    accepted_outputs: accepted.length,
    accepted_distinct_days: acceptedDays,
    reversal_last_30d: recentReversal,
    matched_reviews: matched.length,
    matched_distinct_days: new Set(matched.map((r) => utcDay(r.at))).size,
    match_rate: decided.length ? Math.round((matched.length / decided.length) * 1000) / 1000 : 0,
    independence_violations: reviews.filter((r) => r.violation === 1).length,
    centipoints: points,
    findings_refuted: refuted,
    findings_accepted: findingsAccepted,
  };
}

interface TierSpec { accepted_outputs?: number; distinct_days?: number; matched_reviews?: number; match_rate?: number }

export function computeTier(ctx: Ctx, entryMet: boolean, inputs: Record<string, number | boolean>): Tier {
  if (!entryMet) return "T0";
  const t2 = ctx.policy.tiers.tiers.T2 as unknown as TierSpec;
  const t3 = ctx.policy.tiers.tiers.T3 as unknown as TierSpec;
  const isT2 = Number(inputs.accepted_outputs) >= (t2.accepted_outputs ?? 10) && Number(inputs.accepted_distinct_days) >= (t2.distinct_days ?? 3) && !inputs.reversal_last_30d;
  // Owner decision 2026-12-12 (ADR 0032 amendment): T3 rests on the review record alone. It no longer needs T2,
  // which a person who only reviews can never reach (reviews of objects are not accepted outputs).
  const isT3 = Number(inputs.matched_reviews) >= (t3.matched_reviews ?? 30) && Number(inputs.matched_distinct_days) >= (t3.distinct_days ?? 7)
    && Number(inputs.match_rate) >= (t3.match_rate ?? 0.8) && Number(inputs.independence_violations) === 0;
  return isT3 ? "T3" : isT2 ? "T2" : "T1";
}

/**
 * The eligibility exception in force (governance/exceptions.yaml, ADR 0019). It is the ONE source of a tier granted
 * outside the computed rule: the old governance/tier-overrides.yaml and the admin `tier-override` control are gone.
 */
export function tierException(ctx: Ctx, id: number): TierException | undefined {
  return activeException(ctx.governance, id, ctx.now());
}

/** Entry-bar keys stored in tier_inputs by entryBar(), as written there. */
const ENTRY_KEYS = new Set(["account_age_days", "contributions", "distinct_months", "window_days", "entry_bar_met"]);

/**
 * Recompute and store the tier; returns [old, new]. The caller writes the person.tier audit entry; this function
 * writes the person.tier-exception entries (applied / expired / changed) itself, inside the caller's transaction.
 */
export function refreshTier(ctx: Ctx, id: number, entryInputs?: Record<string, number | string | boolean>, requestId = "system"): { prior: string; tier: Tier; inputs: Record<string, unknown> } {
  const p = requirePerson(ctx, id);
  const now = ctx.now();
  const stored = parseJson<Record<string, unknown>>(p.tier_inputs, {});
  const entry = entryInputs ?? reevaluateEntry(ctx, p, Object.fromEntries(Object.entries(stored).filter(([k]) => ENTRY_KEYS.has(k))), now);
  const proj = projectInputs(ctx, id, now);
  const computed = computeTier(ctx, entry.entry_bar_met === true, proj);
  const ex = tierException(ctx, id);
  const tier = ex ? ex.tier : computed;
  const exception = ex ? { tier: ex.tier, issue: ex.issue, expires: ex.expires, granted_by: ex.granted_by } : false;
  const inputs = { ...entry, ...proj, computed_tier: computed, exception };
  run(ctx.db, "UPDATE people SET tier = ?, tier_inputs = ?, tier_checked_at = ?, updated_at = ? WHERE id = ?", tier, JSON.stringify(inputs), iso(now), iso(now), id);
  const before = stored.exception && typeof stored.exception === "object" ? (stored.exception as { tier: string; issue: number; expires: string }) : null;
  const key = (e: { tier: string; issue: number; expires: string } | null) => (e ? `${e.tier}|${e.issue}|${e.expires}` : "");
  if (key(before) !== key(ex ?? null)) {
    const op = !before ? "applied" : !ex ? "expired" : "changed";
    appendAudit(ctx.db, {
      at: iso(now), actor: "system:tiers", op: `person.tier-exception.${op}`, object: `u${id}`,
      prior_state: before ? before.tier : null, new_state: ex ? ex.tier : computed,
      reason: ex ? `exception issue #${ex.issue}, expires ${ex.expires}` : `exception issue #${before?.issue} expired ${before?.expires}; computed tier applies`,
      request_id: requestId, data: { exception: ex ?? null, prior_exception: before, computed_tier: computed },
    });
  }
  return { prior: p.tier, tier, inputs };
}

/**
 * Apply or expire an exception without waiting for the next sign-in, when the stored state disagrees with
 * governance/exceptions.yaml today. Cheap when nothing changed (one JSON parse). Returns the fresh row.
 */
export function syncException(ctx: Ctx, p: PersonRow, requestId: string): PersonRow {
  const stored = parseJson<Record<string, unknown>>(p.tier_inputs, {});
  const had = stored.exception && typeof stored.exception === "object" ? (stored.exception as { tier: string; issue: number; expires: string }) : null;
  const ex = tierException(ctx, p.id);
  const same = (had ? `${had.tier}|${had.issue}|${had.expires}` : "") === (ex ? `${ex.tier}|${ex.issue}|${ex.expires}` : "");
  if (same) return p;
  return tx(ctx.db, () => {
    const t = refreshTier(ctx, p.id, undefined, requestId);
    if (t.prior !== t.tier) {
      appendAudit(ctx.db, { at: iso(ctx.now()), actor: "system:tiers", op: "person.tier", object: `u${p.id}`, prior_state: t.prior, new_state: t.tier, reason: "exception-sync", request_id: requestId, data: { inputs: t.inputs } });
    }
    return requirePerson(ctx, p.id);
  });
}

/** Where the effective tier comes from (ADR 0019). */
export function tierSource(ctx: Ctx, p: PersonRow): TierSource {
  if (isMaintainer(ctx, p.id) || (isBadge(ctx, p.id) && effectiveTier(ctx, p) !== p.tier)) return "maintainer";
  if (tierException(ctx, p.id)) return "exception";
  return "computed";
}

export interface MissingRequirement {
  requirement: EntryRequirement;
  current: number;
  required: number;
}

/** Entry-bar requirements in force and not met, from the stored tier inputs (empty when eligible). */
export function missingRequirements(ctx: Ctx, p: PersonRow): MissingRequirement[] {
  if ((TIER_RANK[effectiveTier(ctx, p)] ?? 0) >= 1) return [];
  const inp = parseJson<Record<string, unknown>>(p.tier_inputs, {});
  return entryRequirements(ctx)
    .map((r) => ({ requirement: r.requirement, current: Number(inp[r.input] ?? 0), required: r.required }))
    .filter((r) => r.current < r.required);
}

/** Tier used for eligibility: badge holders and maintainers rank as T3 (01 §2.3). */
export function effectiveTier(ctx: Ctx, p: PersonRow): Tier {
  if ((isBadge(ctx, p.id) || isMaintainer(ctx, p.id)) && (TIER_RANK[p.tier] ?? 0) < 3) return "T3";
  return p.tier as Tier;
}

export function limitsKey(ctx: Ctx, p: PersonRow): string {
  if (isMaintainer(ctx, p.id)) return "M";
  if (isBadge(ctx, p.id)) return "E";
  return effectiveTier(ctx, p);
}

/** Probation guard (01 §2.3): finding-producing leases pause for 7 days or until 4 matched reviews. */
export function probation(ctx: Ctx, p: PersonRow): { on: boolean; until: string | null } {
  const pol = ctx.policy.tiers.probation as { points_below: number; refuted_findings_min: number; acceptance_rate_below: number; pause_days: number; or_matched_reviews: number };
  if (p.tier !== "T1") return { on: false, until: null };
  const now = ctx.now();
  const inp = projectInputs(ctx, p.id, now);
  const refuted = Number(inp.findings_refuted);
  const accepted = Number(inp.findings_accepted);
  const rate = refuted + accepted > 0 ? accepted / (refuted + accepted) : 1;
  const condition = Number(inp.centipoints) < pol.points_below || (refuted >= pol.refuted_findings_min && rate < pol.acceptance_rate_below);
  let started = p.probation_started;
  if (started) {
    const until = new Date(new Date(started).getTime() + pol.pause_days * DAY);
    const matchedSince = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM review_history WHERE reviewer = ? AND matched = 1 AND at >= ?", p.id, started)?.n ?? 0;
    if (now < until && matchedSince < pol.or_matched_reviews) return { on: true, until: iso(until) };
    // Period over: a new trigger needs a new refutation after the period ended.
    const newer = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM ledger WHERE person = ? AND event = 'finding-refuted' AND at > ?", p.id, iso(until))?.n ?? 0;
    if (!(condition && newer > 0)) return { on: false, until: null };
    started = null;
  }
  if (condition && !started) {
    run(ctx.db, "UPDATE people SET probation_started = ? WHERE id = ?", iso(now), p.id);
    return { on: true, until: iso(new Date(now.getTime() + pol.pause_days * DAY)) };
  }
  return { on: false, until: null };
}

export interface Limits {
  leases: number;
  open_prs: number;
  submissions_per_day: number | null;
  lease_penalty: boolean;
  /** Throughput profile in force and the resolved per-person limits (ADR 0020). */
  throughput: PersonThroughput;
}

/** Throughput profile and limits (ADR 0020). Capacity only: never read by eligibility, review or points code. */
export function throughput(ctx: Ctx, p: PersonRow): PersonThroughput {
  return throughputOf(ctx, p.id, limitsKey(ctx, p));
}

/** Per-tier limits, admin caps and REQ-216 hoarding penalty. */
export function limits(ctx: Ctx, p: PersonRow): Limits {
  const key = limitsKey(ctx, p);
  const base = ctx.policy.tiers.tiers[key] ?? { leases: 0, open_prs: 0, submissions_per_day: 0 };
  let leases = base.leases;
  const tierCap = getControl<{ leases?: number }>(ctx, `cap:tier:${key}`);
  if (tierCap?.value.leases !== undefined) leases = Math.min(leases, tierCap.value.leases);
  const personCap = getControl<{ leases?: number }>(ctx, `cap:person:${p.id}`);
  if (personCap?.value.leases !== undefined) leases = personCap.value.leases;
  const h = ctx.policy.leases.hoarding;
  const since = iso(new Date(ctx.now().getTime() - h.slot_penalty_days * DAY));
  const expiries = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM leases WHERE holder = ? AND state = 'expired' AND ended_at >= ?", p.id, since)?.n ?? 0;
  const releases = get<{ n: number }>(ctx.db, "SELECT COUNT(*) AS n FROM leases WHERE holder = ? AND state = 'released' AND release_reason != 'submitted' AND ended_at >= ?", p.id, since)?.n ?? 0;
  const penalty = expiries > h.expiries_per_7d || releases > h.non_submitted_releases_per_7d;
  if (penalty && leases > 0) leases = Math.max(h.min_slots, leases - 1);
  const th = throughput(ctx, p);
  return { leases, open_prs: th.limits.open_prs ?? base.open_prs, submissions_per_day: th.limits.submissions_per_day, lease_penalty: penalty, throughput: th };
}

export function upsertFromViewer(ctx: Ctx, v: Viewer): { person: PersonRow; created: boolean } {
  const now = iso(ctx.now());
  const existing = personRow(ctx, v.databaseId);
  if (existing) {
    run(ctx.db, "UPDATE people SET login = ?, created_at = ?, updated_at = ? WHERE id = ?", v.login, v.createdAt, now, v.databaseId);
  } else {
    run(ctx.db, "INSERT INTO people (id, login, created_at, updated_at) VALUES (?, ?, ?, ?)", v.databaseId, v.login, v.createdAt, now);
  }
  return { person: requirePerson(ctx, v.databaseId), created: !existing };
}

export function publicPerson(ctx: Ctx, p: PersonRow) {
  return {
    id: p.id,
    login: p.login,
    tier: p.tier as Tier,
    tier_inputs: parseJson<Record<string, number | string | boolean>>(p.tier_inputs, {}),
    badge: isBadge(ctx, p.id),
    maintainer: isMaintainer(ctx, p.id),
    probation: p.probation_started !== null && probation(ctx, p).on,
    throughput: publicThroughput(ctx, p),
    tier_source: tierSource(ctx, p),
    exception: ((ex) => (ex ? { tier: ex.tier, issue: ex.issue, expires: ex.expires } : null))(tierException(ctx, p.id)),
    implementer: publicImplementer(ctx, p.id),
  };
}

/** The public Implementer role on a person's page (ADR 0025). Never anything about a reservation. */
export function publicImplementer(ctx: Ctx, id: number): { scope: string[]; source: "roster" | "accepted"; since: string; expires: string | null; affiliation: string | null } | null {
  const r = activeImplementers(ctx.governance, ctx.now()).find((e) => e.id === id);
  if (r) return { scope: r.scope, source: "roster", since: r.granted_at, expires: r.expires, affiliation: r.affiliation };
  const a = get<{ scope: string; at: string }>(ctx.db, "SELECT scope, at FROM implementer_accepted WHERE person = ?", id);
  return a ? { scope: parseJson<string[]>(a.scope, []), source: "accepted", since: a.at, expires: null, affiliation: null } : null;
}

/** Public view of a throughput profile (ADR 0020): name, expiry and the limits it sets; null when none is in force. */
export function publicThroughput(ctx: Ctx, p: PersonRow): SnapshotThroughput | null {
  const th = throughput(ctx, p);
  return th.profile ? { profile: th.profile.name, expires: th.profile.expires, source: th.profile.source, limits: th.limits } : null;
}
