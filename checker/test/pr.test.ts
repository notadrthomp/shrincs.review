import { describe, expect, it } from "vitest";
import { readFileSync, statSync } from "node:fs";
import { matchGlob } from "../src/glob.ts";
import { ORG_ONLY_TICK, checkCommits, checkFileSizes, checkOrgOnlyTick, checkPaths, checkPr, checkPrNaming, checkTreeEntries, classifyPaths, isPlatformPath, parseBranch, parseTrailers, withRenameSources } from "../src/pr.ts";
import { policy } from "./fixtures.ts";

const msg = (task = "TASK-000001", extra = "") =>
  `FND-000001 sec: claim\n\nBody text.\n\nAgent: claude-code/claude-opus-5-5\nTask: ${task}\nSigned-off-by: A Person <a@example.org>${extra}`;
const rules = (xs: { rule: string }[]) => xs.map((x) => x.rule);

describe("glob", () => {
  it("matches ** and * per segment", () => {
    expect(matchGlob("findings/FND-000001/evidence/a/b.txt", "findings/FND-*/evidence/**")).toBe(true);
    expect(matchGlob("findings/FND-000001/x/finding.md", "findings/FND-*/finding.md")).toBe(false);
    expect(matchGlob("graph/concepts/CON-a.md", "graph/**")).toBe(true);
  });
});

describe("branches and trailers (REQ-541, §7.2)", () => {
  it("parses every branch row", () => {
    expect(parseBranch("t/TASK-000001/12/FND-000003")).toEqual({ kind: "finding", task: "TASK-000001", lease: "LSE-000012", finding: "FND-000003" });
    expect(parseBranch("t/TASK-000001/LSE-000012")?.kind).toBe("deliverable");
    expect(parseBranch("r/REV-000004")?.review).toBe("REV-000004");
    expect(parseBranch("w/FND-000003")?.kind).toBe("withdrawal");
    expect(parseBranch("a/FND-000003")?.kind).toBe("amendment");
    expect(parseBranch("p/split-task")?.kind).toBe("proposal");
    expect(parseBranch("orchestrator/run-7/2")?.run).toBe("run-7");
    expect(parseBranch("m/fix-site")?.kind).toBe("maintainer");
    expect(parseBranch("main")).toBeUndefined();
  });
  it("parses trailer blocks only at the end", () => {
    expect(parseTrailers(msg())?.get("task")).toEqual(["TASK-000001"]);
    expect(parseTrailers("subject\n\nAgent: x/y\nnot a trailer")).toBeUndefined();
  });
  it("requires one commit with Agent, Task and Signed-off-by", () => {
    const b = parseBranch("t/TASK-000001/12/FND-000003");
    expect(checkCommits([{ message: msg() }], b)).toEqual([]);
    expect(rules(checkCommits([{ message: msg() }, { message: msg() }], b))).toEqual(["pr.commit-count"]);
    expect(rules(checkCommits([{ message: "subject only" }], b))).toEqual(["pr.trailers"]);
    expect(rules(checkCommits([{ message: msg("TASK-000002") }], b))).toEqual(["pr.trailer-task"]);
    expect(rules(checkCommits([{ message: "s\n\nAgent: noslash\nTask: none\nSigned-off-by: x" }]))).toEqual(["pr.trailer-agent", "pr.trailer-dco"]);
  });
  it("the Agent trailer is <tool>/<model>; names may contain spaces (issue 754)", () => {
    const agent = (v: string) => rules(checkCommits([{ message: `s\n\nAgent: ${v}\nTask: none\nSigned-off-by: A <a@b.c>` }]));
    for (const ok of ["claude-code/claude-opus-5-5", "Grok Bot/Grok Bot", "test-agent/acme/model-1", "none/none", "a/b"]) expect(agent(ok), ok).toEqual([]);
    for (const bad of ["noslash", "/model", "tool/", "tool/ model", "tool /model", ""]) expect(agent(bad), bad).toEqual(["pr.trailer-agent"]);
  });
  it("lease-free branches use Task: none", () => {
    expect(rules(checkCommits([{ message: msg("TASK-000001") }], parseBranch("r/REV-000004")))).toEqual(["pr.trailer-task"]);
    expect(checkCommits([{ message: msg("none") }], parseBranch("r/REV-000004"))).toEqual([]);
  });
});

