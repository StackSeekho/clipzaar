# 07 — Job Processing Architecture

> **Phase 2 status:** implemented in `apps/api/src/clipforge/jobs/`. The status names are `queued → preparing → processing → completed | failed | cancelled` (instead of `running`/`succeeded`). The worker runs embedded in the API by default, or standalone with `clipforge worker`. Progress uses polling for now (SSE is still planned). Details: [phase-2-implementation.md](phase-2-implementation.md) §4–5.

## 1. Goals

* Long, CPU- and RAM-heavy work runs **outside** the API process.
* It survives crashes, restarts, and laptop sleep. No job is lost and none runs twice at the same time.
* Each stage can be retried. Work can be cancelled and progress can be seen.
* Resource-aware: never run two heavy models at once, and live capture comes first.
* Zero new infrastructure: **the queue is a SQLite table.**

## 2. Components

```mermaid
flowchart LR
    API[API / services] -- enqueue --> Q[(jobs table)]
    subgraph Worker process
      L[Claim loop] --> S1[slot: io ×2]
      L --> S2[slot: ffmpeg ×2]
      L --> S3[slot: ml ×1]
      L --> S4[slot: cv ×1]
      L --> S5[slot: live ×1]
      L --> S6[slot: system ×1]
      HB[Heartbeat thread]
      RQ[Reaper: requeue expired leases]
    end
    Q <-- claim/complete --> L
    HB -- extend leases --> Q
    S1 & S2 & S3 & S4 & S5 & S6 -- job_events --> E[(job_events)]
    E -- poll --> SSE[API SSE endpoints]
```

* **One worker process** in the MVP, with a thread pool split into **slots per resource class**. Heavy work runs in native code that releases the GIL (CTranslate2, OpenCV, onnx/tflite) or in subprocesses (ffmpeg, yt-dlp), so threads are enough.
* The design also allows **several worker processes** (e.g. a dedicated `ml` worker started with `--classes ml`), because claiming is atomic and lease-based.

### Resource classes and default concurrency (16 GB machine)

| Class | Jobs | Default slots | Why |
|-------|------|---------------|-----|
| `io` | ingest (download/move) | 2 | network/disk bound |
| `ffmpeg` | probe, prepare_media, render, export | 2 | videotoolbox sessions and CPU |
| `ml` | transcribe, score (LLM) | **1** | whisper and the LLM must not both be in memory and busy |
| `cv` | analyze, reframe | 1 | CPU heavy, moderate RAM |
| `live` | live_capture supervisor, live_analyze | 1 session | live gets priority (see below) |
| `system` | gc, reconcile | 1 | |

While a live session is `capturing`, the claim loop applies **live priority mode**: `ffmpeg` drops to 1 slot, and batch `ml` jobs are only claimed when the live analyzer has no pending window. Live latency beats batch throughput.

## 3. Job lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: claim (lease)
    running --> succeeded: handler ok
    running --> queued: retryable error (attempts < max) → run_after = now + backoff
    running --> failed: permanent error / attempts exhausted
    running --> cancelled: cancel_requested observed
    queued --> cancelled: cancel before claim
    running --> queued: lease expired (worker crash) → reaper
    failed --> queued: user retry (attempts reset)
    succeeded --> [*]
    failed --> [*]
    cancelled --> [*]
```

### Claim (atomic)

```sql
BEGIN IMMEDIATE;
UPDATE jobs
SET status='running', lease_owner=:worker_id, lease_expires_at=:now + :lease_ms,
    attempts = attempts + 1, started_at = COALESCE(started_at, :now), updated_at=:now
