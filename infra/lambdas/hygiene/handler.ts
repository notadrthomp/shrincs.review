// `hygiene` handler (03 §2.3 D, 01 §5.9): turns a normalized webhook event into one `shrincs-gate` check run,
// label changes, a close with a reason code, and (for finding PRs passing submission-gate) an intake event to the
// Task API. GitHub and Task API access are injected ports so this stays testable without network or AWS SDKs.
// The handler holds no LLM key and never posts PR comments (REQ-762): output is the check run + labels only.
import { parseFrontMatter } from "../../../checker/src/frontmatter.ts";
import type { Issue } from "../../../checker/src/issues.ts";
import type { Policy } from "../../../checker/src/policy.ts";
import { parseBranch, type CommitInput, type PrFile, type PrForm } from "../../../checker/src/pr.ts";
import type { TaskKind, Tier } from "../../../checker/src/model.ts";
import { BudgetExhaustedError } from "../lib/github.ts";
import type { NormalizedEvent } from "../webhook-ingest/core.ts";
import { OPEN_PR_LIMIT_LABEL, evaluateGate, type Approval, type GateDecision, type LeaseVerification } from "./gate.ts";

export const CHECK_NAME = "shrincs-gate";

export interface PrDetails {
  number: number;
  head_sha: string;
  head_ref: string;
  title: string;
  body: string | null;
  author_id: number;
  author_login: string;
  /** `open` / `closed` from GitHub; review events carry no PR state, so they check this. */
  state?: string;
  /** GitHub's count of changed files; the file listing stops at 3000. Unknown counts as incomplete. */
  changed_files?: number;
}

export interface GithubPort {
  getPr(number: number): Promise<PrDetails>;
  listCommits(number: number): Promise<CommitInput[]>;
  listFiles(number: number): Promise<PrFile[]>;
  /** File text at a commit; undefined when missing or not text. */
  readFile(sha: string, path: string): Promise<string | undefined>;
  listApprovals(number: number): Promise<{ user_id: number }[]>;
  /** PRs for a head SHA in a merge_group batch. */
  prsForMergeGroup(headSha: string): Promise<number[]>;
  isMaintainer(userId: number): Promise<boolean>;
  postCheckRun(run: { name: string; head_sha: string; external_id: string; conclusion: "success" | "failure"; output: { title: string; summary: string } }): Promise<void>;
  setLabels(number: number, change: { add: string[]; remove: string[] }): Promise<void>;
  close(number: number, reason: string): Promise<void>;
  /**
   * Open PRs of one author that carry `label`, oldest first. Optional: without it, a PR that waits on the open-PR
   * limit is only evaluated again by its own events (push, edit, review).
   */
  listOpenPrsByAuthor?(authorLogin: string, label: string): Promise<number[]>;
}

export interface LeaseVerifyResponse {
  valid: boolean;
  reason: string;
  in_grace?: boolean;
  holder_tier?: string;
  kind?: string;
  reserved_ids?: string[];
}

export interface TaskApiPort {
  /** GET /internal/leases/verify (HMAC). Throws when the API is unreachable. */
  verifyLease(q: { lease: string; holder: number; finding?: string }): Promise<LeaseVerifyResponse>;
  /** POST /internal/events (HMAC). */
  postEvent(ev: Record<string, unknown>): Promise<void>;
  /** Contributor tier and open PR count, from the API's people/prs tables. Throws when unreachable. */
  /** `open_prs_limit`: the per-person limit when a throughput profile raises it (ADR 0020); else the tier default. */
  person(id: number): Promise<{ tier: Tier; open_prs: number; open_prs_limit?: number }>;
  /** Tier and involvement of each approver with this PR's subject (REQ-813). */
  approvers(pr: number, ids: number[], subject?: { author: number; commits: CommitInput[] }): Promise<{ user_id: number; tier: Tier; involved: boolean }[]>;
}

