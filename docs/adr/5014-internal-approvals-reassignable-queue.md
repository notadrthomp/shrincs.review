# 5014 — Queue snapshot, approver involvement, reassignable leases, sweeper lease release

Status: PROPOSED
Date: 2026-12-10
Spec references: 01 §2.2 REQ-203, §5.9 REQ-593, §6.2, §7.5, §7.6 REQ-755, §8.4, REQ-813, REQ-554; 03 §2.3 A (abuse limits)

## Context
03 §2.3 A names a "static 15s-cached `/api/v1/queue` snapshot" but neither document defines its shape. `hygiene`
needs approver tiers and REQ-813 "uninvolved" status to enforce REQ-755 (until now it failed closed for every
non-maintainer, ADR 5025). The orchestrator's lease steward (§8.4) needs the expired/released slots not yet
returned to the queue. The sweeper closes stale PRs with `lease_release: "time-exhausted"` (§7.5), which the API ignored.

## Decision
- **`GET /api/v1/queue`** (public, 15 s cache, public read rate limit):
  `{generated_at, mode, open_tasks, open_slots, active_leases, kinds: [{kind, open_tasks, open_slots, unbounded_tasks}]}`.
  A task counts when its live state is `open` and `available_at <= now`; unbounded tasks are counted separately.
- **`POST /internal/approvals/involvement`** (internal HMAC over the body, read-only so no delivery dedupe):
  request `{pr, author, approvers: [1..50 ids], co_authors?: [ids]}`; response
  `{pr, authors, approvers: [{user_id, known, tier, maintainer, involved, reasons[]}]}`. `tier` is the effective
  tier (badge holders and maintainers rank T3). Authors = `author` + `co_authors` + the PR author the API recorded.
  An approver is involved when any of these reasons applies: `author` (REQ-203), `lease-holder` (holds or held a
  lease linked to the PR), (`shared-employer-or-funder` removed by ADR 0019), `conflicts-register` (REQ-204, which
  includes implementers, ADR 0025), `flagged-cluster` with an author, `suspended`.
  `reviewed-author-twice-in-30d` (one-way ring rule, REQ-593) is always listed in `reasons`, but it follows the
  per-author cap `quorum.independence.reviewed_author_per_30d` (ADR 0032 decision 1): while the cap is off (0) it is
  information only and does not set `involved`; with the cap on it sets `involved` for an approver who reviewed at
  least that many distinct subjects by one of the PR's authors in 30 days.
  Unknown people are `T0`, not involved (they can never count). The gate still decides what counts (2 uninvolved
  T3 or a maintainer; 2 uninvolved T2 or above while `launch_open_tiers` is on, ADR 0032 amendment of 2026-12-12);
  maintainer status is reported but does not clear involvement.
- **`GET /internal/leases/reassignable?after=<lease id>&limit=1..500`** (HMAC over the empty body; default 100):
  runs the expiry sweep first, then returns `{leases: [{id, task, slot, kind, state, reassigned:false,
  release_reason, ended_at}], next_after}` for leases in `expired`/`released` with no `reassigned_at`, ordered by
  ID. `next_after` is null on the last page. Reassigning still goes through `POST /api/v1/admin/leases/:id/reassign`.
- **`pr.closed` with `lease_release`**: the code must be a `policy/leases` release reason (else `invalid-input`).
  The lease is `ev.lease`, else the PR's recorded lease, else the newest linked submission. An active lease is
  released with that code (audit `lease.release`, actor `internal:webhook`, data includes `pr` and the close
  `reason`); otherwise a no-op reported as `{released: false, reason}`. The REQ-216 cooldown is not applied to
  automatic releases.

## Consequences
- `TaskApiClient` gains `approverInvolvement`, `reassignableLeases` and `allReassignableLeases`; the hygiene and
  orchestrator adapters can now replace their fail-closed / not-wired stubs.
- Co-authorship beyond the API's records relies on `hygiene` passing `Co-authored-by` IDs in `co_authors`.
