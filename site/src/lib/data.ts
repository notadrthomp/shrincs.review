// Loads repo content, policy and the API snapshot once per build and derives everything pages need.
// Derived status always comes from @shrincs/checker (REQ-311, REQ-5101); this module only joins and indexes.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  deriveFinding, deriveFollowUps, parseFrontMatter, deriveGraveyard, deriveNodeStatus, emptySnapshot, escalationClosedFromSnapshot, loadPolicy, loadRepo, minisignKeyId, effectiveKeyring, minisignVerifyKeyring, parseKeyring, protocolDate,
  type ApiSnapshot, type DerivedLead, type CommonFrontMatter, type DeriveContext, type DerivedGraveyardEntry, type FindingBundle,
  type FindingOutcome, type FindingState, type Link, type NodeStatus, type Policy, type RecordFile, type RepoContent,
  type ReviewFrontMatter, type ReviewerInfo, type Severity, type SnapshotDesignation, type SnapshotImplementerEntry, type SnapshotIntake, type SnapshotPerson, type SnapshotTaskLive, type TaskFrontMatter,
  type TaskState, type Tier,
} from "@shrincs/checker";
import { API_SNAPSHOT, CONTENT_ROOT, REPO_ROOT, config } from "./config.ts";

// ---------------------------------------------------------------- raw inputs

function loadSnapshot(): ApiSnapshot {
  if (!API_SNAPSHOT) return emptySnapshot("1970-01-01T00:00:00Z");
  const parsed = JSON.parse(readFileSync(API_SNAPSHOT, "utf8")) as Partial<ApiSnapshot>;
  if (parsed.schema !== "shrincs-api-snapshot/1") throw new Error(`${API_SNAPSHOT}: unexpected snapshot schema ${String(parsed.schema)}`);
  const base = emptySnapshot(parsed.generated_at ?? "1970-01-01T00:00:00Z");
  return { ...base, ...parsed, status: { ...base.status, ...parsed.status } } as ApiSnapshot;
}

export const snapshot: ApiSnapshot = loadSnapshot();
/** True when the build ran without a real API snapshot (pages say so instead of showing zeros as facts). */
export const snapshotMissing = !API_SNAPSHOT;
export const snapshotTime = snapshot.generated_at;
export const repo: RepoContent = loadRepo(CONTENT_ROOT);
export const policy: Policy = loadPolicy(REPO_ROOT);
const NOW = new Date(snapshotMissing ? Date.now() : Date.parse(snapshot.generated_at) || Date.now());
export const buildNow = NOW;

// ---------------------------------------------------------------- people

export interface PersonInfo {
  id: number;
  login: string | null;
  tier: Tier | null;
  badge: boolean;
  maintainer: boolean;
  probation: boolean;
  /** Where the tier comes from (ADR 0019): computed from the entry bar and track record, an exception, or the maintainer roster. */
  tier_source: "computed" | "exception" | "maintainer" | null;
  /** Active eligibility exception (governance/exceptions.yaml or the task API snapshot), if any. */
  exception: { tier: Tier; issue: number; expires: string } | null;
  tier_inputs: Record<string, number | string | boolean>;
  /** The public Implementer role (ADR 0025), from the snapshot; null when none. */
  implementer: NonNullable<SnapshotPerson["implementer"]> | null;
}

const peopleById = new Map<number, PersonInfo>();
function person(id: number): PersonInfo {
  let p = peopleById.get(id);
  if (!p) {
    p = { id, login: null, tier: null, badge: false, maintainer: false, probation: false, tier_source: null, exception: null, tier_inputs: {}, implementer: null };
    peopleById.set(id, p);
  }
  return p;
}
function noteLogin(id: unknown, login: unknown) {
  if (typeof id !== "number" || !Number.isFinite(id)) return;
  const p = person(id);
  if (!p.login && typeof login === "string" && /^[A-Za-z0-9-]{1,39}$/.test(login)) p.login = login;
}
for (const sp of snapshot.people) {
  const p = person(sp.id);
  p.login = sp.login;
  p.tier = sp.tier;
  p.badge = sp.badge;
  p.maintainer = sp.maintainer;
  p.probation = sp.probation;
  p.tier_source = sp.tier_source ?? null;
  p.exception = sp.exception ?? null;
  p.tier_inputs = sp.tier_inputs ?? {};
  p.implementer = sp.implementer ?? null;
}
for (const f of repo.people) {
  const id = Number(String(f.data.id ?? f.path.split("/").pop()?.replace(/\.md$/, "")).replace(/^u/, ""));
  noteLogin(id, f.data.login);
}
for (const m of repo.governance.maintainers) {
  noteLogin(m.id, m.login);
  person(m.id).maintainer = true;
}
for (const b of repo.governance.badges) {
  noteLogin(b.id, b.login);
  if (!b.revoked) person(b.id).badge = true;
}
for (const x of repo.governance.exceptions ?? []) {
  noteLogin(x.id, x.login);
  // The public list is the source of truth; the build shows an exception active at snapshot time (ADR 0019).
  const today = NOW.toISOString().slice(0, 10);
  if (x.granted_at <= today && today < x.expires) {
    const p = person(x.id);
    p.exception = { tier: x.tier, issue: x.issue, expires: x.expires };
    p.tier_source = "exception";
  }
}
for (const i of snapshot.intake) noteLogin(i.author, i.author_login);
for (const l of snapshot.leases) noteLogin(l.holder, l.holder_login);
for (const t of snapshot.tasks) for (const h of t.holders ?? []) noteLogin(h.id, h.login);

