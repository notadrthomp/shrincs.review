# 0037 — Launch-phase limits

Status: ACCEPTED (owner decision 2026-12-12). A launch-phase setting: every value here can be tightened later by a
platform PR.
Date: 2026-12-12
Amends: ADR 0016 and ADR 0033 (follow-up limits), ADR 0032 (tier limits and promotion), `governance/criteria.md`.

## Context
Two days after launch the per-person limits were stopping ordinary work, not abuse. An audit on 2026-12-12 found that
the graph daily cap had left 167 of 265 accepted nodes unpaid, and that people were reaching the follow-up, lease
and open-PR limits while doing what the templates ask for. The owner (Rob1Ham) was shown a set of looser values,
approved them ("yes to all") and added: "i want you to make it even looser for now i want all but obvious malicious
activity to be allowed."

## Decision
Policy and governance files only. The values (old → new):

| File | Key | Old | New |
|---|---|---|---|
| `policy/rates.yaml` (`rates-6`) | `follow_ups.per_person_window` (per 7 days) | 10 | 200 |
| | `follow_ups.auto_tasks_per_person_per_day` | 3 | 25 |
| | `implementer_focus.auto_tasks_per_person_per_day` | 10 | 25 |
| | `questions_per_day` (advisory) | 10 | 100 |
| | `pushes_per_hour` (advisory) | 20 | 200 |
| `policy/tiers.yaml` (`tiers-4`) | `open_prs`, T1, T2, T3, E | 10 | 50 |
| | `open_prs`, M | 20 | 100 |
| | `leases`, T1, T2, T3, E | 6 | 12 |
| | `leases`, M | 10 | 20 |
| | `submissions_per_day`, T1, T2, T3, E (advisory) | 20 | 200 |
| | T2 `accepted_outputs` | 3 | 1 |
| | T2 `no_reversal_days` | 30 | 7 |
| | T3 `matched_reviews` | 10 | 5 |
| | T3 `distinct_days` | 2 | 1 |
| | `recheck_per_day` | 1 | 10 |
| `policy/points.yaml` (`points-2`) | `graph_daily_cap` (centipoints per person per UTC day) | 1000 | 5000 |
| | `pair_cap_per_30d` | 3 | 10 |
| `policy/leases.yaml` (`leases-4`) | `hoarding.expiries_per_7d` | 3 | 10 |
| | `hoarding.non_submitted_releases_per_7d` | 4 | 15 |
| | `hoarding.cannot_assess_per_24h` | 2 | 6 |
| | `hoarding.slot_penalty_days` | 7 | 2 |
| | `notes_per_lease` | 15 | 40 |
| `policy/throughput.yaml` (`throughput-2`) | `partner`: `open_prs`, `submissions_per_day`, `questions_per_day`, `pushes_per_hour` | 20, 40, 30, 60 | 100, 400, 300, 600 |

- **Advisory keys.** `submissions_per_day`, `questions_per_day` and `pushes_per_hour` are published and returned in
  each person's limits, but no code path counts anything against them. They are raised so the published numbers are
  not the tight ones, and marked advisory in the files.
- **Throughput profile [design choice].** The `partner` profile must stay at or above the defaults (rule
  `throughput.below-default`), so its four counts rise with them at the earlier ratio to the default. Nobody holds a
  profile today (`governance/throughput.yaml` is empty).
- **Maintainer criteria** (`governance/criteria.md`): tier T3 or the expert badge, with no waiting period (was T3 for
  60 days or the badge), and 20 matched reviews (was 50). No conflict and appointment by an existing maintainer with
  a public reason stay.
- **Badge path 2**: 15 matched non-duplicate reviews (was 25), including 3 on medium-or-higher findings (was 5). The
  "co-reviewed alongside an existing badge holder" clause applies only once at least 3 people hold the badge. Paths
  1, 3 and 4 are unchanged.
- **Badges by owner discretion (path 4)**, dated 2026-12-12, granted by Rob1Ham: `portlandhodl` (GitHub id 3104223)
  and `nhamilton1` (GitHub id 86306035), the two maintainers appointed the same day (`governance/badges.yaml`).
- **Unchanged**: `policy/quorum.yaml` (the evidence needed to accept a finding), auto-review spend caps, API request
  rate limits (reads and mutations per minute, sign-in limits, body sizes), `job_quota_per_day`, the content and
  mention lints, the conflict-of-interest rules, `entry_bar.account_age_days: 90`, T0 at zero, `follow_ups.per_pr: 3`,
  `ttl_hours`, the stuck-lease sweep, all point amounts (`points-3` later adds one new amount, see Consequences), and
  everything under `protocol/`.

## Consequences
- **Content sync (ADR 0031).** The Task API and `shrincs-gate` read `policy/` and `governance/` from main, so the
  values take effect within minutes of the merge, without a release. The loaders accept the new files
  (`api/test/launch-policy.test.ts` loads the repository policy; `bun run validate` passes).
- **Three keys are not read by the code yet.** They take effect only with an API release that reads them:
  `recheck_per_day` (the API refuses a second recheck in one UTC day, reason `recheck-tier-1-per-day`; /join/ prints
  the policy value, so until that release it states more than the API allows), T2 `no_reversal_days` (the tier input
  is `reversal_last_30d`, a fixed 30 days), and the `*_per_7d` names in `hoarding` (the API counts expiries and
  releases over `slot_penalty_days`, now 2 days, not over 7).
- **Points are recomputed, not rewritten.** On the next import `reconcileLedger` posts what the higher graph cap and
  pair cap now allow for work already accepted. Point amounts are unchanged.
- **Badges decide outcomes.** A badge holder counts as the required human reviewer on `high` and `critical` quorums.
  The quorum rule is unchanged; the project now has two badge holders where it had none.
- **Protocol.** `protocol/protocol.txt` (0.3.2) still states some old numbers, for example the follow-up limit in
  6.13 and the auto-task limit. Protocol 0.3.3 is being prepared separately and carries the new ones. Until it is
  signed, the API and the site are authoritative for these values.
- Tightening later is a platform PR that lowers the values; no task or record needs rewriting.
- **Code changes from the same decision.** "All but obvious malicious activity" also needed four changes in code,
  recorded as the dated amendment of ADR 0032: T3 is reached on the review requirements alone (with the values above,
  5 matched reviews on 1 distinct day at a match rate of 0.8), without T2; matched object reviews are paid
  (`policy/points.yaml` `points-3` adds `review_matched_object: 25`, the only point amount that changes; event
  `object-review-matched`, not an accepted output for tiers); over the open-PR limit (50 for T1, T2, T3 and E above)
  `shrincs-gate` fails with `limit-open-prs` but no longer closes the pull request; and while `launch_open_tiers` is
  true, two uninvolved approvals from T2 or above satisfy the approval rule for `tasks/`, `leads/` and `baseline/`
  (one maintainer approval still suffices). These need an API release and a `hygiene` Lambda release.
