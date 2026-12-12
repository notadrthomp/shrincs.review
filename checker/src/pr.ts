// PR-level checks for the shrincs-gate hygiene handler (pure functions; no GitHub calls).
// REQ-541 (single commit + trailers), REQ-711 (branch/title/form agreement, §7.2), REQ-563 (path rules),
// REQ-771 (file sizes), REQ-701/753/755 (platform and approval-gated paths), REQ-1218 (notification lint).
import { matchAny, matchGlob } from "./glob.ts";
import { err, type Issue } from "./issues.ts";
import { lintNotifications } from "./lint-notify.ts";
import { FINDING_TYPES, TASK_KINDS, VERDICTS, type TaskKind } from "./model.ts";
import type { Policy } from "./policy.ts";

export type BranchKind = "deliverable" | "finding" | "review" | "withdrawal" | "amendment" | "proposal" | "orchestrator" | "maintainer";

export interface BranchInfo {
  kind: BranchKind;
  task?: string;
  /** Lease number as written in the branch (digits), normalised to `LSE-` form. */
  lease?: string;
  finding?: string;
  review?: string;
  slug?: string;
  run?: string;
}

const SEQ = (p: string) => `${p}-\\d{6,}`;
const LEASE = `(?:LSE-)?(\\d+)`;
/**
 * The standing unsolicited-finding task's ID is this literal, not a `TASK-` number (api/src/tasks.ts `UNSOLICITED`,
 * the finding schema's `task:`). Its template names the branch `t/<TASK-id>/<lease-number>/<FND-id>` and the trailer
 * `Task: <TASK-id>`, so a finding PR under such a lease uses the literal in both places (issue 767).
 */
export const UNSOLICITED_TASK = "unsolicited-finding";
const BRANCHES: [BranchKind, RegExp][] = [
  ["finding", new RegExp(`^t/(${SEQ("TASK")}|${UNSOLICITED_TASK})/${LEASE}/(${SEQ("FND")})$`)],
  ["deliverable", new RegExp(`^t/(${SEQ("TASK")})/${LEASE}$`)],
  ["review", new RegExp(`^r/(${SEQ("REV")})$`)],
  ["withdrawal", new RegExp(`^w/(${SEQ("FND")})$`)],
  ["amendment", new RegExp(`^a/(${SEQ("FND")})$`)],
  ["proposal", /^p\/([a-z0-9]+(?:-[a-z0-9]+)*)$/],
  ["orchestrator", /^orchestrator\/([A-Za-z0-9._-]+)\/(\d+)$/],
  ["maintainer", /^m\/([a-z0-9]+(?:-[a-z0-9]+)*)$/],
];

const leaseId = (n: string) => `LSE-${n.padStart(6, "0")}`;

/** A `Task:` trailer value: a task ID, the unsolicited-finding task's literal ID, or `none`. */
const TASK_TRAILER = new RegExp(`^(?:${SEQ("TASK")}|${UNSOLICITED_TASK}|none)$`);

/** Parse a PR head branch per the §7.2 naming table. Undefined when it matches no row. */
export function parseBranch(branch: string): BranchInfo | undefined {
  for (const [kind, re] of BRANCHES) {
    const m = re.exec(branch);
    if (!m) continue;
    switch (kind) {
      case "finding":
        return { kind, task: m[1], lease: leaseId(m[2] ?? ""), finding: m[3] };
      case "deliverable":
        return { kind, task: m[1], lease: leaseId(m[2] ?? "") };
      case "review":
        return { kind, review: m[1] };
      case "withdrawal":
      case "amendment":
        return { kind, finding: m[1] };
      case "orchestrator":
        return { kind, run: m[1] };
      default:
        return { kind, slug: m[1] };
    }
  }
  return undefined;
}

/** Parse the trailer block (last paragraph of the message). Returns undefined when the last paragraph is not trailers. */
export function parseTrailers(message: string): Map<string, string[]> | undefined {
  const paras = message.replace(/\r\n/g, "\n").trim().split(/\n[ \t]*\n/);
  const last = paras[paras.length - 1] ?? "";
  if (paras.length < 2) return undefined; // a trailer block follows a subject (and optional body)
  const out = new Map<string, string[]>();
  let lastKey: string | undefined;
  for (const ln of last.split("\n")) {
    const m = /^([A-Za-z][A-Za-z0-9-]*):[ \t]*(.*)$/.exec(ln);
    if (m) {
      lastKey = (m[1] ?? "").toLowerCase();
      out.set(lastKey, [...(out.get(lastKey) ?? []), (m[2] ?? "").trim()]);
    } else if (/^[ \t]+\S/.test(ln) && lastKey) {
      const vals = out.get(lastKey) ?? [];
      vals[vals.length - 1] = `${vals[vals.length - 1] ?? ""} ${ln.trim()}`;
    } else return undefined;
  }
  return out;
}

