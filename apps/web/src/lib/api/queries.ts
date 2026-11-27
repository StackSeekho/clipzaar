"use client"

import { useMutation, useQuery as useRQ, useQueryClient, type DefaultError, type QueryKey, type UseQueryOptions, type UseQueryResult } from "@tanstack/react-query"
import { useHydrated } from "@/components/common/client-gate"
import { toast } from "sonner"
import { api, type ApiError, type CreateProjectInput } from "./client"
import type { AppSettings, Clip, CreateRecordingInput, Job, LiveAIConfigInput, LiveClip, LiveClipStatus } from "@/lib/types"

export const qk = {
  all: ["clipforge"] as const,
  dashboard: () => [...qk.all, "dashboard"] as const,
  projects: () => [...qk.all, "projects"] as const,
  project: (id: string) => [...qk.all, "project", id] as const,
  projectEvents: (id: string) => [...qk.all, "project", id, "events"] as const,
  transcript: (id: string) => [...qk.all, "project", id, "transcript"] as const,
  clips: (projectId?: string) => [...qk.all, "clips", projectId ?? "all"] as const,
  clip: (id: string) => [...qk.all, "clip", id] as const,
  jobs: () => [...qk.all, "jobs"] as const,
  live: (id: string) => [...qk.all, "live", id] as const,
  usage: () => [...qk.all, "usage"] as const,
  storage: () => [...qk.all, "storage"] as const,
  health: () => [...qk.all, "health"] as const,
  settings: () => [...qk.all, "settings"] as const,
}

/**
 * useQuery that reports "pending" until hydration finishes. Data is only ever
 * fetched in the browser, so rendering cached data during hydration would not
 * match the server HTML (which always shows the loading state).
 */
function useQuery<TData, TKey extends QueryKey = QueryKey>(options: UseQueryOptions<TData, DefaultError, TData, TKey>): UseQueryResult<TData> {
  const hydrated = useHydrated()
  const q = useRQ(options)
  if (hydrated) return q
  return { ...q, data: undefined, error: null, isPending: true, isLoading: true, isError: false, isSuccess: false, status: "pending" } as UseQueryResult<TData>
}

/** Polling stands in for the SSE stream described in docs/07 §7. */
const LIVE_POLL = 1500

export function useDashboard() {
  return useQuery({ queryKey: qk.dashboard(), queryFn: api.dashboard, refetchInterval: 4000 })
}

export function useProjects() {
  return useQuery({ queryKey: qk.projects(), queryFn: api.listProjects, refetchInterval: 3000 })
}

export function useProject(id: string) {
  return useQuery({
    queryKey: qk.project(id),
    queryFn: () => api.getProject(id),
    refetchInterval: (q) => {
      const s = q.state.data?.status
      return s === "processing" || s === "queued" || s === "live" ? LIVE_POLL : false
    },
    retry: (count, err) => (err as ApiError).code !== "NOT_FOUND" && count < 2,
  })
}

export function useProjectEvents(id: string, active: boolean) {
  return useQuery({ queryKey: qk.projectEvents(id), queryFn: () => api.projectEvents(id), refetchInterval: active ? 2500 : false })
}

export function useTranscript(id: string) {
  return useQuery({ queryKey: qk.transcript(id), queryFn: () => api.projectTranscript(id), staleTime: Infinity })
}

export function useClips(projectId?: string) {
  return useQuery({
    queryKey: qk.clips(projectId),
    queryFn: () => api.listClips(projectId),
    refetchInterval: (q) => (q.state.data?.some((c) => c.status === "rendering") ? LIVE_POLL : 5000),
  })
}

export function useClip(id: string) {
  return useQuery({
    queryKey: qk.clip(id),
    queryFn: () => api.getClip(id),
    refetchInterval: (q) => (q.state.data?.status === "rendering" ? 800 : false),
    retry: (count, err) => (err as ApiError).code !== "NOT_FOUND" && count < 2,
  })
}

export function useJobs() {
  return useQuery({ queryKey: qk.jobs(), queryFn: api.listJobs, refetchInterval: LIVE_POLL })
}

export function useLiveFeed(id: string, enabled: boolean) {
  const transcript = useQuery({
    queryKey: [...qk.live(id), "transcript"],
    queryFn: () => api.liveTranscript(id),
    refetchInterval: enabled ? 2000 : false,
    enabled,
  })
  const suggestions = useQuery({
    queryKey: [...qk.live(id), "suggestions"],
    queryFn: () => api.liveSuggestions(id),
    refetchInterval: enabled ? 3000 : false,
    enabled,
  })
  return { transcript, suggestions }
}

export function useUsage() {
  return useQuery({ queryKey: qk.usage(), queryFn: api.usage, refetchInterval: 10_000 })
}

export function useStorage() {
  return useQuery({ queryKey: qk.storage(), queryFn: api.storage })
}

export function useHealth() {
  return useQuery({ queryKey: qk.health(), queryFn: api.health, refetchInterval: 30_000 })
}

