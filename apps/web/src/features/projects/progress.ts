import type { Project, Stage } from "@/lib/types"

/** Relative cost of each stage, used to turn stage progress into one bar. */
const WEIGHTS: Record<Stage["key"], number> = {
  ingest: 0.12,
  probe: 0.02,
  prepare_media: 0.08,
  transcribe: 0.34,
  analyze: 0.08,
  score: 0.2,
  reframe: 0.06,
  render: 0.1,
  thumbnails: 0.6,
  download: 0.7,
}

export function overallProgress(project: Project): number {
  if (project.status === "ready") return 1
  // Real backend: the job reports overall progress directly.
  if (project.job) return Math.min(1, Math.max(0, project.job.progress))
  if (!project.stages.length) return 0
  let total = 0
  for (const s of project.stages) {
    const w = WEIGHTS[s.key]
    total += s.state === "done" || s.state === "skipped" ? w : s.state === "running" || s.state === "failed" ? w * s.progress : 0
  }
  return Math.min(1, total)
}

export function currentStage(project: Project): Stage | undefined {
  return project.stages.find((s) => s.state === "running") ?? project.stages.find((s) => s.state === "failed")
}

export function runningStages(project: Project): Stage[] {
  return project.stages.filter((s) => s.state === "running")
}