export interface CommitInput {
  sha?: string;
  message: string;
}

/**
 * REQ-541: exactly one commit whose message ends with `Agent: <tool>/<model>`, `Task: <TASK-id|none>` and
 * `Signed-off-by:` trailers. `Task` must name the branch's task on `t/` branches (`unsolicited-finding` on a finding
 * branch under that task) and be `none` on lease-free ones.
 */
export function checkCommits(commits: CommitInput[], branch?: BranchInfo, opts: { leaseFreeGraphCuration?: boolean } = {}): Issue[] {
  const out: Issue[] = [];
  if (commits.length !== 1) out.push(err("commits", "pr.commit-count", `PR must be one squashed commit (has ${commits.length}) (REQ-541)`));
  commits.forEach((c, i) => {
    const where = `commit ${c.sha ?? i + 1}`;
    const t = parseTrailers(c.message);
    if (!t) {
      out.push(err(where, "pr.trailers", "commit message must end with a trailer block (Agent:, Task:, Signed-off-by:)"));
      return;
    }
    const one = (key: string) => t.get(key.toLowerCase());
    const agent = one("Agent");
    if (agent?.length !== 1 || !/^[^\s/]+\/\S+$/.test(agent[0] ?? "")) out.push(err(where, "pr.trailer-agent", "needs exactly one `Agent: <tool>/<model>` trailer"));
    const task = one("Task");
    if (task?.length !== 1 || !TASK_TRAILER.test(task[0] ?? "")) {
      out.push(err(where, "pr.trailer-task", "needs exactly one `Task: <TASK-id | unsolicited-finding | none>` trailer"));
    } else if (branch) {
      const v = task[0];
      if (branch.task && v !== branch.task && !(v === "none" && opts.leaseFreeGraphCuration)) {
        out.push(err(where, "pr.trailer-task", `Task: ${v} does not match branch task ${branch.task}`));
      }
      if (!branch.task && branch.kind !== "orchestrator" && v !== "none") out.push(err(where, "pr.trailer-task", `lease-free ${branch.kind} PRs use \`Task: none\``));
    }
    const sob = one("Signed-off-by");
    if (!sob?.length || !sob.every((s) => /^\S.* <[^<>\s@]+@[^<>\s]+>$/.test(s))) out.push(err(where, "pr.trailer-dco", "needs a `Signed-off-by: Name <email>` trailer (DCO)"));
  });
  return out;
}

/** Trailer keys GitHub itself writes as the last paragraph of a squash commit (ADR 5093). */
const GITHUB_SQUASH_KEYS = new Set(["signed-off-by", "co-authored-by"]);

/**
 * Trailers of a squash commit **on `main`** (ADR 5093). GitHub's squash writes `Signed-off-by:`/`Co-authored-by:` as
 * their own final paragraph, so `Agent:`/`Task:` may sit in the paragraph just before it:
 *
 *     <PR title> (#n)                  <- subject
 *     [body ...]
 *     Agent: <tool>/<model>            <- trailer paragraph (or the same paragraph as below)
 *     Task: <TASK-id|none>
 *
 *     Signed-off-by: Name <email>      <- only Signed-off-by / Co-authored-by
 *     Co-authored-by: ...
 *
 * The one-paragraph shape is accepted too. Use this only for commits already on `main`; PR commits stay on
 * `checkCommits` (one paragraph with all three, REQ-541). Returns undefined when neither shape is present.
 */
export function parseMainTrailers(message: string): Map<string, string[]> | undefined {
  const paras = message.replace(/\r\n/g, "\n").trim().split(/\n(?:[ \t]*\n)+/).map((p) => p.trim());
  const trailersOf = (n: number) => parseTrailers(paras.slice(0, n).join("\n\n"));
  const last = trailersOf(paras.length);
  if (!last) return undefined;
  if (last.has("agent") || last.has("task")) return last;
  if (![...last.keys()].every((k) => GITHUB_SQUASH_KEYS.has(k)) || paras.length < 3) return undefined;
  const prev = trailersOf(paras.length - 1); // the paragraph before, with at least a subject before that
  if (!prev) return undefined;
  const out = new Map(prev);
  for (const [k, v] of last) out.set(k, [...(out.get(k) ?? []), ...v]);
  return out;
}