export function useSettings() {
  return useQuery({ queryKey: qk.settings(), queryFn: api.getSettings })
}

/* ---------------------------------------------------------------- */
/* Mutations                                                         */
/* ---------------------------------------------------------------- */

function useInvalidateAll() {
  const qc = useQueryClient()
  return () => qc.invalidateQueries({ queryKey: qk.all })
}

function errorToast(err: unknown) {
  const e = err as ApiError
  toast.error(e.code === "QUOTA_EXCEEDED" ? "Daily limit reached" : "Something went wrong", { description: e.message })
}

export function useCreateProject() {
  const invalidate = useInvalidateAll()
  return useMutation({
    mutationFn: (input: CreateProjectInput) => api.createProject(input),
    onSuccess: (p) => {
      invalidate()
      toast.success("Project created", { description: `${p.name} is queued for processing.` })
    },
  })
}

export function useProjectActions(id: string) {
  const invalidate = useInvalidateAll()
  const opts = { onSuccess: invalidate, onError: errorToast }
  return {
    cancel: useMutation({ mutationFn: () => api.cancelProject(id), ...opts, onSuccess: () => { invalidate(); toast("Processing cancelled", { description: "Reserved quota was released." }) } }),
    retry: useMutation({ mutationFn: () => api.retryProject(id), ...opts, onSuccess: () => { invalidate(); toast.success("Retrying from the failed stage") } }),
    remove: useMutation({ mutationFn: () => api.deleteProject(id), ...opts, onSuccess: () => { invalidate(); toast("Project moved to trash", { description: "Files are removed after 24 hours." }) } }),
  }
}

export function useJobActions() {
  const invalidate = useInvalidateAll()
  return {
    cancel: useMutation({ mutationFn: (job: Job) => api.cancelJob(job), onSuccess: () => { invalidate(); toast("Job cancelled") }, onError: errorToast }),
    retry: useMutation({ mutationFn: (job: Job) => api.retryJob(job), onSuccess: () => { invalidate(); toast.success("Job re-queued") }, onError: errorToast }),
  }
}

export function useClipActions() {
  const invalidate = useInvalidateAll()
  return {
    update: useMutation({
      mutationFn: ({ id, patch }: { id: string; patch: Parameters<typeof api.updateClip>[1] }) => api.updateClip(id, patch),
      onSuccess: invalidate,
      onError: errorToast,
    }),
    render: useMutation({
      mutationFn: (clip: Clip) => api.renderClip(clip.id),
      onSuccess: (c) => {
        invalidate()
        toast.success("Render queued", { description: c.title })
      },
      onError: errorToast,
    }),
  }
}

export function useLiveActions(id: string) {
  const invalidate = useInvalidateAll()
  return {
    stop: useMutation({ mutationFn: () => api.stopLive(id), onSuccess: () => { invalidate(); toast("Live capture stopped", { description: "The recording is kept so you can process it in full." }) }, onError: errorToast }),
    mark: useMutation({
      mutationFn: (secondsBack: number) => api.markMoment(id, secondsBack),
      onSuccess: (c) => {
        invalidate()
        toast.success("Moment marked", { description: `${c.title} — saved to clips.` })
      },
      onError: errorToast,
    }),
    suggestion: useMutation({
      mutationFn: ({ sid, status }: { sid: string; status: "accepted" | "dismissed" }) => api.setSuggestion(id, sid, status),
      onSuccess: (_d, v) => {
        invalidate()
        if (v.status === "accepted") toast.success("Suggestion accepted", { description: "Rendering the clip from live segments." })
      },
      onError: errorToast,
    }),
  }
}

export function useSaveSettings() {
  const invalidate = useInvalidateAll()
  return useMutation({
    mutationFn: (s: AppSettings) => api.saveSettings(s),
    onSuccess: () => {
      invalidate()
      toast.success("Settings saved")
    },
    onError: errorToast,
  })
}

export function useRunGc() {
  const invalidate = useInvalidateAll()
  return useMutation({
    mutationFn: api.runGc,
    onSuccess: (r) => {
      invalidate()
      toast.success("Cleanup finished", { description: `Reclaimed ${(r.reclaimedBytes / 1024 ** 3).toFixed(1)} GB` })
    },
  })
}


// -- live recordings ----------------------------------------------------------------

const ACTIVE_RECORDING = ["queued", "connecting", "waiting", "recording", "reconnecting", "stopping", "finalizing"]

export function isRecordingActive(status?: string) {
  return !!status && ACTIVE_RECORDING.includes(status)
}

export function useRecordings() {
  return useQuery({
    queryKey: [...qk.all, "recordings"],
    queryFn: api.listRecordings,
    refetchInterval: (q) => (q.state.data?.some((r) => isRecordingActive(r.status)) ? 1500 : 5000),
  })
}

