// Repo-wide validation: schemas, IDs, pins, typed links, cycles, required links, content and quote lints.
// Used by the CLI (REQ-565) and by the hygiene gate on a PR's merged tree.
import { checkPlainWritingAll } from "./plain-writing.ts";
import { checkImplementerContext, type ImplementerContextIndex } from "./implementer-context.ts";
import { validateFollowUps } from "./follow-ups.ts";
import { activeException, validateGovernance } from "./governance.ts";
import { validateThroughput } from "./throughput.ts";
import { indexRepo } from "./graph.ts";
import { err, flag, type Issue } from "./issues.ts";
import { lintContent } from "./lint-content.ts";
import { lintQuotes, type QuotesPolicy } from "./lint-quotes.ts";
import { checkCycles, checkLinks, checkRequiredLinks } from "./links.ts";
import { loadRepo } from "./loader.ts";
import type { RecordFile, RepoContent } from "./model.ts";
import { checkBaselineCurrent, checkPinCitations } from "./pins.ts";
import { loadPolicy, type Policy } from "./policy.ts";
import { nodeKindOf, validateRecord, type RecordKind } from "./schema.ts";

/** Each loaded record with the schema kind it is validated against. */
export function recordsWithKinds(repo: RepoContent): [RecordKind, RecordFile<unknown>][] {
  const out: [RecordKind, RecordFile<unknown>][] = [];
  for (const p of repo.pins) out.push(["baseline-pin", p]);
  for (const t of repo.tasks) out.push(["task", t]);
  for (const b of repo.findings) {
    out.push(["finding", b.finding]);
    for (const r of b.reviews) out.push(["review", r]);
    for (const d of b.decisions) out.push(["decision", d]);
    if (b.withdrawal) out.push(["withdrawal", b.withdrawal]);
  }
  for (const r of repo.reviews) out.push(["review", r]);
  for (const d of repo.decisions) out.push(["decision", d]);
  for (const l of repo.leads) out.push(["lead", l]);
  for (const g of repo.graveyard) out.push(["graveyard", g]);
  for (const n of repo.nodes) {
    const k = nodeKindOf(n.path);
    if (k) out.push([k, n]);
  }
  for (const c of repo.coverage) out.push(["coverage", c]);
  for (const p of repo.people) out.push(["person", p]);
  return out;
}

/** All checks over loaded content. Pure apart from `checkBaselineCurrent`'s directory probe. */
export function validateContent(repo: RepoContent, policy: Policy, opts: { implementerContext?: ImplementerContextIndex } = {}): Issue[] {
  const issues: Issue[] = [];
  const pins = repo.pins.map((p) => p.data);
  const quotes = policy.quotes as unknown as QuotesPolicy;
  for (const [kind, rec] of recordsWithKinds(repo)) {
    issues.push(...validateRecord(kind, rec));
    issues.push(...lintContent(rec.body, rec.path, policy.contentLint));
    issues.push(...lintQuotes(rec.body, rec.path, pins, quotes));
  }
  // Non-finding reviews/decisions must not sit at the top level for findings (§3 REV-, DEC-).
  for (const d of repo.decisions) {
    if (typeof d.data.subject === "string" && d.data.subject.startsWith("FND-")) {
      issues.push(err(d.path, "decision.subject-dir", "finding decisions live in findings/<FND-id>/decisions/"));
    }
  }
  // OQ-15 (§3.4.2): high/critical claims by a T1 finder need operator_reviewed: yes. Tiers come from
  // governance eligibility exceptions here (default T1); the gate re-checks with live API tiers.
  // Only exceptions in force today count; an expired one falls back to the default (ADR 0019).
  const today = new Date();
  const tierOf = new Map(repo.governance.exceptions.filter((t) => activeException(repo.governance, t.id, today) === t).map((t) => [t.id, t.tier]));
  for (const b of repo.findings) {
    const f = b.finding.data;
    const finder = f.authors?.[0];
    if ((f.claimed_severity === "high" || f.claimed_severity === "critical") && finder !== undefined && (tierOf.get(finder) ?? "T1") === "T1" && f.agent?.operator_reviewed !== true) {
      issues.push(err(b.finding.path, "finding.operator-review", "high/critical claims by a T1 finder need agent.operator_reviewed: true (OQ-15)"));
    }
  }
  issues.push(...checkSubagentsDescribed(repo));
  issues.push(...checkPlainWritingAll(repo));
  issues.push(...validateGovernance(repo.governance));
  issues.push(...validateThroughput(policy, repo.governance));
  issues.push(...checkBaselineCurrent(repo));
  const index = indexRepo(repo);
  issues.push(...index.issues);
  issues.push(...checkPinCitations(repo, index));
  const { issues: linkIssues, links } = checkLinks(index, policy);
  issues.push(...linkIssues);
  issues.push(...checkCycles(links, policy, index));
  issues.push(...checkRequiredLinks(index, links));
  issues.push(...validateFollowUps(repo, policy));
  issues.push(...checkImplementerContext(repo, opts.implementerContext));
  return issues;
}

/**
 * Protocol 6.5 (ADR 0024): every model listed in `agent.subagents` gets a Method entry in the body saying what it
 * checked and whether the declaring agent verified or overruled it. Matching free text is fuzzy, so a model name
 * missing from the body only raises a flag (a label), never a CI failure.
 */
export function checkSubagentsDescribed(repo: RepoContent): Issue[] {
  const out: Issue[] = [];
  for (const [, rec] of recordsWithKinds(repo)) {
    const subs = (rec.data as { agent?: { subagents?: unknown } } | undefined)?.agent?.subagents;
    if (!Array.isArray(subs)) continue;
    const body = rec.body.toLowerCase();
    for (const s of subs) {
      const model = (s as { model?: unknown } | null)?.model;
      if (typeof model !== "string" || model.trim() === "") continue; // the schema reports it
      // A routed ID (`openai/gpt-6.1-sol`) counts as mentioned when its last segment is.
      const full = model.trim().toLowerCase();
      const last = full.split("/").filter(Boolean).pop() ?? full;
      if (!body.includes(full) && !body.includes(last)) {
        out.push(flag(rec.path, "agent.subagent-undescribed", `subagent model "${model}" is not mentioned in the body: say what it checked and whether you verified or overruled it (protocol 6.5)`));
      }
    }
  }
  return out;
}

/** Load policy and repo from disk and validate. Malformed files are reported, not thrown. */
export function validateRepo(root: string, opts: { implementerContext?: ImplementerContextIndex } = {}): { repo: RepoContent; issues: Issue[] } {
  const issues: Issue[] = [];
  const policy = loadPolicy(root);
  const repo = loadRepo(root, issues);
  issues.push(...validateContent(repo, policy, opts));
  return { repo, issues };
}