export interface HygieneDeps {
  policy: Policy;
  /** Required checks are SHA-scoped. PR events must not publish on a live merge group. */
  isQueueTip: (sha: string) => Promise<boolean>;
  /** Retry outstanding queue failures even if this evaluation restores eligibility. */
  reconcileQueueEligibility?: (pr: PrDetails, revoke: boolean) => Promise<void>;
  github: GithubPort;
  api: TaskApiPort;
  /**
   * `validate` on the merged tree, restricted to changed paths (plus tree-wide follow-up rules). The merged tree is
   * `mergeGroupSha` for a merge group, else the PR's current test merge; it throws while GitHub has none yet.
   */
  validateTree(pr: PrDetails, paths: string[], mergeGroupSha?: string): Promise<Issue[]>;
  repoUrl: string; // https://github.com/<CONTENT_REPO>, from configuration (ADR 0001)
  /** Clock for the re-evaluation deadline (tests); defaults to Date.now. */
  nowMs?: () => number;
}

/**
 * Parse the fenced `key: value` blocks of the PR template (.github/pull_request_template.md).
 * `none` and empty values are treated as absent. Unknown keys are ignored.
 */
export function parsePrForm(body: string): PrForm {
  const out: PrForm = {};
  const keys = new Set<keyof PrForm>(["task", "lease", "finding", "review", "subject"]);
  for (const block of body.matchAll(/```[^\n]*\n([\s\S]*?)```/g)) {
    for (const ln of (block[1] ?? "").split("\n")) {
      const m = /^\s*([a-z_]+)\s*:\s*(\S*)\s*$/.exec(ln);
      if (!m) continue;
      const k = m[1] as keyof PrForm;
      const v = m[2] ?? "";
      if (keys.has(k) && v !== "" && v !== "none") out[k] = v;
    }
  }
  return out;
}

/** A lease as the PR form writes it (`266`, `LSE-266` or `LSE-000266`), in the Task API's ID form. */
export function formLeaseId(value: string | undefined): string | undefined {
  const m = /^(?:LSE-)?(\d+)$/.exec(value ?? "");
  return m ? `LSE-${(m[1] ?? "").padStart(6, "0")}` : undefined;
}

async function verify(deps: HygieneDeps, pr: PrDetails): Promise<LeaseVerification> {
  const b = parseBranch(pr.head_ref);
  if (b?.kind === "review" && b.review) return verifyReview(deps, pr, b.review);
  if (!b?.lease) return { status: "none" };
  let r: LeaseVerifyResponse;
  try {
    r = await deps.api.verifyLease({ lease: b.lease, holder: pr.author_id, finding: b.finding });
  } catch {
    return { status: "unreachable" };
  }
  const kind = r.kind as TaskKind | undefined;
  if (r.reason === "finding-id-not-reserved") return { status: "active", lease: b.lease, owns_finding_id: false, task_kind: kind };
  if (!r.valid) return { status: "none", lease: b.lease, task_kind: kind };
  return { status: r.in_grace ? "grace" : "active", lease: b.lease, owns_finding_id: b.finding ? true : undefined, task_kind: kind };
}

/**
 * Review PRs (`r/<REV-id>`, protocol 6.4) carry no lease in the branch: the lease is the PR form's `lease:` field.
 * It counts only when the Task API confirms that it is the author's and that it reserved the branch's REV ID; the
 * lease's kind then selects the path rule. Anything else is `none`, so the gate reports `no-lease`.
 */
async function verifyReview(deps: HygieneDeps, pr: PrDetails, review: string): Promise<LeaseVerification> {
  const lease = formLeaseId(parsePrForm(pr.body ?? "").lease);
  if (!lease) return { status: "none" };
  let r: LeaseVerifyResponse;
  try {
    r = await deps.api.verifyLease({ lease, holder: pr.author_id });
  } catch {
    return { status: "unreachable" };
  }
  const kind = r.kind as TaskKind | undefined;
  if (!r.valid || !(r.reserved_ids ?? []).includes(review)) return { status: "none", lease, task_kind: kind };
  return { status: r.in_grace ? "grace" : "active", lease, task_kind: kind };
}