export function useRecording(id: string) {
  return useQuery({
    queryKey: [...qk.all, "recording", id],
    queryFn: () => api.getRecording(id),
    refetchInterval: (q) => (isRecordingActive(q.state.data?.status) || q.state.data?.projectStatus === "processing" || q.state.data?.projectStatus === "queued" ? 1000 : false),
    retry: (count, err) => (err as ApiError).code !== "NOT_FOUND" && count < 2,
  })
}

export function useRecordingEvents(id: string, active: boolean) {
  return useQuery({ queryKey: [...qk.all, "recording", id, "events"], queryFn: () => api.recordingEvents(id), refetchInterval: active ? 2000 : false })
}

export function useRecordingActions(id: string) {
  const invalidate = useInvalidateAll()
  return {
    stop: useMutation({ mutationFn: () => api.stopRecording(id), onSuccess: () => { invalidate(); toast("Stopping…", { description: "Finishing the current segment and saving the recording." }) }, onError: errorToast }),
    finalize: useMutation({ mutationFn: () => api.finalizeRecording(id), onSuccess: () => { invalidate(); toast("Finalizing again") }, onError: errorToast }),
    convert: useMutation({ mutationFn: (name?: string) => api.convertRecording(id, name), onSuccess: () => { invalidate(); toast.success("Project created", { description: "The recording is being processed." }) }, onError: errorToast }),
    remove: useMutation({ mutationFn: () => api.deleteRecording(id), onSuccess: () => { invalidate(); toast("Recording deleted") }, onError: errorToast }),
  }
}

export function useCreateRecording() {
  const invalidate = useInvalidateAll()
  return useMutation({ mutationFn: (input: CreateRecordingInput) => api.createRecording(input), onSuccess: () => invalidate() })
}


// -- live AI (Phase 4B) -----------------------------------------------------------------

const AI_RUNNING = ["starting", "listening", "transcribing", "analyzing", "catching_up"]

export function isAiRunning(status?: string) {
  return !!status && AI_RUNNING.includes(status)
}

export function useLiveAi(id: string, poll: boolean) {
  return useQuery({ queryKey: [...qk.all, "recording", id, "ai"], queryFn: () => api.liveAiState(id), refetchInterval: (q) => (poll || isAiRunning(q.state.data?.status) ? 2000 : false) })
}

export function useLiveTranscript(id: string, poll: boolean) {
  return useQuery({ queryKey: [...qk.all, "recording", id, "transcript"], queryFn: () => api.recordingTranscript(id), refetchInterval: poll ? 3000 : false })
}

export function useRecordingClips(id: string, poll: boolean) {
  return useQuery({
    queryKey: [...qk.all, "recording", id, "clips"],
    queryFn: () => api.recordingClips(id, true),
    refetchInterval: (q) => (poll || q.state.data?.some((c) => c.status === "rendering") ? 2000 : false),
  })
}

export function useLiveClips(status?: LiveClipStatus[], enabled = true) {
  return useQuery({
    queryKey: [...qk.all, "live-clips", status?.join(",") ?? "all"],
    queryFn: () => api.listLiveClips(status),
    enabled,
    refetchInterval: (q) => (q.state.data?.some((c: LiveClip) => c.status === "rendering") ? 2000 : 10000),
  })
}

export function useLiveAiActions(recordingId: string) {
  const invalidate = useInvalidateAll()
  return {
    update: useMutation({ mutationFn: (body: LiveAIConfigInput) => api.updateLiveAi(recordingId, body), onSuccess: () => invalidate(), onError: errorToast }),
    mark: useMutation({
      mutationFn: (body: { durationS: number; title?: string; render?: boolean }) => api.markRecordingMoment(recordingId, body),
      onSuccess: (c) => {
        invalidate()
        toast.success("Moment marked", { description: `${Math.round(c.durationMs / 1000)}s ending at the live edge${c.status === "rendering" ? " — rendering now" : ""}.` })
      },
      onError: errorToast,
    }),
  }
}

export function useLiveClipActions() {
  const invalidate = useInvalidateAll()
  return {
    render: useMutation({ mutationFn: (id: string) => api.renderLiveClip(id), onSuccess: () => { invalidate(); toast("Rendering clip", { description: "It renders in the background; you can keep working." }) }, onError: errorToast }),
    discard: useMutation({ mutationFn: (id: string) => api.discardLiveClip(id), onSuccess: () => invalidate(), onError: errorToast }),
    restore: useMutation({ mutationFn: (id: string) => api.restoreLiveClip(id), onSuccess: () => invalidate(), onError: errorToast }),
    update: useMutation({ mutationFn: (v: { id: string; title?: string; startMs?: number; endMs?: number; aspect?: string }) => api.updateLiveClip(v.id, v), onSuccess: () => invalidate(), onError: errorToast }),
    remove: useMutation({ mutationFn: (id: string) => api.deleteLiveClip(id), onSuccess: () => { invalidate(); toast("Clip deleted") }, onError: errorToast }),
  }
}