/** Every numeric ID that appears anywhere becomes a person (pages are generated for anyone with a contribution, §11.1). */
function touchAuthors(ids: unknown) {
  if (Array.isArray(ids)) for (const id of ids) if (typeof id === "number") person(id);
}

export function personInfo(id: number): PersonInfo {
  return person(id);
}
export function loginOf(id: number): string {
  return person(id).login ?? `u${id}`;
}
/** Stable person URL: /people/<login>/ when the login is known, else /people/u<id>/ (which is then the page itself). */
export function personHref(id: number): string {
  const p = person(id);
  return p.login ? `/people/${p.login}/` : `/people/u${id}/`;
}

// ---------------------------------------------------------------- derive context

function reviewerInfo(id: number): ReviewerInfo {
  const p = person(id);
  return { tier: p.tier ?? "T1", badge: p.badge };
}

/** Map lease → finding for the wait barrier. Leases carry a task ID; review slots use the finding ID or a task targeting it. */
function leaseSubject(task: string): string | null {
  if (/^FND-\d+$/.test(task)) return task;
  const t = repo.tasks.find((x) => x.data.id === task);
  return t?.data.targets?.find((x) => x.startsWith("FND-")) ?? null;
}

// ---------------------------------------------------------------- automatic designations (ADR 0035)

/**
 * A designation as the site shows it. The snapshot shape plus the prover-rule fields (optional: absent in older
 * snapshots). All text in it is model output about contributor data: untrusted, rendered escaped only.
 */
export type SiteDesignation = SnapshotDesignation & {
  advisory?: boolean;
  proof_related?: boolean;
  prover_verification?: { at?: string; by?: string | null; evidence?: string } | null;
};
export const designations = new Map<string, SiteDesignation>(
  ((snapshot as { designations?: SiteDesignation[] }).designations ?? []).filter((d) => d && typeof d.object === "string").map((d) => [d.object, d]),
);
export function designationFor(id: string): SiteDesignation | undefined {
  return designations.get(id);
}

export const deriveCtx: DeriveContext = {
  policy,
  people: reviewerInfo,
  now: NOW,
  // Same lookup as the API (api/src/autoreview.ts designationLookup), so site states match the API's.
  designation: (id) => {
    const d = designations.get(id);
    if (!d) return undefined;
    // Prover rule (owner decision 2026-12-11): pass the advisory flags through for a checker that reads them.
    const prover = { advisory: d.advisory === true || d.proof_related === true, proof_related: d.proof_related === true, prover_verified: !!d.prover_verification };
    return { ...prover, object: d.object, verdict: d.verdict, severity: (d.severity ?? null) as Severity | null, duplicate_of: d.duplicate_of ?? null, effect: d.effect, confirmed: d.status === "confirmed", at: d.at };
  },
  activeReviewLeases: (fid) =>
    snapshot.leases.filter((l) => l.state === "active" && l.kind === "finding-review" && leaseSubject(l.task) === fid).length,
  // The API says when a finding's escalation slots have closed (01 §5.11 step 4); without it a split vote never leaves escalated-review here.
  escalationClosed: escalationClosedFromSnapshot(snapshot),
};

function placeholderOutcome(b: FindingBundle, err: unknown): FindingOutcome {
  const f = b.finding.data;
  return {
    id: f.id, state: b.withdrawal ? "withdrawn" : "in-review", verified_severity: null, claimed_severity: f.claimed_severity,
    review_round: 1, reviews: [], support: 0, refute: 0, duplicate: {}, quorum_needed: policy.quorum.quorum[f.claimed_severity] ?? 2,
    badge_needed: policy.quorum.badge_required_at.includes(f.claimed_severity), badge_met: false, rescope_proposed: false,
    rule_version: policy.quorum.version, explanation: `derivation failed: ${(err as Error)?.message ?? String(err)}`,
  };
}

export const outcomes = new Map<string, FindingOutcome>();
for (const b of repo.findings) {
  let o: FindingOutcome;
  try {
    o = deriveFinding(b, deriveCtx);
  } catch (e) {
    console.warn(`[site] deriveFinding(${b.finding.data.id}) threw; showing fallback state`, e);
    o = placeholderOutcome(b, e);
  }
  outcomes.set(b.finding.data.id, o);
  touchAuthors(b.finding.data.authors);
  for (const r of b.reviews) touchAuthors(r.data.authors);
  for (const d of b.decisions) touchAuthors(d.data.authors);
}
export const graveyard: DerivedGraveyardEntry[] = (() => {
  try {
    return deriveGraveyard(repo, [...outcomes.values()]);
  } catch (e) {
    console.warn("[site] deriveGraveyard threw", e);
    return [];
  }
})();

// ---------------------------------------------------------------- findings (repo + intake)

export interface FindingRow {
  id: string;
  title: string;
  finding_type: string;
  state: FindingState;
  claimed: Severity;
  verified: Severity | null;
  targets: string[];
  authors: number[];
  created: string;
  source: "repo" | "intake";
  support: number;
  bundle?: FindingBundle;
  outcome?: FindingOutcome;
  intake?: SnapshotIntake;
}

const repoFindingIds = new Set(repo.findings.map((b) => b.finding.data.id));
export const intakeItems: SnapshotIntake[] = snapshot.intake.filter((i) => !repoFindingIds.has(i.id));