const TEXT = /\.(?:md|ya?ml|json|txt|lean|v|toml|csv)$/;

/**
 * Evaluate the current PR head without writing checks, labels or intake events. Path rules use the PR's own diff;
 * tree rules use the merge result (`mergeGroupSha`: the merge group commit the PR is being evaluated in).
 */
export async function evaluatePr(deps: HygieneDeps, event: "pull_request" | "merge_group", number: number, mergeGroupSha?: string): Promise<{ pr: PrDetails; decision: GateDecision }> {
  const gh = deps.github;
  const pr = await gh.getPr(number);
  const [commits, files, rawApprovals, lease] = await Promise.all([gh.listCommits(number), gh.listFiles(number), gh.listApprovals(number), verify(deps, pr)]);
  const maintainer = await gh.isMaintainer(pr.author_id);
  let author: { tier: Tier; open_prs: number; open_prs_limit?: number };
  try {
    author = await deps.api.person(pr.author_id);
  } catch {
    // Unknown tier when the API is down: treat as T1 so the PR is marked (lease-unverified) rather than closed.
    author = { tier: "T1", open_prs: 0 };
  }
  const ids = rawApprovals.map((a) => a.user_id);
  let approvals: Approval[] = [];
  if (ids.length > 0) {
    // Fails closed: when the API cannot answer, no approval counts.
    const info = await deps.api.approvers(number, ids, { author: pr.author_id, commits }).catch(() => []);
    approvals = await Promise.all(info.map(async (a) => ({ ...a, maintainer: await gh.isMaintainer(a.user_id) })));
  }
  const changed = files.filter((f) => f.status !== "removed");
  const contents: Record<string, string> = {};
  for (const f of changed) {
    if (!TEXT.test(f.path)) continue;
    const t = await gh.readFile(pr.head_sha, f.path);
    if (t !== undefined) contents[f.path] = t;
  }
  const treeIssues = await deps.validateTree(pr, changed.map((f) => f.path), mergeGroupSha);
  const body = pr.body ?? "";
  const decision = evaluateGate({
    event,
    pr: { number, head_sha: pr.head_sha, branch: pr.head_ref, title: pr.title, body, author_id: pr.author_id, author_login: pr.author_login },
    commits, files, filesIncomplete: pr.changed_files === undefined || files.length < pr.changed_files,
    contents, form: parsePrForm(body), author: { ...author, maintainer }, lease, approvals, treeIssues,
    orchestrator: pr.head_ref.startsWith("orchestrator/"),
  }, deps.policy);
  return { pr, decision };
}

/** Check-run text is built only from structured fields (REQ-577): reason codes, rule IDs and paths. */
export function checkOutput(d: GateDecision): { title: string; summary: string } {
  const lines = [`status: ${d.summary.status}`, `reasons: ${d.summary.reasons.join(", ")}`, `errors: ${d.summary.error_count}`, `flags: ${d.summary.flag_count}`];
  for (const n of d.notes) lines.push(`note: ${n}`);
  for (const i of d.issues.slice(0, 50)) lines.push(`- ${i.rule} ${JSON.stringify(i.path)}`);
  if (d.issues.length > 50) lines.push(`- (+${d.issues.length - 50} more)`);
  return { title: `${CHECK_NAME}: ${d.conclusion}`, summary: "```\n" + lines.join("\n") + "\n```" };
}

