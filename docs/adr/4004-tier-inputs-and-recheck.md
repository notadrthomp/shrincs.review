# 4004 — Tier inputs, contribution window and Recheck tier

Status: ACCEPTED (owner, 2026-12-10)
Date: 2026-12-10
Spec references: 01 §2.3, REQ-211, REQ-213, REQ-522; 03 §2.3 A (Sign-in); policy/tiers.yaml

## Context
- The entry bar counts contributions "over the prior 60–365 days"; 03 shows a query `from: <now-60d>`.
- Recheck tier "re-queries GitHub GraphQL", but the user's GitHub token was discarded at sign-in (REQ-522).
- "Accepted outputs", "reversed verdict" and "matched reviews" need concrete sources.
- Badge holders and maintainers get "as T3" limits.

## Options considered
For the window: last 60 days; last 365 days; a configurable range. For recheck: start a new device flow;
query public data by login with the sign-in App's own zero-permission credential.

## Decision
- Window: the last `window_days[1]` (365) days, counted per calendar month; ≥5 contributions in ≥2 months and
  account age ≥90 days. Inputs are stored and shown (`tier_inputs`).
- Recheck: `GitHubClient.fetchUser(login)` with the App's own credential (no user token), at most once per identity
  per UTC day (`rate-limited` with seconds until the next UTC day). The numeric ID must still match.
- T2/T3 from project records: accepted outputs = non-reversed positive ledger entries of acceptance events; reversal
  = a `reversal` ledger entry in 30 days; matched reviews, match rate and independence violations from
  `review_history` (fed by `review.result` internal events from the outcome engine).
- Overrides: latest of `governance/tier-overrides.yaml` and admin `tier-override` control wins. **Superseded by ADR
  0019:** both are gone; `governance/exceptions.yaml` (with a required expiry) is the one source.
- Badge holders and maintainers rank as T3 for eligibility and use the `E` / `M` limit rows.
- Amended 2026-12-12 (owner decision, ADR 0032 amendment): T3 is computed from the review inputs alone and no
  longer needs T2. The ledger event `object-review-matched` is not an acceptance event.
- Probation (T1): points < `points_below` or ≥3 refuted with <25% acceptance starts a 7-day pause of
  finding-producing kinds, lifted early by 4 matched reviews; it re-arms only after a new refutation.

## Consequences
Tier recomputes at sign-in, recheck, and every ledger post / review result.

## Amendment (2026-12-12, issue 403): the recheck credential is a brokered installation token
`POST /api/v1/auth/recheck-tier` always answered `unavailable` / `github-app-credential-unconfigured` in production:
the code read a fixed token from `GITHUB_APP_READ_TOKEN`, and no such secret existed for the host.

A sign-in App has no credential of its own that GitHub GraphQL accepts: the App JWT and the client ID and secret
are refused there. A fixed token would have to be a personal access token of some account: a new long-lived
secret on the host, tied to a person, with an expiry to track. 03 §2.1 principle 2 and §2.3 D keep long-lived
GitHub credentials off the host (the App keys stay in KMS and only brokers sign with them).

Decision: `fetchUser` uses a short-lived installation token of the bot App, taken from `broker-reporter`, which the
API host already may invoke for bug reports (ADR 0029 amendment, ADR 0034). The token is cached in memory until 5
minutes before it expires. The query (`user(login)` with `contributionsCollection`) reads public data only; the
token's `issues: write` scope on the content repository is not used by it, and the host gains no power it did not
have. `GITHUB_APP_READ_TOKEN` stays as an optional override (dev, emergency) and wins when set. A broker failure
answers `unavailable` / `github-app-credential-unavailable`. `ISSUE_FILER=0` does not turn the recheck off.

Not chosen: a Secrets Manager container for a fixed token (above); a new broker with scope `metadata: read` only
(one more Lambda, role and egress path for no change in what the host can reach; open to the owner if a narrower
token is wanted).

Consequences: no new secret, no IAM change and no infrastructure apply; the fix ships with an API release. Private
contributions count only when the account shows them on its profile, as for any reader other than the account
itself.

## Owner decision 2026-12-12
The entry bar is account age only: ≥90 days (`policy/tiers.yaml` `tiers-3`; details in ADR 0019, "Owner decision
2026-12-12"). The "≥5 contributions in ≥2 months" part of the decision above is no longer in force. The contribution
window is still queried and the counts are still stored and shown in `tier_inputs`, as information. A recompute
without fresh GitHub data (ledger post, import, exception sync) checks the stored inputs against the policy in force
and takes the account age from the stored GitHub creation date, so a policy change reaches people who are already
signed in.
