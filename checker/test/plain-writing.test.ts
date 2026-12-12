// The plain-writing rule (ADR 0038): parsing of the five opening sections and the gate's mechanical checks.
import { describe, expect, it } from "vitest";
import { PLAIN_WRITING_FROM, checkPlainWriting, parsePlainSections, plainWordCount } from "../src/plain-writing.ts";

const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");
const body = (o: Partial<Record<"says" | "issue" | "matters" | "fix" | "words" | "rest" | "h5", string>> = {}) => `# A title

## What the text says
${o.says ?? `SHRINCS.md, lines 339-346, gives an example. ${words(12)}`}

## The issue
${o.issue ?? words(20)}

## Does it matter
${o.matters ?? `Nothing is unsafe. ${words(8)}`}

## What would fix it
${o.fix ?? words(10)}

## ${o.h5 ?? "Words I introduce"}
${o.words ?? "None."}

${o.rest ?? "## Details\nThe long write-up, which may name SPC-budget and use `code`."}
`;
const rules = (created: string, title: string, b: string) => checkPlainWriting("findings/FND-000900/finding.md", created, title, b).map((i) => `${i.level}:${i.rule}`);
const ON = PLAIN_WRITING_FROM;

describe("parsePlainSections", () => {
  it("reads the five sections and the rest", () => {
    const p = parsePlainSections(body({ issue: "The example cannot be built.", words: "- \"run\": a group of leaves" }))!;
    expect(p.sections.issue).toBe("The example cannot be built.");
    expect(p.sections.matters).toContain("Nothing is unsafe.");
    expect(p.words).toBe("- \"run\": a group of leaves");
    expect(p.rest.startsWith("## Details")).toBe(true);
  });
  it("accepts the maintainers' fifth heading and a heading without the title line, in any letter case", () => {
    expect(parsePlainSections(body({ h5: "Words the finder uses" }))).not.toBeNull();
    expect(parsePlainSections(body().replace("# A title\n", "").replace("## The issue", "## the Issue"))).not.toBeNull();
  });
  it("refuses a missing, reordered or interrupted sequence", () => {
    expect(parsePlainSections("## Claim\nSomething.")).toBeNull();
    expect(parsePlainSections(body().replace("## The issue", "## Problem"))).toBeNull();
    expect(parsePlainSections(body().replace("## Does it matter", "## Extra\nx\n\n## Does it matter"))).toBeNull();
    expect(parsePlainSections(body({ h5: "Glossary" }))).toBeNull();
  });
  it("does not take a heading inside a code fence for a section", () => {
    const p = parsePlainSections(body({ fix: "Change it.\n\n```\n## Words I introduce\n```" }))!;
    expect(p.sections.fix).toContain("## Words I introduce");
    expect(p.words).toBe("None.");
  });
});

describe("plainWordCount", () => {
  it("counts link text once and ignores marks", () => {
    expect(plainWordCount("See [the rationale](https://example.org/a/b) at **line 343**.")).toBe(6);
  });
});

describe("checkPlainWriting", () => {
  it("leaves findings created before the rule alone", () => {
    expect(rules("2026-12-12", "T", "## Claim\nold style")).toEqual([]);
    expect(rules("", "T", "x")).toEqual([]);
  });
  it("passes a finding that follows the rule", () => {
    expect(rules(ON, "The doubling example needs a tree the shape rules do not allow", body())).toEqual([]);
  });
  it("rejects a body without the sections", () => {
    expect(rules(ON, "T", "## Claim\nUnder the condition that ...")).toEqual(["error:finding.plain-sections"]);
  });
  it("rejects empty sections, wrong length, project identifiers and code blocks in the first four", () => {
    expect(rules(ON, "T", body({ fix: "" }))).toContain("error:finding.plain-empty");
    expect(rules(ON, "T", body({ words: "" }))).toContain("error:finding.plain-empty");
    expect(rules(ON, "T", body({ says: "x", issue: "y", matters: "z", fix: "w" }))).toContain("error:finding.plain-length");
    expect(rules(ON, "T", body({ issue: words(260) }))).toContain("error:finding.plain-length");
    expect(rules(ON, "T", body({ issue: `SPC-fxmss-shapes is wrong. ${words(20)}` }))).toContain("error:finding.plain-ids");
    expect(rules(ON, "T", body({ issue: `${words(20)}\n\n\`\`\`\ncode\n\`\`\`` }))).toContain("error:finding.plain-code");
  });
  it("allows identifiers after the five sections, and flags the title", () => {
    expect(rules(ON, "T", body())).toEqual([]);
    expect(rules(ON, "x".repeat(111), body())).toEqual(["flag:finding.title-long"]);
    expect(rules(ON, "PIN-R1-bip says two things", body())).toEqual(["flag:finding.title-id"]);
  });
});