describe("branch / title / form agreement (REQ-711)", () => {
  it("accepts matching names", () => {
    expect(checkPrNaming("t/TASK-000001/12/FND-000003", "FND-000003 sec: a claim", { task: "TASK-000001", lease: "LSE-000012", finding: "FND-000003" })).toEqual([]);
    expect(checkPrNaming("t/TASK-000001/12", "TASK-000001 area-review: coverage note", {}, { taskKind: "area-review" })).toEqual([]);
    expect(checkPrNaming("r/REV-000004", "REV-000004 review of FND-000003: duplicate-of FND-000001", { subject: "FND-000003" })).toEqual([]);
    expect(checkPrNaming("w/FND-000003", "FND-000003 withdraw: wrong-assumption")).toEqual([]);
  });
  it("rejects disagreements and bad formats", () => {
    expect(rules(checkPrNaming("t/TASK-000001/12/FND-000003", "FND-000004 sec: a claim"))).toEqual(["pr.id-mismatch"]);
    expect(rules(checkPrNaming("t/TASK-000001/12/FND-000003", "FND-000003 sec: a claim", { task: "TASK-000009" }))).toEqual(["pr.id-mismatch"]);
    expect(rules(checkPrNaming("t/TASK-000001/12/FND-000003", "FND-000003 sec: a claim", { lease: "LSE-000013" }))).toEqual(["pr.id-mismatch"]);
    // The form's lease in any of the forms the API accepts (12, LSE-12, LSE-000012) names the branch's lease.
    for (const lease of ["12", "LSE-12", "LSE-000012"]) expect(checkPrNaming("t/TASK-000001/12/FND-000003", "FND-000003 sec: a claim", { lease }), lease).toEqual([]);
    expect(rules(checkPrNaming("t/TASK-000001/12/FND-000003", "FND-000003 sec: a claim", { lease: "LSE-13" }))).toEqual(["pr.id-mismatch"]);
    expect(rules(checkPrNaming("t/TASK-000001/12/FND-000003", `FND-000003 sec: ${"x".repeat(71)}`))).toEqual(["pr.title"]);
    expect(rules(checkPrNaming("t/TASK-000001/12", "TASK-000001 area-review: x", {}, { taskKind: "triage" }))).toEqual(["pr.title"]);
    expect(rules(checkPrNaming("r/REV-000004", "REV-000004 review of FND-000003: great"))).toEqual(["pr.title"]);
    expect(rules(checkPrNaming("feature/x", "anything"))).toEqual(["pr.branch"]);
  });
});

describe("path rules (REQ-563) and platform paths (REQ-701/753)", () => {
  it("restricts files by kind and narrows to the PR's own IDs", () => {
    const files = [{ path: "findings/FND-000003/finding.md" }, { path: "findings/FND-000003/evidence/run.py" }];
    expect(checkPaths("area-review", files, policy, { finding: "FND-000003" })).toEqual([]);
    expect(rules(checkPaths("area-review", [{ path: "findings/FND-000004/finding.md" }], policy, { finding: "FND-000003" }))).toEqual(["paths.not-allowed"]);
    expect(rules(checkPaths("finding-review", [{ path: "policy/quorum.yaml" }], policy))).toEqual(["paths.not-allowed"]);
    expect(rules(checkPaths("withdrawal", [{ path: "findings/FND-000003/withdrawal.md", status: "removed" }], policy))).toEqual(["paths.deletion"]);
    expect(rules(checkPaths("nope", [], policy))).toEqual(["paths.kind"]);
  });
  it("detects platform and approval-gated paths", () => {
    expect(isPlatformPath("README.md", policy)).toBe(true);
    expect(isPlatformPath("checker/src/cli.ts", policy)).toBe(true);
    expect(isPlatformPath("proofs/lean/lakefile.toml", policy)).toBe(true);
    expect(isPlatformPath("graph/concepts/CON-a.md", policy)).toBe(false);
    const c = classifyPaths([{ path: "tasks/TASK-000001.md" }, { path: "baseline/R0/PIN-R0-bip.md" }, { path: "graph/x.md" }], policy);
    expect(c).toEqual({ platform: ["baseline/R0/PIN-R0-bip.md"], approvalGated: ["tasks/TASK-000001.md", "baseline/R0/PIN-R0-bip.md"], content: ["graph/x.md"] });
  });
});