async function intakeEvent(deps: HygieneDeps, pr: PrDetails, d: GateDecision): Promise<Record<string, unknown>> {
  const ev: Record<string, unknown> = {
    type: "pr.opened", pr: pr.number, author: pr.author_id, author_login: pr.author_login,
    lease: parseBranch(pr.head_ref)?.lease ?? null, checks: d.conclusion === "success" ? "passing" : "failing",
    pr_url: `${deps.repoUrl}/pull/${pr.number}`,
  };
  if (d.intake) {
    const text = await deps.github.readFile(pr.head_sha, `findings/${d.intake.finding_id}/finding.md`);
    if (text !== undefined) {
      try {
        const { data, body } = parseFrontMatter(text);
        ev.submission_gate = "passed";
        ev.finding = {
          id: d.intake.finding_id, title: String(data.title ?? ""), claim: String(data.claim ?? ""), body,
          finding_type: String(data.finding_type ?? ""), claimed_severity: String(data.claimed_severity ?? ""),
        };
      } catch {
        ev.submission_gate = "failed";
      }
    }
  }
  return ev;
}

export interface HygieneResult {
  evaluated: number[];
  closed: number[];
  intake: string[];
  /** `queue-tip` skips only check publication; PR moderation still runs. */
  skipped?: "base-missing" | "queue-tip" | "inactive-group";
  merge_group?: "pending" | "success" | "failure";
  reason?: string;
}

/** Review actions that change which approvals count, so the gate (e.g. `platform-approval-required`) is re-run. */
export const REVIEW_REEVALUATE = /^pull_request_review\.(?:submitted|dismissed)$/;

/** At most this many waiting PRs are evaluated again per closed PR, and none is started after the deadline. */
export const RECHECK_MAX = 5;
export const RECHECK_DEADLINE_MS = 25_000;

/**
 * A PR of `authorLogin` was merged or closed, so the author may be back under the open-PR limit: evaluate the
 * author's PRs that wait on it (label `hygiene:open-pr-limit`) again, oldest first. Like a review event this only
 * re-posts `shrincs-gate` and the labels; it never closes a PR and records no intake. Each PR counts the author's
 * open PRs afresh, so the ones still over the limit keep waiting. One failed evaluation does not stop the others.
 */