/**
 * Post-merge audit of commits on `main` (ADR 5093): each has exactly one `Agent: <tool>/<model>`, one
 * `Task: <TASK-id|none>` and at least one `Signed-off-by: Name <email>`, in either squash shape.
 */
export function checkMainCommits(commits: CommitInput[]): Issue[] {
  const out: Issue[] = [];
  commits.forEach((c, i) => {
    const where = `commit ${c.sha ?? i + 1}`;
    const t = parseMainTrailers(c.message);
    if (!t) {
      out.push(err(where, "main.trailers", "no trailer block: `Agent:`/`Task:` then `Signed-off-by:` (same or next paragraph)"));
      return;
    }
    const agent = t.get("agent");
    if (agent?.length !== 1 || !/^[^\s/]+\/\S+$/.test(agent[0] ?? "")) out.push(err(where, "main.trailer-agent", "needs exactly one `Agent: <tool>/<model>` trailer"));
    const task = t.get("task");
    if (task?.length !== 1 || !TASK_TRAILER.test(task[0] ?? "")) out.push(err(where, "main.trailer-task", "needs exactly one `Task: <TASK-id | unsolicited-finding | none>` trailer"));
    const sob = t.get("signed-off-by");
    if (!sob?.length || !sob.every((s) => /^\S.* <[^<>\s@]+@[^<>\s]+>$/.test(s))) out.push(err(where, "main.trailer-dco", "needs a `Signed-off-by: Name <email>` trailer (DCO)"));
  });
  return out;
}

export interface PrForm {
  task?: string;
  lease?: string;
  finding?: string;
  review?: string;
  subject?: string;
}

/** Title formats per §7.2; summaries are at most 70 characters. */
export function checkTitle(title: string, b: BranchInfo, opts: { taskKind?: TaskKind; subject?: string } = {}): Issue[] {
  const out: Issue[] = [];
  const bad = (msg: string) => out.push(err("PR title", "pr.title", msg));
  const summary = (s: string | undefined) => {
    if (s !== undefined && [...s].length > 70) bad("summary must be at most 70 characters");
  };
  const id = (want: string | undefined, got: string | undefined) => {
    if (want && got && want !== got) out.push(err("PR title", "pr.id-mismatch", `title names ${got} but the branch names ${want} (REQ-711)`));
  };
  let m: RegExpExecArray | null;
  switch (b.kind) {
    case "deliverable":
      if (!(m = /^(TASK-\d{6,}) ([a-z-]+): (.+)$/.exec(title))) return bad("expected `<TASK-id> <kind>: <summary>`"), out;
      id(b.task, m[1]);
      if (!(TASK_KINDS as readonly string[]).includes(m[2] ?? "")) bad(`unknown task kind ${m[2]}`);
      if (opts.taskKind && m[2] !== opts.taskKind) bad(`kind ${m[2]} does not match the task's kind ${opts.taskKind}`);
      summary(m[3]);
      break;
    case "finding":
      if (!(m = /^(FND-\d{6,}) ([a-z-]+): (.+)$/.exec(title))) return bad("expected `<FND-id> <type>: <claim summary>`"), out;
      id(b.finding, m[1]);
      if (!(FINDING_TYPES as readonly string[]).includes(m[2] ?? "")) bad(`unknown finding type ${m[2]}`);
      summary(m[3]);
      break;
    case "review": {
      if (!(m = /^(REV-\d{6,}) review of (\S+): (.+)$/.exec(title))) return bad("expected `<REV-id> review of <subject-id>: <verdict>`"), out;
      id(b.review, m[1]);
      const verdict = (m[3] ?? "").replace(/^duplicate-of\s+FND-\d{6,}$/, "duplicate-of");
      if (!(VERDICTS as readonly string[]).includes(verdict)) bad(`unknown verdict ${m[3]}`);
      if (opts.subject && m[2] !== opts.subject) out.push(err("PR title", "pr.id-mismatch", `title names subject ${m[2]} but the review is of ${opts.subject}`));
      break;
    }
    case "withdrawal":
      if (!(m = /^(FND-\d{6,}) withdraw: ([a-z0-9]+(?:-[a-z0-9]+)*)$/.exec(title))) return bad("expected `<FND-id> withdraw: <reason_code>`"), out;
      id(b.finding, m[1]);
      break;
    case "amendment":
      if (!(m = /^(FND-\d{6,}) amend: (.+)$/.exec(title))) return bad("expected `<FND-id> amend: <summary>`"), out;
      id(b.finding, m[1]);
      summary(m[2]);
      break;
    case "proposal":
      if (!/^proposal: \S/.test(title)) bad("expected `proposal: <summary>`");
      break;
    case "orchestrator":
      if (!(m = /^orchestrator (\S+): \S/.exec(title))) return bad("expected `orchestrator <run-id>: <action> <object-ids>`"), out;
      if (m[1] !== b.run) out.push(err("PR title", "pr.id-mismatch", `title names run ${m[1]} but the branch names ${b.run}`));
      break;
    case "maintainer":
      break; // free, prefixed with the area
  }
  return out;
}