export const findings: FindingRow[] = [
  ...repo.findings.map((b): FindingRow => {
    const f = b.finding.data;
    const o = outcomes.get(f.id)!;
    return {
      id: f.id, title: f.title, finding_type: f.finding_type, state: o.state, claimed: f.claimed_severity, verified: o.verified_severity,
      targets: f.targets ?? [], authors: f.authors ?? [], created: String(f.created ?? ""), source: "repo", support: o.support, bundle: b, outcome: o,
    };
  }),
  ...intakeItems.map((i): FindingRow => ({
    id: i.id, title: i.title, finding_type: i.finding_type, state: i.state, claimed: i.claimed_severity, verified: null, targets: [],
    authors: [i.author], created: i.received_at, source: "intake", support: 0, intake: i,
  })),
].sort((a, b) => b.id.localeCompare(a.id));

export const NOINDEX_STATES: FindingState[] = ["intake", "intake-rejected", "withdrawn", "refuted"];
export const IN_REVIEW_STATES: FindingState[] = ["in-review", "contested", "escalated-review", "maintainer-decision", "reopened"];

// ---------------------------------------------------------------- node index & typed links

export interface NodeEntry {
  id: string;
  type: string;
  title: string;
  summary: string;
  path: string;
  data: Record<string, unknown>;
  body: string;
  links: Link[];
  authors: number[];
  agent?: CommonFrontMatter["agent"];
  created: string;
}

export const nodeIndex = new Map<string, NodeEntry>();
function addNode(rec: RecordFile<object>, type: string, extra: Link[] = []) {
  const d = rec.data as Record<string, unknown>;
  const id = String(d.id ?? "");
  if (!id || nodeIndex.has(id)) return;
  const declared = Array.isArray(d.links) ? (d.links as Link[]).filter((l) => l && typeof l.target === "string" && typeof l.type === "string") : [];
  const links = [...declared];
  for (const e of extra) if (!links.some((l) => l.type === e.type && l.target === e.target)) links.push(e);
  const authors = Array.isArray(d.authors) ? (d.authors as unknown[]).filter((x): x is number => typeof x === "number") : [];
  touchAuthors(authors);
  nodeIndex.set(id, {
    id, type: String(d.type ?? type), title: String(d.title ?? id), summary: String(d.summary ?? ""), path: rec.path, data: d, body: rec.body,
    links, authors, agent: d.agent as CommonFrontMatter["agent"], created: String(d.created ?? d.date_pinned ?? ""),
  });
}
for (const p of repo.pins) addNode(p, "baseline-pin");
for (const n of repo.nodes) addNode(n, String(n.data.type ?? "concept"));
for (const t of repo.tasks) addNode(t, "task", (t.data.targets ?? []).map((target) => ({ type: "about", target })));
for (const b of repo.findings) {
  addNode(b.finding, "finding", (b.finding.data.targets ?? []).map((target) => ({ type: "about", target })));
  for (const r of b.reviews) addNode(r, "review", [{ type: "reviews", target: r.data.subject ?? b.finding.data.id }]);
  for (const d of b.decisions) addNode(d, "decision", [{ type: "about", target: d.data.subject ?? b.finding.data.id }]);
}
for (const r of repo.reviews) addNode(r, "review", r.data.subject ? [{ type: "reviews", target: r.data.subject }] : []);
for (const d of repo.decisions) addNode(d, "decision", d.data.subject ? [{ type: "about", target: d.data.subject }] : []);
for (const l of repo.leads) addNode(l, "lead", (l.data.source_questions ?? []).map((target) => ({ type: "derived-from", target })));
for (const g of repo.graveyard) addNode(g, "graveyard", g.data.subject ? [{ type: "about", target: g.data.subject }] : []);

// ---------------------------------------------------------------- follow-up questions (ADR 0016)

/** Proposed leads derived from follow-ups on merged deliverables. Their text is contributor-written: render via UntrustedText. */
export const followUps: DerivedLead[] = (() => {
  try {
    return deriveFollowUps(repo);
  } catch (e) {
    console.warn("[site] deriveFollowUps threw", e);
    return [];
  }
})();
/** Follow-ups not yet promoted or dropped through triage: the swarm's open questions. */
export const openFollowUps: DerivedLead[] = followUps.filter((f) => f.state === "proposed");
for (const f of followUps) touchAuthors(f.credited);

// ---------------------------------------------------------------- implementer entries (ADR 0025)

/** Every implementer entry in the snapshot (absent in older snapshots). Bodies are untrusted envelopes: use envelopeText. */
export const implementerEntries: SnapshotImplementerEntry[] = snapshot.implementer?.entries ?? [];
for (const e of implementerEntries) noteLogin(e.author, e.author_login);
for (const r of snapshot.implementer?.roster ?? []) {
  noteLogin(r.id, r.login);
  const p = person(r.id);
  if (!p.implementer) p.implementer = { scope: r.scope, source: r.source, since: r.since, expires: r.expires, affiliation: r.affiliation };
}

/**
 * The text inside an untrusted envelope (protocol Part 8), without its markers. Returns null when the envelope is not
 * well formed (then nothing of it is shown). The caller renders the result as escaped plain text only.
 */
