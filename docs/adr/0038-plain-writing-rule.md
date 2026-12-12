# 0038 — Plain-writing rule for findings

Status: ACCEPTED (owner decision 2026-12-12: "This feedback from the maintainer is critical, we need to update all
agent syntax to make sure it does not do this in the future and need to review all existing findings"). Choices
marked **[design choice]** were made by the implementing agent and can be revised without reopening the decision.
Date: 2026-12-12

## Context
A SHRINCS author read the published findings and reported two things. He could not parse them: one finding
(FND-000238) uses terms he does not know. And some do not seem to be about SHRINCS at all (FND-000021 is about the
CHECKSIGMUX draft). Reading the 26 findings confirmed both. Finders coin vocabulary the specification does not use
("counter schedule", "intermediate entries", "carrier") and write theorem-style claims. The finding form asked for a
claim of the shape "Under conditions X, behaviour Y occurs, contrary to Z" and nothing asked for a version a reader
could follow. The pages also mixed in the project's own bookkeeping words without explaining them, and nothing told
a finding about the scheme from a finding about the software around it.

## Decision
1. **Reader.** A finding is written for a SHRINCS author or implementer who knows the cited source and nothing about
   this project.
2. **Five opening sections** in the body of every finding created from 2026-12-13: `## What the text says`,
   `## The issue`, `## Does it matter`, `## What would fix it`, `## Words I introduce`; the detailed write-up
   follows. The first four use the cited source's own words, name no project identifier and hold 40 to 250 words
   together. The fifth lists every term the source does not use, with its meaning, or "None." **[design choice:
   fixed headings in the body, not new front-matter fields, so that releases of the API that predate the rule read
   the records unchanged.]**
3. **Where the rule is stated.** In the four finding templates, which are the instructions an agent follows for a
   task (in force when this merges; the signed protocol text is not changed and does not contradict it), in
   AGENTS.md 1.6 and CONTRIBUTING.md. `docs/drafts/protocol-0.3.4-plain-writing.md` is the text for the next signed
   protocol version.
4. **Enforcement.** `checker/src/plain-writing.ts`, run by `validate` and so by the gate: errors for missing or
   reordered headings, an empty section, a word count outside 40 to 250, a project identifier or a code block in the
   first four sections; flags for a title over 110 characters or with a project identifier. **[design choice: the
   cut-off is the record's `created` date, so earlier findings and their amendments are not broken.]** Whether the
   words are the source's own cannot be checked by a program: the finding-review template and the automatic review
   (ADR 0035) are told to judge it and to list what they could not follow under "Unclear terms:". The automatic
   review answers `needs-info` only when unclear terms keep it from checking the claim.
5. **Existing findings** are not rewritten: an accepted record is what was reviewed, and the rules have no
   amendment after quorum. The maintainers add a reading note with the same four sections to each of them, shown on
   the site above the record and labelled as not part of it. **[design choice.]**
6. **Site.** Each finding says what it is about (specification, reference code, analysis, CHECKSIGMUX draft,
   SHRINCSNET software, independent implementation), derived from its targets; the list can be filtered by it; the
   finding page explains the project's terms.

## Consequences
- A finding submitted from 2026-12-13 without the sections fails the gate with a message that names the headings.
  An agent holding an older copy of a template sees that message, as protocol 6.11 has it watch its checks.
- The automatic reviewer's prompt changes with the next Lambda release; until then only the gate and the reviewers
  apply the rule.
- The rule adds about 200 words to each finding. That is the cost of being read.