/** REQ-711: branch, title prefix and form fields must agree on the task / lease / finding / review IDs. */
export function checkPrNaming(branch: string, title: string, form: PrForm = {}, opts: { taskKind?: TaskKind } = {}): Issue[] {
  const b = parseBranch(branch);
  if (!b) return [err("branch", "pr.branch", `branch ${branch} matches no row of the §7.2 naming table`)];
  const out = checkTitle(title, b, { ...opts, subject: form.subject });
  const cmp = (field: keyof PrForm, want: string | undefined) => {
    const got = form[field];
    if (got !== undefined && want !== undefined && got !== want) out.push(err(`form.${field}`, "pr.id-mismatch", `form says ${got} but the branch says ${want} (REQ-711)`));
  };
  const lease = form.lease && /^\d+$/.test(form.lease) ? leaseId(form.lease) : form.lease;
  if (lease && b.lease && lease !== b.lease) out.push(err("form.lease", "pr.id-mismatch", `form says ${form.lease} but the branch says ${b.lease} (REQ-711)`));
  cmp("task", b.task);
  cmp("finding", b.finding);
  cmp("review", b.review);
  return out;
}

export interface PrFile {
  path: string;
  bytes?: number;
  binary?: boolean;
  status?: "added" | "modified" | "removed" | "renamed";
  /** For a rename: the path the file had before. GitHub lists a rename once, under its new path. */
  previous?: string;
  /**
   * How the path appears in the head tree when it is not a readable regular file: `special` for a symlink, hard
   * link or other non-regular entry, `missing` when the tree holds nothing readable there (a submodule, or a file
   * too large to extract). Unset when the file was read, or when the caller did not look.
   */
  tree?: "special" | "missing";
}

/**
 * A rename both removes its old path and adds its new one. Path rules must see the removal too, or a PR could move
 * a platform file (or a record file) out of its place while only the new path is checked.
 */
export function withRenameSources(files: PrFile[]): PrFile[] {
  const out: PrFile[] = [];
  for (const f of files) {
    out.push(f);
    if (f.previous && f.previous !== f.path) out.push({ path: f.previous, status: "removed" });
  }
  return out;
}

/** A changed path must be a regular file the checks could read: no symlinks, submodules or unextracted files. */
export function checkTreeEntries(files: PrFile[]): Issue[] {
  const out: Issue[] = [];
  for (const f of files) {
    if (f.status === "removed") continue;
    if (f.tree === "special") out.push(err(f.path, "paths.special", "only regular files are allowed: no symlinks or links"));
    else if (f.tree === "missing") out.push(err(f.path, "paths.unreadable", "the head tree holds no readable file at this path (submodule or oversized file)"));
  }
  return out;
}

/** Extra platform paths of REQ-701 that are not in policy/paths.yaml's `platform` list. */
const EXTRA_PLATFORM = ["proofs/**/lakefile*", "proofs/**/lean-toolchain", "proofs/**/flake.*"];

/** Root files (`/*`) and every platform path need a human maintainer (REQ-701, REQ-753). */
export function isPlatformPath(path: string, policy: Policy): boolean {
  return !path.includes("/") || matchAny(path, policy.paths.platform) || matchAny(path, EXTRA_PLATFORM);
}

export interface PathClassification {
  platform: string[];
  /** tasks/, leads/ and baseline/ need maintainer or 2×T3 approval (REQ-755); baseline/ also CODEOWNERS. */
  approvalGated: string[];
  content: string[];
}