WHERE id = (
  SELECT id FROM jobs
  WHERE status='queued' AND resource_class=:cls AND run_after <= :now
    AND cancel_requested = 0
  ORDER BY priority DESC, created_at ASC
  LIMIT 1
)
RETURNING *;
COMMIT;
```

* `lease_ms` = 60 s. The heartbeat thread extends the lease for every running job every 15 s.
* A **reaper** runs every 30 s and on startup. It moves `running` jobs with `lease_expires_at < now` back to `queued` (if attempts remain) with `error_code=WORKER_LOST`. The partial outputs of those jobs are removed from `tmp/`.
* Idle polling: each free slot polls every 1 s, backing off to 3 s while idle. The API also touches a "wake" file (`tmp/worker.wake`) on enqueue; the worker watches its mtime to start sooner. This is optional, not required.

### Completion and chaining (one transaction)

The handler returns `StageResult(outputs, next_jobs)`. The worker then, in a single transaction:
1. saves outputs (asset rows, domain rows such as transcript or clips),
2. marks the job `succeeded` with `result_json`,
3. queues the next jobs from the pipeline plan, using `idempotency_key` so a duplicate insert is a no-op,
4. updates `projects.status/current_stage`,
5. adds a `status` event.

Because chaining happens in the same transaction as completion, there's no window where a stage has finished but the next one is lost.

### Join (transcribe ‖ analyze → score)

When `transcribe` or `analyze` succeeds, the chaining step checks `all_succeeded(project, ['transcribe','analyze'])`. Whichever finishes **second** queues `score`. The unique `idempotency_key` on `score` makes this race-safe.

### Fan-out (score → reframe×N → render×N)

`score` queues one `reframe` job per auto-render clip with `parent_job_id=score.id`. Each reframe chains into its own `render`. The project becomes `ready` when `score` succeeds. Rendering status is tracked per clip. Clips that are still rendering don't block the project.

## 4. Handler contract

```python
class JobHandler(Protocol):
    type: ClassVar[str]
    resource_class: ClassVar[str]
    max_attempts: ClassVar[int]           # e.g. ingest 4, transcribe 2, score 3, render 3
    timeout_s: ClassVar[int | None]       # soft timeout → JOB_TIMEOUT (retryable once)

    def run(self, job: Job, ctx: JobContext) -> StageResult: ...
```

`JobContext` provides:
* `ctx.progress(fraction, message)`, throttled to at most 2 writes per second,
* `ctx.check_cancelled()`, which raises `JobCancelled`. Called between units of work (segments, frames, candidates),
* `ctx.run_subprocess(args, timeout)`. Registers the child PID. On cancel or timeout it sends SIGTERM to the process group, then SIGKILL after 5 s,
* `ctx.workdir`, a job-scoped temporary directory under `tmp/{job_id}`, wiped when the job ends,
* `ctx.log`, a logger with the job bound to it.

**Handlers must be idempotent.** They write to temporary paths and move the result into place with an atomic rename at the end, and they can be re-run safely after a partial failure.

## 5. Retries & backoff

* Retryable errors (network, Ollama busy or restarting, `WORKER_LOST`, ffmpeg killed by the OS for memory) get `run_after = now + min(base · 2^(attempt-1), cap) ± 20% jitter`, with base 10 s and cap 10 min.
* Permanent errors (unsupported media, source unavailable, quota exceeded, invalid input) fail at once.
* `POST /projects/{id}/retry` re-queues the **failed stage** (with attempts reset). Finished stages are skipped thanks to the idempotency keys.

## 6. Cancellation

* `POST /projects/{id}/cancel` sets `cancel_requested=1` on every queued or running job of the project. Queued jobs move straight to `cancelled`. Running ones see the flag at the next `check_cancelled()`, or the heartbeat thread sees it, kills the registered subprocess group, and the handler raises `JobCancelled`.
* Quota reservations for cancelled jobs are **released** (see [09](09-daily-quota-system.md)).

## 7. Progress & SSE

* `job_events` is append-only, and its autoincrement `id` is the SSE event ID.
* `GET /api/projects/{id}/events`: an async generator that polls `SELECT … WHERE project_id=? AND id > ? ORDER BY id LIMIT 200` every 500 ms and sends `event: progress|stage|status|log`. It honors `Last-Event-ID` for replay after reconnect, sends a heartbeat comment every 15 s, and closes when the client disconnects.
* The frontend uses events to update cached queries; it doesn't refetch everything.

## 8. Process supervision

* Dev: `Procfile.dev` (run with `honcho`/`overmind`) runs `api`, `worker`, and `web`. `scripts/dev.sh` checks that Ollama is reachable and prints a fix hint if not.
* The worker handles SIGTERM gracefully: it stops claiming, waits up to 30 s for jobs that are close to finishing, and lets the rest expire (they're requeued on the next start).
* On startup the worker wipes `tmp/`, runs the reaper, and runs a reconcile pass: it finds projects whose latest stage succeeded but whose next stage is missing, and queues it (protection against bugs).
* **Sleep/wake**: leases expire while the Mac sleeps. On wake, the worker's heartbeat finds that its leases are stale and **re-claims its own jobs** if `lease_owner` still matches and nobody else has taken them. Otherwise the job is abandoned and the reaper retries it.
* Later: a launchd agent (or a menu-bar launcher) to start everything at login. Not in the MVP.

## 9. Why not Celery/RQ/Dramatiq?

They need Redis or RabbitMQ (another daemon to install and keep running on a user's laptop), give nothing we need at this scale, and split job state from business state, which loses single-transaction chaining. The `JobQueue` interface keeps a later move cheap if ClipForge is ever hosted.