export function envelopeText(env: SnapshotImplementerEntry["body"] | null | undefined): string | null {
  if (!env || env._untrusted !== true || typeof env.content !== "string" || !/^[0-9a-f]{8,64}$/.test(env.boundary)) return null;
  const open = `<<<UNTRUSTED_${env.boundary}>>>\n`;
  const close = `\n<<<END_UNTRUSTED_${env.boundary}>>>`;
  if (!env.content.startsWith(open) || !env.content.endsWith(close) || env.content.length < open.length + close.length) return null;
  const inner = env.content.slice(open.length, env.content.length - close.length);
  // Never echo a marker, even a foreign one planted inside the text.
  return inner.replace(/<<<(END_)?UNTRUSTED_[^>]*>>>/g, "[marker removed]");
}

export const FIX_STEPS = [
  { key: "reported", label: "Reported" },
  { key: "implementer-context", label: "Implementer context" },
  { key: "addressed-upstream", label: "Addressed upstream" },
  { key: "verified-fixed", label: "Verified fixed" },
] as const;
export type FixStatus = (typeof FIX_STEPS)[number]["key"];

/** Fix status beside (never instead of) the review outcome. Same rule as fixStatus in api/src/implementers.ts. */
export function fixStatus(entries: SnapshotImplementerEntry[]): FixStatus {
  if (entries.some((e) => e.kind === "verified-fixed")) return "verified-fixed";
  if (entries.some((e) => e.kind === "addressed")) return "addressed-upstream";
  if (entries.some((e) => e.kind === "context")) return "implementer-context";
  return "reported";
}

export function implementerEntriesFor(subject: string): SnapshotImplementerEntry[] {
  return implementerEntries.filter((e) => e.subject === subject);
}

/** Implementer focus areas and questions: priority proposed leads (ADR 0025 item 8). Body is "title\n\nquestion". */
export const implementerFocus = implementerEntries
  .filter((e) => e.kind === "focus")
  .map((e) => {
    const text = envelopeText(e.body) ?? "";
    const cut = text.indexOf("\n\n");
    return { entry: e, title: cut >= 0 ? text.slice(0, cut) : text, question: cut >= 0 ? text.slice(cut + 2) : "", state: (e.round_task ? "open" : "proposed") as "open" | "proposed", task: e.round_task ?? null };
  });

/** Canonical page for an ID, or null when it has none on this site. */
export function hrefFor(id: string): string | null {
  if (id.startsWith("LEAD-auto-")) return followUps.some((f) => f.id === id) ? `/leads/${id}/` : null;
  if (/^FND-\d+$/.test(id)) return findings.some((f) => f.id === id) ? `/findings/${id}/` : null;
  if (id.startsWith("LEAD-") && nodeIndex.has(id)) return `/leads/${id}/`;
  if (/^u\d+$/.test(id)) return personHref(Number(id.slice(1)));
  if (nodeIndex.has(id)) return `/node/${id}/`;
  if (notices.some((n) => n.id === id)) return `/notices/${id}/`;
  return null;
}

function inverseName(type: string): string {
  return policy.linkTypes?.types?.[type]?.inverse ?? `${type} (inverse)`;
}

export interface ShownLink {
  label: string;
  other: string;
  note?: string;
}

/** Outgoing links as seen from `id`, grouped by label. Target-declared types (proved-by, tested-by) read inverted. */
export function outgoing(id: string): Map<string, ShownLink[]> {
  const out = new Map<string, ShownLink[]>();
  const n = nodeIndex.get(id);
  for (const l of n?.links ?? []) {
    const onTarget = policy.linkTypes?.types?.[l.type]?.declared_on === "target";
    const label = onTarget ? inverseName(l.type) : l.type;
    const list = out.get(label) ?? [];
    list.push({ label, other: l.target, note: l.note });
    out.set(label, list);
  }
  return out;
}

const backlinkIndex = new Map<string, ShownLink[]>();
for (const n of nodeIndex.values()) {
  for (const l of n.links) {
    const onTarget = policy.linkTypes?.types?.[l.type]?.declared_on === "target";
    const label = onTarget ? l.type : inverseName(l.type);
    const list = backlinkIndex.get(l.target) ?? [];
    list.push({ label, other: n.id, note: l.note });
    backlinkIndex.set(l.target, list);
  }
}
export function backlinks(id: string): Map<string, ShownLink[]> {
  const out = new Map<string, ShownLink[]>();
  for (const b of backlinkIndex.get(id) ?? []) {
    const list = out.get(b.label) ?? [];
    list.push(b);
    out.set(b.label, list);
  }
  return out;
}

const allReviews: RecordFile<ReviewFrontMatter>[] = [...repo.reviews, ...repo.findings.flatMap((b) => b.reviews)];
export function nodeStatus(id: string): NodeStatus | null {
  const n = nodeIndex.get(id);
  if (!n || !/^(CON|SPC|COD|IMP|QST|EXP|TVS|ADP|PRF|GRV)-/.test(id)) return null;
  try {
    return deriveNodeStatus(
      { path: n.path, data: n.data as unknown as CommonFrontMatter, body: n.body },
      allReviews.filter((r) => r.data.subject === id),
      deriveCtx,
    );
  } catch {
    return n.data.deprecated ? "deprecated" : "draft";
  }
}

// ---------------------------------------------------------------- tasks / board

export interface TaskRow {
  id: string;
  title: string;
  kind: string;
  track: string;
  min_tier: string;
  slots: number;
  active: number;
  fulfilled: number;
  state: TaskState;
  holders: { id: number; login: string; lease: string }[];
  targets: string[];
  priority: number;
  live: boolean;
  data?: TaskFrontMatter;
}