describe("renames, tree entries and cut-short file lists", () => {
  const base = { branch: "t/TASK-000001/12/FND-000003", title: "FND-000003 sec: a claim", commits: [{ message: msg() }], taskKind: "area-review" as const };

  it.each(["scripts/check-all.sh", "scripts/test/workflows.test.ts", "tests/e2e/site.spec.ts"])("gates a record PR that also changes %s as platform", (path) => {
    const files = [{ path: "findings/FND-000003/finding.md", bytes: 100 }, { path, bytes: 10 }];
    const result = checkPr({ ...base, files }, policy);
    expect(result.platform).toBe(true);
    expect(rules(result.issues)).toContain("paths.not-allowed");
  });

  it("adds a removal for each rename's old path", () => {
    expect(withRenameSources([{ path: "a/new.md", status: "renamed", previous: "b/old.md" }, { path: "c.md" }])).toEqual([
      { path: "a/new.md", status: "renamed", previous: "b/old.md" },
      { path: "b/old.md", status: "removed" },
      { path: "c.md" },
    ]);
  });

  it("treats a rename out of a platform path as touching that path", () => {
    const r = checkPr({ ...base, files: [{ path: "findings/FND-000003/evidence/x.md", status: "renamed", previous: "checker/src/cli.ts", bytes: 10 }] }, policy);
    expect(r.platform).toBe(true);
    expect(rules(r.issues)).toEqual(["paths.not-allowed"]);
  });

  it("refuses renaming a record file away", () => {
    const r = checkPr({ ...base, files: [{ path: "findings/FND-000003/evidence/x.md", status: "renamed", previous: "findings/FND-000003/finding.md", bytes: 10 }] }, policy);
    expect(r.platform).toBe(false);
    expect(rules(r.issues)).toEqual(["paths.deletion"]);
  });

  it("refuses symlinks and paths the head tree cannot show as a regular file", () => {
    expect(rules(checkTreeEntries([{ path: "a.md", tree: "special" }, { path: "b", tree: "missing" }, { path: "c.md", tree: "missing", status: "removed" }, { path: "d.md" }]))).toEqual(["paths.special", "paths.unreadable"]);
  });

  it("fails and gates a PR whose file list was cut short", () => {
    const r = checkPr({ ...base, files: [{ path: "findings/FND-000003/finding.md", bytes: 10 }], filesIncomplete: true }, policy);
    expect(rules(r.issues)).toEqual(["paths.incomplete"]);
    expect(r.platform).toBe(true);
  });
});

describe("file sizes (REQ-771)", () => {
  it("caps text, proof and image files", () => {
    expect(checkFileSizes([{ path: "graph/a.md", bytes: 1000 }, { path: "proofs/lean/review/A.lean", bytes: 500_000 }], policy)).toEqual([]);
    expect(rules(checkFileSizes([{ path: "graph/a.md", bytes: 300_000 }], policy))).toEqual(["size.file"]);
    expect(rules(checkFileSizes([{ path: "proofs/lean/review/A.lean", bytes: 2_000_000 }], policy))).toEqual(["size.file"]);
    expect(rules(checkFileSizes([{ path: "explainer/modules/img.png", bytes: 300_000 }], policy))).toEqual(["size.image"]);
    expect(rules(checkFileSizes([{ path: "graph/img.png", bytes: 10 }], policy))).toEqual(["size.image-location"]);
    expect(rules(checkFileSizes([{ path: "findings/FND-000001/evidence/x.olean", bytes: 10 }], policy))).toEqual(["size.binary"]);
  });
});