async function recheckWaiting(deps: HygieneDeps, authorLogin: string, res: HygieneResult): Promise<HygieneResult> {
  if (!deps.github.listOpenPrsByAuthor || !authorLogin) return res;
  const now = deps.nowMs ?? Date.now;
  const start = now();
  const waiting = (await deps.github.listOpenPrsByAuthor(authorLogin, OPEN_PR_LIMIT_LABEL)).slice(0, RECHECK_MAX);
  let failure: { error: unknown } | undefined;
  for (const n of waiting) {
    if (now() - start > RECHECK_DEADLINE_MS) break;
    try {
      res.evaluated.push(...(await handlePrGate(deps, n, RECHECK_KIND)).evaluated);
    } catch (error) {
      // Out of GitHub calls for this invocation: the rest wait for the next closed PR (or their own next event).
      if (error instanceof BudgetExhaustedError) break;
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  return res;
}

/** `handlePrGate` kind for a re-evaluation that must not close the PR or record intake. */
const RECHECK_KIND = "recheck.open-pr-limit";

/**
 * Entry point for `pull_request.*`, `pull_request_review.submitted|dismissed` and `merge_group.checks_requested`
 * events routed to `hygiene`.
 */
export async function handleHygiene(event: NormalizedEvent, deps: HygieneDeps): Promise<HygieneResult> {
  const res: HygieneResult = { evaluated: [], closed: [], intake: [] };
  if (event.review && REVIEW_REEVALUATE.test(event.kind)) {
    // A maintainer approval (or a dismissal) changes the approvals the gate counts: re-post `shrincs-gate` and the
    // labels for the PR's current head. No close and no intake here; those stay on pull_request events.
    const n = event.review.pr;
    if (!Number.isInteger(n) || n <= 0) return res;
    // A plain comment review changes no approval (listApprovals ignores COMMENTED), so it costs no API calls.
    if (event.kind === "pull_request_review.submitted" && event.review.state.toLowerCase() === "commented") return res;
    const current = await deps.github.getPr(n);
    if (current.state !== undefined && current.state !== "open") return res;
    return handlePrGate(deps, n, event.kind);
  }
  if (event.merge_group) {
    if (event.kind !== "merge_group.checks_requested") return res;
    // One check run on the synthetic merge-group SHA: success only when every PR in the batch passes.
    const nums = await deps.github.prsForMergeGroup(event.merge_group.head_sha);
    const groupSha = event.merge_group.head_sha;
    const decisions = await Promise.all(nums.map((n) => evaluatePr(deps, "merge_group", n, groupSha)));
    const failing = decisions.filter((x) => x.decision.conclusion === "failure");
    const summary = [
      `prs: ${nums.join(", ") || "unresolved"}`,
      `failing: ${nums.length ? failing.map((x) => x.pr.number).join(", ") || "none" : "unresolved"}`,
      ...failing.map(({ pr, decision }) => `pr ${pr.number}: ${decision.reasons.join(", ")}`),
    ];
    res.evaluated = nums;
    await deps.github.postCheckRun({
      name: CHECK_NAME, head_sha: event.merge_group.head_sha, external_id: "merge-group",
      conclusion: nums.length > 0 && failing.length === 0 ? "success" : "failure",
      output: { title: `${CHECK_NAME}: merge group`, summary: "```\n" + summary.join("\n") + "\n```" },
    });
    return res;
  }
  if (event.pr && event.kind === "pull_request.closed") return recheckWaiting(deps, event.pr.author_login, res);
  if (!event.pr || !/^pull_request\.(?:opened|reopened|synchronize|edited|ready_for_review|labeled|unlabeled)$/.test(event.kind)) return res;
  if (event.pr.state !== "open") return res;
  return handlePrGate(deps, event.pr.number, event.kind);
}

async function handlePrGate(deps: HygieneDeps, number: number, kind: string): Promise<HygieneResult> {
  const { pr, decision } = await evaluatePr(deps, "pull_request", number);
  const res: HygieneResult = { evaluated: [pr.number], closed: [], intake: [] };
  // Only the check is SHA-scoped. Defer a failed lookup until PR-number moderation completes.
  let invalidationFailure: { error: unknown } | undefined;
  // The open-PR limit is admission-only. All other holds, including an unreachable lease
  // service, are binding on a queued entry. Never issue a queue success from a PR event.
  const revoke = decision.reasons.some(reason => reason !== "ok" && reason !== "limit-open-prs");
  try {
    await deps.reconcileQueueEligibility?.(pr, revoke);
  } catch (error) {
    invalidationFailure = { error };
  }
  let guardFailure: { error: unknown } | undefined;
  try {
    if (await deps.isQueueTip(pr.head_sha)) res.skipped = "queue-tip";
  } catch (error) {
    guardFailure = { error };
  }
  if (!guardFailure && !res.skipped && (!invalidationFailure || decision.conclusion === "failure")) {
    await deps.github.postCheckRun({ name: CHECK_NAME, head_sha: pr.head_sha, external_id: `pr:${pr.number}`, conclusion: decision.conclusion, output: checkOutput(decision) });
  }
  if (decision.labels.add.length || decision.labels.remove.length) await deps.github.setLabels(pr.number, decision.labels);
  if (decision.close && !REVIEW_REEVALUATE.test(kind) && kind !== RECHECK_KIND) {
    await deps.github.close(pr.number, decision.close);
    res.closed.push(pr.number);
  }
  // Record the PR with the Task API (REQ-1211 intake only once submission-gate passed; never for closed PRs).
  if (!decision.close && /^pull_request\.(?:opened|reopened|synchronize|edited)$/.test(kind)) {
    const ev = await intakeEvent(deps, pr, decision);
    if (kind === "pull_request.synchronize") ev.type = "pr.synchronized";
    try {
      await deps.api.postEvent(ev);
      if (ev.submission_gate === "passed") res.intake.push(decision.intake!.finding_id);
    } catch {
      // The reconciler sweeper retries from GitHub state (REQ-741); never fail the check for this.
    }
  }
  if (guardFailure) throw guardFailure.error;
  if (invalidationFailure) throw invalidationFailure.error;
  return res;
}