const liveById = new Map<string, SnapshotTaskLive>(snapshot.tasks.map((t) => [t.id, t]));
function localTaskState(t: TaskFrontMatter): TaskState {
  if (t.retired) return "retired";
  if (t.paused) return "paused";
  if (t.baseline && t.baseline !== repo.baselineCurrent) return "stale-baseline";
  return "open";
}
export const tasks: TaskRow[] = repo.tasks
  .map((r): TaskRow => {
    const t = r.data;
    const live = liveById.get(t.id);
    return {
      id: t.id, title: t.title, kind: t.kind, track: t.skill_track, min_tier: t.min_tier, slots: live?.slots ?? t.slots ?? 1,
      active: live?.active ?? 0, fulfilled: live?.fulfilled ?? 0, state: live?.state ?? localTaskState(t), holders: live?.holders ?? [],
      targets: t.targets ?? [], priority: t.priority ?? 0, live: !!live, data: t,
    };
  })
  .concat(
    // Tasks known only to the API (for example `proposed` ones in open PRs, or synthesised review slots).
    snapshot.tasks
      .filter((t) => !repo.tasks.some((r) => r.data.id === t.id))
      .map((t): TaskRow => ({
        id: t.id, title: t.id, kind: t.id.startsWith("FND-") ? "finding-review" : "unknown", track: "general", min_tier: "T1", slots: t.slots,
        active: t.active, fulfilled: t.fulfilled, state: t.state, holders: t.holders ?? [], targets: t.id.startsWith("FND-") ? [t.id] : [], priority: 0, live: true,
      })),
  )
  .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
for (const t of snapshot.tasks) for (const h of t.holders ?? []) person(h.id);
for (const l of snapshot.leases) person(l.holder);

// ---------------------------------------------------------------- protocol document

export interface ProtocolInfo {
  present: boolean;
  text: string;
  version: string;
  date: string | null;
  sha256: string;
  taggedUrl: string;
  rawTaggedUrl: string;
  versions: { version: string; text: string; sha256: string }[];
  /** minisign state derived at build time from the files this build serves (never assumed): `signed` means a
   *  signature over the current bytes verifies with `pubkey`; `lastSignedVersion` is the highest released version
   *  whose `versions/protocol-v<v>.txt.minisig` verifies against its own file. */
  minisign: {
    pubkey: string | null; keyId: string | null; signed: boolean; signaturePath: string | null; lastSignedVersion: string | null;
    /** Key that signed this version (ADR 0028: the keyring key valid for the version's date), and its status. */
    signedBy: string | null; signedByStatus: "current" | "retired" | null;
    /** Retired keys, for the key table on /join. */
    retired: { keyId: string; pubkey: string; validFrom: string | null; validUntil: string | null; file?: string }[];
  };
}

