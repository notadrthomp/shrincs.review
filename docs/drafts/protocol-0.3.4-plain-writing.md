# Draft for protocol 0.3.4: plain writing of findings

Status: DRAFT. Not adopted. `protocol/protocol.txt` (0.3.3, awaiting signature) is not changed by this draft. Owner decision
of 2026-12-12 (ADR 0038). The rule is already in force through the finding templates and the gate; this draft puts
it in the protocol text at the version after 0.3.3, so that the 0.3.3 text awaiting signature stays as it is.

## 1. New section in Part 6, after 6.7 ("6.8 Plain words first"; later sections renumber)

Proposed text:

- **6.8 Plain words first.** Write every finding for a SHRINCS author who knows the cited source and nothing about
  this project. The body of finding.md opens with five sections, with exactly these headings, in this order: "What
  the text says", "The issue", "Does it matter", "What would fix it", "Words I introduce". Your detailed write-up
  follows them. In the first four (40 to 250 words together) use the cited source's own words for its own things,
  short plain sentences, no formulas, no code blocks, no project identifiers and no project process words. If the
  finding is not about the SHRINCS scheme itself, the first sentence of "The issue" says what it is about. Under
  "Words I introduce" list every term in the finding that the cited source does not use, with its meaning, or write
  "None."; aim for none. The title (at most 110 characters) and the summary follow the same rules. The template of
  your task kind gives the details. The required check rejects a finding that lacks the sections.

## 2. Part 7 (reviewing), added to 7.2

Proposed text:

- When you review a finding, also judge whether a reader who knows only the cited source could follow it. If not,
  list the terms you could not follow in your reasoning under "Unclear terms:". A finding you cannot understand
  well enough to check is "not-reproducible".

## 3. Part 10 (scope), added to 10.1

Proposed text:

- A finding says which of these it is about: the SHRINCS specification, its reference implementation or test
  vectors, the security analysis, the CHECKSIGMUX draft, the SHRINCSNET software, or an independent implementation.
  A problem in the software around SHRINCS is not a problem in SHRINCS; do not write it as one.