export function classifyPaths(files: PrFile[], policy: Policy): PathClassification {
  const out: PathClassification = { platform: [], approvalGated: [], content: [] };
  for (const f of files) {
    if (matchAny(f.path, ["tasks/**", "leads/**", "baseline/**"])) out.approvalGated.push(f.path);
    if (isPlatformPath(f.path, policy)) out.platform.push(f.path);
    else if (!matchAny(f.path, ["tasks/**", "leads/**"])) out.content.push(f.path);
  }
  return out;
}

/** Path globs for a record PR: a task kind from policy `kinds`, or a lease-free kind from `lease_free`. */
export function allowedGlobs(kind: string, policy: Policy): string[] | undefined {
  const leaseFree = (policy.paths as unknown as { lease_free?: Record<string, string[]> }).lease_free ?? {};
  return policy.paths.kinds[kind] ?? leaseFree[kind];
}

/**
 * REQ-563: a record PR touches only the paths its kind allows. Globs are narrowed to the PR's own
 * FND-/REV- IDs when the branch names them. Deleting record files is refused (REQ-341, REQ-1105).
 */
export function checkPaths(kind: string, files: PrFile[], policy: Policy, ids: { finding?: string; review?: string } = {}): Issue[] {
  const globs = allowedGlobs(kind, policy);
  if (!globs) return [err("files", "paths.kind", `no path rule for kind ${kind}`)];
  const narrowed = globs.map((g) => {
    let s = g;
    if (ids.finding) s = s.replace("FND-*", ids.finding);
    if (ids.review) s = s.replace("REV-*", ids.review);
    return s;
  });
  const out: Issue[] = [];
  for (const f of files) {
    if (!narrowed.some((g) => matchGlob(f.path, g))) out.push(err(f.path, "paths.not-allowed", `a ${kind} PR may not touch this path (REQ-563)`));
    else if (f.status === "removed" && f.path.endsWith(".md")) out.push(err(f.path, "paths.deletion", "record files are never deleted; deprecate or supersede instead"));
  }
  return out;
}

const BINARY_EXT = /\.(?:png|jpe?g|gif|webp|svg|bmp|ico|pdf|zip|gz|tgz|xz|bz2|7z|tar|jar|exe|dll|so|dylib|wasm|olean|ilean|vo|vos|vok|glob|bin|o|a)$/i;

/**
 * REQ-771: 256 KB per file, 1 MB for proof sources, images only under explainer/ from the allowed types, < 200 KB.
 * ADR 0022: a platform PR from a maintainer branch (`platformBrand`) may also carry the exact paths in
 * `platform_brand_assets`, each within its own byte cap. Contributor PRs never get this exception.
 */
export function checkFileSizes(files: PrFile[], policy: Policy, opts: { platformBrand?: boolean } = {}): Issue[] {
  const p = policy.paths as unknown as { max_file_bytes: number; max_proof_file_bytes: number; max_image_bytes: number; image_types: string[]; platform_brand_assets?: Record<string, number> };
  const brand = p.platform_brand_assets ?? {};
  const out: Issue[] = [];
  for (const f of files) {
    if (f.status === "removed") continue;
    const ext = (/\.([A-Za-z0-9]+)$/.exec(f.path)?.[1] ?? "").toLowerCase();
    const isImage = p.image_types.includes(ext);
    const binary = f.binary ?? BINARY_EXT.test(f.path);
    const brandCap = Object.hasOwn(brand, f.path) ? brand[f.path] : undefined;
    if (opts.platformBrand && brandCap !== undefined) {
      if ((f.bytes ?? 0) > brandCap) out.push(err(f.path, "size.brand-asset", `platform brand asset exceeds ${brandCap} bytes (ADR 0022)`));
      continue;
    }
    if (isImage) {
      if (!f.path.startsWith("explainer/")) out.push(err(f.path, "size.image-location", "images are allowed only for explainer modules (REQ-771)"));
      if ((f.bytes ?? 0) > p.max_image_bytes) out.push(err(f.path, "size.image", `image exceeds ${p.max_image_bytes} bytes`));
      continue;
    }
    if (binary) {
      out.push(err(f.path, "size.binary", "binary files are not allowed (REQ-771)"));
      continue;
    }
    const cap = f.path.startsWith("proofs/") ? p.max_proof_file_bytes : p.max_file_bytes;
    if ((f.bytes ?? 0) > cap) out.push(err(f.path, "size.file", `file exceeds ${cap} bytes (REQ-771)`));
  }
  return out;
}

