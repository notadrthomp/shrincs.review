// The plain-writing rule (owner decision 2026-12-12, ADR 0038). A SHRINCS author read the findings and could not
// parse them: finders coined their own vocabulary and wrote for this project, not for the people who have to act.
// From PLAIN_WRITING_FROM on, the body of every finding opens with five fixed sections written for a reader who
// knows the cited source and nothing about this project. This file parses those sections (the site shows them
// first) and holds the checks the gate can make mechanically. Whether the words are really the source's own is
// judged by reviewers and the automatic review; a program cannot.
import { err, flag, type Issue } from "./issues.ts";
import type { RepoContent } from "./model.ts";

/** Findings created on or after this day (their `created` field) must follow the rule. Earlier ones are exempt. */
export const PLAIN_WRITING_FROM = "2026-12-13";

/** The four reader sections, in order, then the list of introduced words. Headings are matched exactly (case-insensitive). */
export const PLAIN_SECTIONS = [
  { key: "says", heading: "What the text says" },
  { key: "issue", heading: "The issue" },
  { key: "matters", heading: "Does it matter" },
  { key: "fix", heading: "What would fix it" },
] as const;
export type PlainKey = (typeof PLAIN_SECTIONS)[number]["key"];
/** The fifth heading. A finder writes the first; a maintainer's reading note about someone else's finding the second. */
export const PLAIN_WORDS_HEADINGS = ["Words I introduce", "Words the finder uses"] as const;

export const PLAIN_MIN_WORDS = 40;
export const PLAIN_MAX_WORDS = 250;
export const PLAIN_TITLE_MAX = 110;

/** Project identifiers a reader outside the project cannot resolve. */
const PROJECT_ID = /\b(?:FND|SPC|COD|CON|PIN|PRF|TASK|LSE|REV|DEC|COV|LEAD|GRV|IMN|EXP)-[A-Za-z0-9][A-Za-z0-9-]*/g;

export interface PlainSections {
  /** The four reader sections, Markdown without their headings. */
  sections: Record<PlainKey, string>;
  /** The "Words ..." section, Markdown without its heading. */
  words: string;
  /** The body after the five sections. */
  rest: string;
}

const norm = (h: string) => h.trim().replace(/[?:.]+$/, "").replace(/\s+/g, " ").toLowerCase();

/**
 * The five opening sections of a body, or null when the body does not open with them. An optional single `# title`
 * line and blank lines may come first; then the five `## ` headings in order with nothing else between them.
 */
export function parsePlainSections(body: string): PlainSections | null {
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  const skipBlank = () => { while (i < lines.length && lines[i]!.trim() === "") i++; };
  skipBlank();
  if (i < lines.length && /^# (?!#)/.test(lines[i]!)) { i++; skipBlank(); }
  // Fenced code is opaque: a "## " line inside a fence is not a heading.
  const readSection = (): string => {
    const out: string[] = [];
    let fence: string | null = null;
    for (; i < lines.length; i++) {
      const ln = lines[i]!;
      const f = /^\s*(```+|~~~+)/.exec(ln)?.[1] ?? null;
      if (f) fence = fence === null ? f[0]! : f[0] === fence ? null : fence;
      else if (fence === null && /^#{1,2} /.test(ln)) break;
      out.push(ln);
    }
    return out.join("\n").trim();
  };
  const heading = (): string | null => {
    const m = /^## (.+)$/.exec(lines[i] ?? "");
    if (!m) return null;
    i++;
    return norm(m[1]!);
  };
  const sections = {} as Record<PlainKey, string>;
  for (const s of PLAIN_SECTIONS) {
    if (heading() !== norm(s.heading)) return null;
    sections[s.key] = readSection();
  }
  const h = heading();
  if (h === null || !PLAIN_WORDS_HEADINGS.some((w) => norm(w) === h)) return null;
  const words = readSection();
  return { sections, words, rest: lines.slice(i).join("\n").trim() };
}

/** Words of Markdown text: links count by their text, code spans and list markers do not add words of their own. */
export function plainWordCount(md: string): number {
  const text = md.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1").replace(/[`*_>#|]/g, " ");
  return text.split(/\s+/).filter((w) => /[A-Za-z0-9]/.test(w)).length;
}

const HEADINGS_TEXT = [...PLAIN_SECTIONS.map((s) => `"## ${s.heading}"`), `"## ${PLAIN_WORDS_HEADINGS[0]}"`].join(", ");

/** The mechanical checks on one finding's title and body. `created` is the record's `created` field. */
export function checkPlainWriting(path: string, created: string, title: string, body: string): Issue[] {
  if (!/^\d{4}-\d{2}-\d{2}/.test(created) || created.slice(0, 10) < PLAIN_WRITING_FROM) return [];
  const out: Issue[] = [];
  const how = "see \"Writing the finding: plain words first\" in your task template";
  const p = parsePlainSections(body);
  if (!p) {
    out.push(err(path, "finding.plain-sections", `the body must open with these five sections, with exactly these headings, in this order: ${HEADINGS_TEXT}; your detailed write-up follows them (${how})`));
  } else {
    const four = PLAIN_SECTIONS.map((s) => p.sections[s.key]);
    PLAIN_SECTIONS.forEach((s, n) => { if (four[n]!.trim() === "") out.push(err(path, "finding.plain-empty", `section "## ${s.heading}" is empty (${how})`)); });
    if (p.words.trim() === "") out.push(err(path, "finding.plain-empty", `section "## ${PLAIN_WORDS_HEADINGS[0]}" is empty: list every term the cited source does not use, with its meaning, or write "None." (${how})`));
    const n = four.reduce((a, t) => a + plainWordCount(t), 0);
    if (n < PLAIN_MIN_WORDS || n > PLAIN_MAX_WORDS) out.push(err(path, "finding.plain-length", `the first four sections have ${n} words together; write ${PLAIN_MIN_WORDS} to ${PLAIN_MAX_WORDS} (${how})`));
    const ids = [...new Set(four.join("\n").match(PROJECT_ID) ?? [])];
    if (ids.length > 0) out.push(err(path, "finding.plain-ids", `the first four sections name project identifiers (${ids.slice(0, 5).join(", ")}): a reader outside the project cannot resolve them; name the document, file and lines instead (${how})`));
    if (/```|~~~/.test(four.join("\n"))) out.push(err(path, "finding.plain-code", `the first four sections contain a code block: say it in words there and keep code for the write-up (${how})`));
  }
  if (title.length > PLAIN_TITLE_MAX) out.push(flag(path, "finding.title-long", `the title has ${title.length} characters; say what is wrong in at most ${PLAIN_TITLE_MAX} (${how})`));
  const tid = title.match(PROJECT_ID);
  if (tid) out.push(flag(path, "finding.title-id", `the title names a project identifier (${tid[0]}); name the document or code instead (${how})`));
  return out;
}

/** The plain-writing checks over every finding of a repository. */
export function checkPlainWritingAll(repo: RepoContent): Issue[] {
  return repo.findings.flatMap((b) => {
    const f = b.finding.data as { created?: unknown; title?: unknown };
    return checkPlainWriting(b.finding.path, String(f.created ?? ""), typeof f.title === "string" ? f.title : "", b.finding.body);
  });
}
