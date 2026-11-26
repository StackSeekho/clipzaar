# 09 — Daily Quota System

## 1. Why a quota in a local app?

ClipForge is free and local, so the quota is **not billing**. It does three jobs:

1. **Protect the machine.** It keeps the app from queueing 20 hours of video overnight and leaving the laptop hot, the disk full, and the battery dead.
2. **Keep things predictable.** The user sees what today's work costs (minutes processed, clips rendered).
3. **Prepare for growth.** If ClipForge ever adds a hosted or multi-user mode, metering, enforcement, and the UI already exist. Only the limits and who sets them change.

The local user can raise limits or set them to unlimited (`-1`) in Settings. Quotas are a guardrail, not a paywall.

## 2. Metrics

| Metric | Unit | Default daily limit | Charged when |
|--------|------|---------------------|--------------|
| `source_minutes` | minutes of source media analyzed (rounded up) | 240 | Reserved at project creation (from metadata/probe duration). Committed when `transcribe` succeeds. |
| `jobs_started` | projects started | 25 | Committed at project creation |
| `clips_rendered` | render jobs (each preset counts) | 60 | Reserved at render enqueue. Committed on success. A re-render with an identical `params_hash` is free. |
| `live_minutes` | minutes of live capture | 180 | Reserved in **10-minute blocks** while capturing. The unused part of the last block is released at stop. |

Storage is **not** a daily metric. It's an absolute cap handled by storage management ([11](11-storage-management.md)).

## 3. Day boundary

* `day = local_date(now, users.timezone)` as `YYYY-MM-DD`. The timezone defaults to the system timezone at first run and can be changed in Settings.
* Each ledger entry stores the `day` it was **reserved** on. A job that starts at 23:50 and finishes at 00:20 counts against the earlier day. No splitting, which is simpler and fair enough.
* The "reset" is implicit: today's usage is just a sum over today's `day` key. No cron job is needed.

## 4. Ledger model (reserve → commit | release)

The quota is a ledger of entries, not a counter. Each entry is `reserved`, `committed`, or `released`.

```
used_today(metric) = Σ amount WHERE user, metric, day=today, state IN ('reserved','committed')
```

```mermaid
sequenceDiagram
    participant S as Service (API)
    participant Q as QuotaService
    participant W as Worker

    S->>Q: reserve(metric, amount, job_id)
    Q->>Q: BEGIN IMMEDIATE; used + amount ≤ limit ?
    alt within limit
        Q-->>S: reservation_id (state=reserved)
        S->>S: enqueue job
    else exceeded
        Q-->>S: QuotaExceeded(metric, used, limit, resets_at)
        S-->>S: 429 QUOTA_EXCEEDED (no job created)
    end
    W->>Q: commit(job_id, actual_amount)   on success
    W->>Q: release(job_id)                 on failure / cancel
```

Rules:
* **Reserve and enqueue happen in the same transaction**, so a reservation never exists without its job, or the reverse.
* **Commit with the actual amount.** If the probed duration differs from the estimate from metadata, the committed amount is the real one. Commit may go over the limit by that difference. We never fail a finished job for quota.
* **Release** happens on `failed` (permanent) and `cancelled`. Retries keep the reservation.
* **Reconciler** (part of the worker's `system` reconcile pass, every 10 min and on startup): any `reserved` entry whose job is finished (`succeeded` without commit, `failed`, or `cancelled`) gets committed or released to match. This covers crashes between job completion and the ledger update.
* **Failed-but-processed work.** If `transcribe` succeeded but a later stage failed for good, `source_minutes` stays committed (the expensive work was done). Release happens only if the failure came **before** transcription finished.

## 5. Enforcement points

| Action | Check |
|--------|-------|
| `POST /projects` | `jobs_started` + `source_minutes` (estimate). For a YouTube source, the estimate comes from `sources/inspect` metadata. Unknown duration → reserve `max_source_hours·60` and settle at probe. |
| `POST /clips/{id}/render` and auto-render fan-out | `clips_rendered`. Auto-render clips that would go over the limit are **skipped** with a notice, and the project still becomes `ready`. |
| Live capture | Before each 10-minute block. When the limit is hit: by default capture **stops gracefully** (finishes the current segment, keeps the recording, offers post-processing). Setting `live_quota_behavior`: `stop` or `continue_capture_only` (keeps recording but stops live analysis). |
| `POST /projects/{id}/retry` | No new reservation if the original is still held. Otherwise reserve again. |

The UI checks first with `GET /api/quota/today` to show usage on the source form ("This 95-minute video will use 95 of your remaining 140 minutes today"), but the server check is the authority.

## 6. API

* `GET /api/quota/today` → `{day, timezone, resets_at, metrics: {source_minutes: {limit, reserved, committed, remaining}, …}}`
* `GET /api/quota/policies` / `PUT /api/quota/policies` → limits per metric (`-1` = unlimited)
* Error envelope when exceeded: `429 {error: {code: "QUOTA_EXCEEDED", details: {metric, limit, used, requested, resets_at}, retryable: false}}`

## 7. Edge cases

* **Clock or timezone change.** Past entries keep their stored `day`, and only new entries use the new timezone. If the system clock jumps backward, entries can't be double-counted, because the sum is keyed by the stored `day`.
* **Concurrent reservations** (two tabs submitting at once). `BEGIN IMMEDIATE` serializes them, so the second one sees the first one's reservation.
* **Unlimited.** `limit = -1` skips the comparison but still records ledger entries, so usage history stays complete.
* **History.** Ledger rows older than 90 days are folded by GC into a `quota_daily_summary` view or table (later). They're small anyway.