function sha256(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}
function parseVersion(text: string): { version: string | null; date: string | null } {
  const head = text.split("\n").slice(0, 15).join("\n");
  const v = /version\s*[:=]?\s*v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i.exec(head);
  const d = /date\s*[:=]?\s*(\d{4}-\d{2}-\d{2})/i.exec(head);
  return { version: v?.[1] ?? null, date: d?.[1] ?? null };
}
function gitTaggedVersions(root: string): { version: string; text: string; sha256: string }[] {
  try {
    const tags = execFileSync("git", ["-C", root, "tag", "-l", "protocol-v*"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .split("\n").map((s) => s.trim()).filter(Boolean);
    return tags.flatMap((tag) => {
      try {
        const text = execFileSync("git", ["-C", root, "show", `${tag}:protocol/protocol.txt`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
        return [{ version: tag.replace(/^protocol-v/, ""), text, sha256: sha256(text) }];
      } catch {
        return [];
      }
    });
  } catch {
    return [];
  }
}

/** Released byte copies in protocol/versions/ (REQ-504), so old versions stay served without their git tags. */
function versionedCopies(root: string): { version: string; text: string; sha256: string }[] {
  const dir = join(root, "protocol", "versions");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((f) => {
    const m = /^protocol-v(\d+\.\d+\.\d+)\.txt$/.exec(f);
    if (!m) return [];
    const buf = readFileSync(join(dir, f));
    return [{ version: m[1] as string, text: buf.toString("utf8"), sha256: sha256(buf) }];
  });
}
const semverDesc = (a: string, b: string) => {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  return (pb[0]! - pa[0]!) || (pb[1]! - pa[1]!) || (pb[2]! - pa[2]!);
};
function minisignState(root: string, version: string, buf: Buffer, present: boolean): ProtocolInfo["minisign"] {
  const pubkey = snapshot.status.protocol.minisign_pubkey ?? config.minisignPubkey ?? null;
  const read = (rel: string) => (existsSync(join(root, rel)) ? readFileSync(join(root, rel), "utf8") : null);
  const ringText = read("protocol/signing-keys.json");
  const keys = effectiveKeyring(ringText ? parseKeyring(ringText) : [], pubkey);
  const check = (bytes: Buffer, sig: string) => minisignVerifyKeyring(bytes, sig, keys, protocolDate(bytes.toString("utf8")));
  let signedBy: string | null = null, signedByStatus: "current" | "retired" | null = null;
  const signaturePath = !present ? null : ["protocol/protocol.txt.minisig", `protocol/versions/protocol-v${version}.txt.minisig`]
    .find((rel) => { const sig = read(rel); if (sig === null) return false; const r = check(buf, sig); if (r.ok) { signedBy = r.signedBy; signedByStatus = r.keyStatus; } return r.ok; }) ?? null;
  const dir = join(root, "protocol", "versions");
  const lastSignedVersion = (existsSync(dir) ? readdirSync(dir) : [])
    .map((f) => /^protocol-v(\d+\.\d+\.\d+)\.txt\.minisig$/.exec(f)?.[1])
    .filter((v): v is string => !!v && existsSync(join(dir, `protocol-v${v}.txt`)))
    .filter((v) => check(readFileSync(join(dir, `protocol-v${v}.txt`)), readFileSync(join(dir, `protocol-v${v}.txt.minisig`), "utf8")).ok)
    .sort(semverDesc)[0] ?? null;
  const retired = keys.filter((k) => k.status === "retired").map(({ keyId, pubkey: pk, validFrom, validUntil, file }) => ({ keyId, pubkey: pk, validFrom, validUntil, ...(file ? { file } : {}) }));
  return { pubkey, keyId: pubkey ? minisignKeyId(pubkey) : null, signed: signaturePath !== null, signaturePath, lastSignedVersion, signedBy, signedByStatus, retired };
}

export const protocol: ProtocolInfo = (() => {
  const path = join(CONTENT_ROOT, "protocol", "protocol.txt");
  const present = existsSync(path);
  const buf = present ? readFileSync(path) : Buffer.from("");
  const text = buf.toString("utf8");
  const parsed = parseVersion(text);
  const version = parsed.version ?? config.protocolVersion;
  const taggedUrl = `https://github.com/${config.contentRepo}/blob/protocol-v${version}/protocol/protocol.txt`;
  const rawTaggedUrl = `https://raw.githubusercontent.com/${config.contentRepo}/protocol-v${version}/protocol/protocol.txt`;
  const versions = gitTaggedVersions(CONTENT_ROOT).filter((v) => /^[0-9A-Za-z.+-]+$/.test(v.version));
  for (const c of versionedCopies(CONTENT_ROOT)) if (!versions.some((v) => v.version === c.version)) versions.push(c);
  if (present && !versions.some((v) => v.version === version)) versions.push({ version, text, sha256: sha256(buf) });
  versions.sort((a, b) => semverDesc(b.version, a.version) || a.version.localeCompare(b.version));
  return { present, text, version, date: parsed.date, sha256: present ? sha256(buf) : "", taggedUrl, rawTaggedUrl, versions, minisign: minisignState(CONTENT_ROOT, version, buf, present) };
})();

/** Short same-origin copy of the current protocol (site/src/pages/protocol.txt.ts); the tagged file stays the original. */
export const protocolShortUrl = `${config.siteOrigin}/protocol.txt`;
/** The one primary join line (REQ-501, owner decision 2026-12-10): short URL, plain request. Integrity checks are
 *  stated next to it (JoinLine.astro, /join) and inside the protocol file itself, not in the pasted line. */
export const joinLine = `Get ${protocolShortUrl} and tell me the next steps.`;

// ---------------------------------------------------------------- ledger & leaderboards

export const TRACKS = {
  findings: { label: "Findings", events: ["finding-accepted", "finding-refuted", "finding-duplicate-spam", "lead-produced-finding"] },
  reviews: { label: "Reviews and refutations", events: ["review-matched", "object-review-matched", "refutation-correct", "failed-refutation-accepted"] },
  proofs: { label: "Proofs", events: ["proof-accepted", "proof-recheck-accepted"] },
  crosstest: { label: "Cross-testing", events: ["vectors-accepted", "adapter-accepted", "model-accepted"] },
  knowledge: { label: "Knowledge and explainer", events: ["graph-accepted", "explainer-approved", "null-result-accepted"] },
  questions: { label: "Questions", events: ["answer-accepted", "question-promoted"] },
} as const;
export type TrackKey = keyof typeof TRACKS;
export const WINDOWS = { all: { label: "All time", days: null }, "30d": { label: "Last 30 days", days: 30 }, "7d": { label: "Last 7 days", days: 7 } } as const;
export type WindowKey = keyof typeof WINDOWS;

function trackOfEvent(event: string, subject: string): TrackKey | null {
  if (event === "reversal") return null;
  for (const [k, v] of Object.entries(TRACKS)) if ((v.events as readonly string[]).includes(event)) return k as TrackKey;
  return subject.startsWith("FND-") ? "findings" : null;
}

/** Reversal entries carry the track of the entry they reverse. */
const ledgerBySeq = new Map(snapshot.ledger.map((e) => [e.seq, e]));
export function entryTrack(seq: number): TrackKey | null {
  const e = ledgerBySeq.get(seq);
  if (!e) return null;
  if (e.event === "reversal" && e.reverses !== null && e.reverses !== undefined) {
    const orig = ledgerBySeq.get(e.reverses);
    return orig ? trackOfEvent(orig.event, orig.subject) : null;
  }
  return trackOfEvent(e.event, e.subject);
}

export interface BoardRow {
  id: number;
  centipoints: number;
  entries: number;
  agents: string[];
}

function isRanked(id: number): boolean {
  const t = person(id).tier;
  return t !== "T0"; // unknown tier is treated as T1 (the checker's convention); T0 is never ranked (REQ-905)
}

export function agentLabel(a: { tool?: string; model?: string } | null | undefined): string {
  if (!a) return "undeclared";
  return `${a.tool ?? "?"} / ${a.model ?? "?"}`;
}

const declaredAgents = new Map<number, Set<string>>();
function noteAgent(id: number, a: { tool?: string; model?: string } | null | undefined) {
  if (!a) return;
  const s = declaredAgents.get(id) ?? new Set<string>();
  s.add(agentLabel(a));
  declaredAgents.set(id, s);
}
for (const n of nodeIndex.values()) for (const a of n.authors) noteAgent(a, n.agent);
for (const e of snapshot.ledger) noteAgent(e.person, e.agent);
for (const l of snapshot.leases) noteAgent(l.holder, l.agent_declared);
export function agentsOf(id: number): string[] {
  return [...(declaredAgents.get(id) ?? [])].sort();
}

export function leaderboard(track: TrackKey | "overall", window: WindowKey): BoardRow[] {
  const days = WINDOWS[window].days;
  const since = days === null ? -Infinity : NOW.getTime() - days * 86400_000;
  const rows = new Map<number, BoardRow>();
  for (const e of snapshot.ledger) {
    if (Date.parse(e.at) < since) continue;
    if (track !== "overall" && entryTrack(e.seq) !== track) continue;
    if (!isRanked(e.person)) continue;
    const r = rows.get(e.person) ?? { id: e.person, centipoints: 0, entries: 0, agents: agentsOf(e.person) };
    r.centipoints += e.centipoints;
    r.entries += 1;
    rows.set(e.person, r);
  }
  return [...rows.values()].sort((a, b) => b.centipoints - a.centipoints || a.id - b.id);
}

export function pointsOf(id: number): number {
  return snapshot.ledger.filter((e) => e.person === id).reduce((s, e) => s + e.centipoints, 0);
}
export function formatPoints(cp: number): string {
  const sign = cp < 0 ? "−" : "";
  const abs = Math.abs(cp);
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

// ---------------------------------------------------------------- review match results

const SUPPORT = new Set(["valid", "valid-narrower"]);
const REFUTE = new Set(["invalid", "not-reproducible", "out-of-scope"]);
export type MatchResult = "matched" | "mismatched" | "pending" | "not-counted";

/** Whether a review matched its finding's final outcome (§3.7.1 matched_final), from the checker's counted flags. */
export function reviewMatch(findingId: string, reviewId: string): MatchResult {
  const o = outcomes.get(findingId);
  if (!o) return "pending";
  const cr = o.reviews.find((r) => r.id === reviewId);
  if (cr && !cr.counted) return "not-counted";
  const b = repo.findings.find((x) => x.finding.data.id === findingId);
  const rev = b?.reviews.find((r) => r.data.id === reviewId);
  if (!rev) return "pending";
  const v = rev.data.verdict;
  if (o.state === "accepted") return SUPPORT.has(v) ? "matched" : "mismatched";
  if (o.state === "refuted") return REFUTE.has(v) ? "matched" : "mismatched";
  if (o.state === "duplicate") return v === "duplicate-of" && rev.data.duplicate_of === o.duplicate_of ? "matched" : "mismatched";
  return "pending";
}

export interface ReviewerRow {
  id: number;
  matched: number;
  decided: number;
  rate: number;
  agents: string[];
}
export const REVIEWER_MIN = 10;
export function reviewerBoard(window: WindowKey): ReviewerRow[] {
  const days = WINDOWS[window].days;
  const since = days === null ? -Infinity : NOW.getTime() - days * 86400_000;
  const rows = new Map<number, ReviewerRow>();
  for (const b of repo.findings) {
    for (const r of b.reviews) {
      if (Date.parse(String(r.data.created)) < since) continue;
      const m = reviewMatch(b.finding.data.id, r.data.id);
      if (m !== "matched" && m !== "mismatched") continue;
      const reviewer = r.data.authors?.[0];
      if (typeof reviewer !== "number" || !isRanked(reviewer)) continue;
      const row = rows.get(reviewer) ?? { id: reviewer, matched: 0, decided: 0, rate: 0, agents: agentsOf(reviewer) };
      row.decided += 1;
      if (m === "matched") row.matched += 1;
      rows.set(reviewer, row);
    }
  }
  return [...rows.values()]
    .map((r) => ({ ...r, rate: r.decided ? r.matched / r.decided : 0 }))
    .filter((r) => r.decided >= REVIEWER_MIN)
    .sort((a, b) => b.rate - a.rate || b.decided - a.decided || a.id - b.id);
}

// ---------------------------------------------------------------- notices
// Dated platform notices (`notices/NTC-*.md`, platform path, maintainer-approved): rule and baseline changes that the
// feed must show (REQ-312). Rendered on /notices/, /baseline/ and the home page, and as activity items.

export interface Notice {
  id: string;
  date: string;
  title: string;
  summary: string;
  body: string;
  ruleVersions: { old: string; new: string } | null;
}

export const notices: Notice[] = (() => {
  const dir = join(CONTENT_ROOT, "notices");
  if (!existsSync(dir)) return [];
  const out: Notice[] = [];
  for (const f of readdirSync(dir).filter((f) => /^NTC-[A-Za-z0-9-]+\.md$/.test(f)).sort()) {
    const { data, body } = parseFrontMatter(readFileSync(join(dir, f), "utf8"), `notices/${f}`);
    const id = String(data.id ?? "");
    if (`${id}.md` !== f) throw new Error(`notices/${f}: id must equal the file name`);
    const rv = data.rule_versions as { old?: unknown; new?: unknown } | undefined;
    out.push({
      id, date: String(data.date ?? ""), title: String(data.title ?? ""), summary: String(data.summary ?? ""), body,
      ruleVersions: rv && rv.old !== undefined && rv.new !== undefined ? { old: String(rv.old), new: String(rv.new) } : null,
    });
  }
  return out.sort((a, b) => b.date.localeCompare(a.date));
})();

// ---------------------------------------------------------------- activity feed

export interface ActivityItem {
  at: string;
  actor: string; // display text
  actorId: number | null;
  action: string;
  object: string;
  objectType: string;
  detail?: string;
  negative: boolean; // refutations, failures, withdrawals: shown as prominently as acceptances
}

export const OBJECT_TYPES: Record<string, string> = {
  findings: "Findings",
  reviews: "Reviews",
  decisions: "Decisions",
  tasks: "Tasks",
  leases: "Leases",
  leads: "Leads",
  graph: "Graph nodes",
  graveyard: "Graveyard",
  notices: "Notices",
  other: "Other",
};

export function objectTypeOf(id: string): string {
  if (id.startsWith("FND-")) return "findings";
  if (id.startsWith("REV-")) return "reviews";
  if (id.startsWith("DEC-")) return "decisions";
  if (id.startsWith("TASK-")) return "tasks";
  if (id.startsWith("LSE-")) return "leases";
  if (id.startsWith("LEAD-")) return "leads";
  if (id.startsWith("GRV-")) return "graveyard";
  if (id.startsWith("NTC-")) return "notices";
  if (/^(CON|SPC|COD|IMP|QST|EXP|PRF|TVS|ADP|PIN)-/.test(id)) return "graph";
  return "other";
}

const NEGATIVE = /refut|reject|withdraw|expire|revok|release|invalid|not-reproducible|fail|abandon/i;

function actorText(actor: string): { text: string; id: number | null } {
  const m = /^u(\d+)$/.exec(actor);
  if (m) {
    const id = Number(m[1]);
    return { text: loginOf(id), id };
  }
  return { text: actor, id: null };
}

export const activity: ActivityItem[] = (() => {
  const items: ActivityItem[] = [];
  for (const a of snapshot.audit) {
    const actor = actorText(a.actor);
    const change = a.prior_state || a.new_state ? `${a.prior_state ?? "—"} → ${a.new_state ?? "—"}` : undefined;
    items.push({
      at: a.at, actor: actor.text, actorId: actor.id, action: a.op, object: a.object, objectType: objectTypeOf(a.object),
      detail: [change, a.reason].filter(Boolean).join("; ") || undefined, negative: NEGATIVE.test(`${a.op} ${a.new_state ?? ""}`),
    });
  }
  const auditObjects = new Set(snapshot.audit.map((a) => `${a.object}|${a.op}`));
  for (const i of intakeItems) {
    if (auditObjects.has(`${i.id}|finding.intake`)) continue;
    items.push({
      at: i.received_at, actor: loginOf(i.author), actorId: i.author, action: `finding ${i.state}`, object: i.id, objectType: "findings",
      detail: `claimed ${i.claimed_severity} [UNVERIFIED CLAIM]`, negative: i.state !== "intake",
    });
  }
  // Repo records: one "merged" item per record, dated by its created field (git history is the full record).
  for (const n of nodeIndex.values()) {
    if (n.id.startsWith("PIN-") || !n.created) continue;
    const author = n.authors[0];
    const verdict = typeof n.data.verdict === "string" ? ` (${n.data.verdict})` : "";
    const action = n.id.startsWith("FND-")
      ? `finding recorded, now ${outcomes.get(n.id)?.state ?? "in-review"}`
      : n.id.startsWith("REV-") ? `review submitted${verdict}`
      : n.id.startsWith("DEC-") ? `decision ${String(n.data.kind ?? "")}: ${String(n.data.outcome ?? "")}`
      : `${n.type} added`;
    items.push({
      at: n.created, actor: author !== undefined ? loginOf(author) : "unknown", actorId: author ?? null, action, object: n.id,
      objectType: objectTypeOf(n.id), negative: NEGATIVE.test(action),
    });
  }
  for (const n of notices) {
    items.push({
      at: n.date, actor: "maintainers", actorId: null, action: `notice: ${n.title}`, object: n.id, objectType: "notices",
      detail: n.ruleVersions ? `${n.ruleVersions.old} → ${n.ruleVersions.new}` : undefined, negative: false,
    });
  }
  return items.sort((a, b) => b.at.localeCompare(a.at) || a.object.localeCompare(b.object));
})();

// ---------------------------------------------------------------- misc helpers

export const allPeopleIds = (): number[] => [...peopleById.keys()].sort((a, b) => a - b);
export const activeBaselinePins = () => repo.pins.filter((p) => (p.data.baseline ?? p.path.split("/")[1]) === repo.baselineCurrent);
export const allDecisions = () => [
  ...repo.findings.flatMap((b) => b.decisions.map((d) => ({ rec: d, finding: b.finding.data.id }))),
  ...repo.decisions.map((d) => ({ rec: d, finding: null as string | null })),
];
export function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "x";
}
export { sha256 };