export interface PrInput {
  branch: string;
  title: string;
  body?: string;
  commits: CommitInput[];
  files: PrFile[];
  form?: PrForm;
  /** The task's kind for `t/` branches (looked up from tasks/), or the review lease kind for `r/` branches. */
  taskKind?: TaskKind;
  leaseFreeGraphCuration?: boolean;
  /**
   * The file list does not cover every changed file (GitHub lists at most 3000). Unchecked files could be anything,
   * so the PR fails and is treated as a platform PR: only a maintainer can take it.
   */
  filesIncomplete?: boolean;
}

export interface PrCheckResult {
  issues: Issue[];
  branch?: BranchInfo;
  paths: PathClassification;
  /** Needs human maintainer approval and must not be merged by automation (REQ-753). */
  platform: boolean;
  /** Needs maintainer OR 2 independent T3 approvals inside shrincs-gate (REQ-755). */
  approvalGated: boolean;
}

/**
 * Protocol F4 / ADR 0018: every contributor PR body carries the ticked hard-rule box of the PR template ("No writes
 * outside the `shrincsnet` organisation"). Matches `- [x] No writes outside the `shrincsnet` organisation` with
 * either box letter case and with or without the code span.
 */
export const ORG_ONLY_TICK = /^[ \t]*[-*][ \t]+\[[xX]\][ \t]+No writes outside the `?shrincsnet`? organisation\b/m;

/** Branch kinds the tick applies to: everything an agent or contributor opens (not orchestrator or maintainer PRs). */
export function checkOrgOnlyTick(body: string | undefined, branch: BranchInfo | undefined): Issue[] {
  if (body === undefined || !branch || branch.kind === "orchestrator" || branch.kind === "maintainer") return [];
  if (ORG_ONLY_TICK.test(body)) return [];
  return [err("PR body", "pr.org-only-tick", "tick the hard-rule box \"No writes outside the `shrincsnet` organisation\" (protocol F4)")];
}

/** All PR-level hygiene checks in one call. Content/schema checks run separately on the merged tree (validate.ts). */
export function checkPr(input: PrInput, policy: Policy): PrCheckResult {
  const issues: Issue[] = [];
  const branch = parseBranch(input.branch);
  issues.push(...checkPrNaming(input.branch, input.title, input.form, { taskKind: input.taskKind }));
  issues.push(...checkCommits(input.commits, branch, { leaseFreeGraphCuration: input.leaseFreeGraphCuration }));
  const orgs = policy.contentLint.upstream_orgs;
  issues.push(...lintNotifications(input.title, "PR title", orgs));
  if (input.body) issues.push(...lintNotifications(input.body, "PR body", orgs));
  issues.push(...checkOrgOnlyTick(input.body, branch));
  input.commits.forEach((c, i) => issues.push(...lintNotifications(c.message, `commit ${c.sha ?? i + 1}`, orgs)));
  const files = withRenameSources(input.files);
  if (input.filesIncomplete) issues.push(err("files", "paths.incomplete", "the PR changes more files than could be listed; split it"));
  issues.push(...checkTreeEntries(files));
  const paths = classifyPaths(files, policy);
  issues.push(...checkFileSizes(files, policy, { platformBrand: branch?.kind === "maintainer" && paths.platform.length > 0 }));
  const kind = branch && pathKind(branch, input.taskKind);
  if (kind) issues.push(...checkPaths(kind, files, policy, { finding: branch?.finding, review: branch?.review }));
  else if (branch && (branch.kind === "deliverable" || branch.kind === "finding" || branch.kind === "review") && !input.taskKind) {
    issues.push(err("files", "paths.kind", "task kind unknown; cannot apply path rules"));
  }
  return {
    issues,
    branch,
    paths,
    platform: paths.platform.length > 0 || branch?.kind === "maintainer" || input.filesIncomplete === true,
    approvalGated: paths.approvalGated.length > 0 || branch?.kind === "orchestrator",
  };
}

function pathKind(b: BranchInfo, taskKind?: TaskKind): string | undefined {
  switch (b.kind) {
    case "withdrawal":
      return "withdrawal";
    case "amendment":
      return "amendment";
    case "proposal":
      return "proposal";
    case "deliverable":
    case "finding":
    case "review":
      return taskKind;
    default:
      return undefined; // orchestrator and maintainer PRs are approval-gated instead of path-restricted
  }
}