describe("platform brand assets (ADR 0022)", () => {
  const caps = (policy.paths as unknown as { platform_brand_assets: Record<string, number> }).platform_brand_assets;
  const real = (path: string) => ({ path, bytes: statSync(path).size });

  it("lists exactly the generated assets in site/brand/SHA256SUMS, each under its cap", () => {
    const listed = readFileSync("site/brand/SHA256SUMS", "utf8").trim().split("\n").map((l) => l.split(/\s+/)[1]).sort();
    expect(Object.keys(caps).sort()).toEqual(listed);
    for (const [p, cap] of Object.entries(caps)) {
      expect(cap).toBeGreaterThan(0);
      expect(cap).toBeLessThanOrEqual(100 * 1024);
      expect(statSync(p).size).toBeLessThanOrEqual(cap);
    }
  });

  it("allows them in a platform PR from an m/ branch, bounded by size", () => {
    const files = Object.keys(caps).map(real);
    const pr = (branch: string, fs: { path: string; bytes: number }[]) =>
      checkPr({ branch, title: "site: brand", commits: [{ message: msg("none") }], files: fs }, policy);
    expect(pr("m/site", files).issues).toEqual([]);
    expect(rules(pr("m/site", [{ path: "site/public/og.png", bytes: caps["site/public/og.png"]! + 1 }]).issues)).toEqual(["size.brand-asset"]);
    // Not on the list: the contributor rule still applies, also on an m/ branch.
    expect(rules(pr("m/site", [{ path: "site/public/other.png", bytes: 10 }]).issues)).toEqual(["size.image-location"]);
    expect(rules(pr("m/site", [{ path: "site/public/og.png.svg", bytes: 10 }]).issues)).toEqual(["size.image-location"]);
  });

  it("keeps the contributor rule for every other PR and for the bare size check", () => {
    expect(rules(checkFileSizes([real("site/public/og.png")], policy))).toEqual(["size.image-location"]);
    const c = checkPr(
      { branch: "t/TASK-000001/12/FND-000003", title: "FND-000003 sec: a claim", commits: [{ message: msg() }], files: [real("site/public/favicon.svg")], taskKind: "area-review" },
      policy,
    );
    expect(rules(c.issues)).toContain("size.image-location");
    expect(rules(c.issues)).toContain("paths.not-allowed");
    const o = checkPr({ branch: "w/FND-000003", title: "FND-000003 withdraw", commits: [{ message: msg() }], files: [real("site/public/og.png")] }, policy);
    expect(rules(o.issues)).toContain("size.image-location");
  });
});

describe("checkPr", () => {
  it("combines checks and reports gating", () => {
    const r = checkPr(
      {
        branch: "t/TASK-000001/12/FND-000003",
        title: "FND-000003 sec: a claim",
        body: "thanks @bob",
        commits: [{ message: msg() }],
        files: [{ path: "findings/FND-000003/finding.md", bytes: 100 }],
        taskKind: "area-review",
      },
      policy,
    );
    expect(rules(r.issues)).toEqual(["notify.mention", "pr.org-only-tick"]);
    expect(r.platform).toBe(false);
    const m = checkPr({ branch: "m/site", title: "site: x", commits: [{ message: msg("none") }], files: [{ path: "site/a.ts" }] }, policy);
    expect(m.issues).toEqual([]);
    expect(m.platform).toBe(true);
  });
});

describe("org-only tick (protocol F4, ADR 0018)", () => {
  const leased = { branch: "t/TASK-000001/12/FND-000003", title: "FND-000003 sec: a claim", commits: [{ message: msg() }], files: [{ path: "findings/FND-000003/finding.md", bytes: 100 }], taskKind: "area-review" as const };
  it("requires the ticked box on contributor PRs", () => {
    expect(rules(checkOrgOnlyTick("no box here", parseBranch(leased.branch)))).toEqual(["pr.org-only-tick"]);
    expect(rules(checkOrgOnlyTick("- [ ] No writes outside the `shrincsnet` organisation: ...", parseBranch(leased.branch)))).toEqual(["pr.org-only-tick"]);
    expect(checkOrgOnlyTick("- [x] No writes outside the `shrincsnet` organisation: ...", parseBranch(leased.branch))).toEqual([]);
    expect(checkOrgOnlyTick("  * [X] No writes outside the shrincsnet organisation", parseBranch(leased.branch))).toEqual([]);
    expect(checkPr({ ...leased, body: "- [x] No writes outside the `shrincsnet` organisation" }, policy).issues).toEqual([]);
  });
  it("does not apply to maintainer or orchestrator PRs", () => {
    expect(checkOrgOnlyTick("none", parseBranch("m/site"))).toEqual([]);
  });
  it("matches the box in the PR template", () => {
    const tpl = readFileSync(new URL("../../.github/pull_request_template.md", import.meta.url), "utf8");
    expect(ORG_ONLY_TICK.test(tpl.replace("- [ ] No writes", "- [x] No writes"))).toBe(true);
    expect(ORG_ONLY_TICK.test(tpl)).toBe(false);
  });
});
