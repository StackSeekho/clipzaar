"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { useQueryClient } from "@tanstack/react-query"
import { toast } from "sonner"
import { AlertTriangle, CheckCircle2, CloudUpload, Copy, FileVideo, FolderUp, Loader2, RotateCcw, Sparkles, X, XCircle } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { ProgressBar } from "@/components/common/progress-bar"
import { api, ApiError } from "@/lib/api/client"
import { qk } from "@/lib/api/queries"
import { DEFAULT_CLIP_SETTINGS } from "@/lib/mock/db"
import { formatBytes, formatDuration } from "@/lib/format"
import type { ClipSettings, UploadResult } from "@/lib/types"
import { cn } from "@/lib/utils"
import { ClipSettingsPanel } from "./clip-settings-panel"
import { ImportLayout, QuotaEstimate, WhatHappensNext } from "./import-layout"

const ACCEPT = [".mp4", ".mov", ".m4v", ".mkv", ".webm", ".ts", ".mts", ".avi"]
const MAX_BYTES = 20 * 1024 ** 3
const MAX_FILES = 20
const CONCURRENCY = 2

type ItemState = "waiting" | "uploading" | "validating" | "accepted" | "rejected" | "error" | "creating" | "created"

interface Item {
  key: string
  file: File
  name: string
  state: ItemState
  progress: number
  result?: UploadResult
  error?: string
  projectId?: string
  abort?: AbortController
}

/** Cheap checks before sending anything; the server re-validates everything with ffprobe. */
function precheck(file: File): string | null {
  const ext = `.${file.name.split(".").pop()?.toLowerCase()}`
  if (!ACCEPT.includes(ext)) return `Not a supported video type (${ACCEPT.join(", ")}).`
  if (file.size > MAX_BYTES) return `${formatBytes(file.size)} is over the 20 GB limit.`
  if (file.size === 0) return "The file is empty."
  return null
}

const displayName = (filename: string) => filename.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " ").trim()

export function UploadImport() {
  const router = useRouter()
  const queryClient = useQueryClient()
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [items, setItems] = useState<Item[]>([])
  const [settings, setSettings] = useState<ClipSettings>(DEFAULT_CLIP_SETTINGS)
  const [creating, setCreating] = useState(false)
  const [createError, setCreateError] = useState<string | null>(null)

  const patch = useCallback((key: string, p: Partial<Item>) => setItems((list) => list.map((i) => (i.key === key ? { ...i, ...p } : i))), [])

  const start = useCallback(
    async (item: Item) => {
      const abort = new AbortController()
      patch(item.key, { state: "uploading", progress: 0, abort, error: undefined })
      try {
        const result = await api.uploadFile(
          item.file,
          (p) => patch(item.key, { progress: p, state: p >= 1 ? "validating" : "uploading" }),
          abort.signal,
        )
        patch(item.key, { result, state: result.status, progress: 1, error: result.error?.message, abort: undefined })
      } catch (e) {
        const err = e as ApiError
        if (err.code === "UPLOAD_ABORTED") return
        patch(item.key, { state: "error", error: err.message, abort: undefined })
      }
    },
    [patch],
  )

  // Simple scheduler: keep CONCURRENCY uploads in flight.
  useEffect(() => {
    const active = items.filter((i) => i.state === "uploading" || i.state === "validating").length
    const next = items.filter((i) => i.state === "waiting").slice(0, Math.max(0, CONCURRENCY - active))
    next.forEach((i) => void start(i))
  }, [items, start])

  function addFiles(files: FileList | File[]) {
    const list = Array.from(files)
    if (items.length + list.length > MAX_FILES) toast.warning(`Only ${MAX_FILES} files at a time`, { description: "The rest were skipped." })
    const fresh: Item[] = list.slice(0, Math.max(0, MAX_FILES - items.length)).map((file) => {
      const problem = precheck(file)
      return { key: `${file.name}-${file.size}-${file.lastModified}-${Math.random().toString(36).slice(2, 7)}`, file, name: displayName(file.name), state: problem ? "rejected" : "waiting", progress: 0, error: problem ?? undefined }
    })
    setItems((cur) => [...cur, ...fresh])
    setCreateError(null)
  }

  function remove(item: Item) {
    item.abort?.abort()
    if (item.result?.uploadId && item.state === "accepted") void api.discardUpload(item.result.uploadId).catch(() => {})
    setItems((cur) => cur.filter((i) => i.key !== item.key))
  }

  const accepted = items.filter((i) => i.state === "accepted")
  const busy = items.some((i) => ["waiting", "uploading", "validating"].includes(i.state))
  const minutes = accepted.reduce((a, i) => a + Math.ceil((i.result?.media?.durationMs ?? 0) / 60000), 0)

  async function createAll() {
    setCreating(true)
    setCreateError(null)
    const created: string[] = []
    for (const item of accepted) {
      patch(item.key, { state: "creating" })
      try {
        const p = await api.createProject({
          sourceType: "upload",
          uploadId: item.result!.uploadId!,
          name: item.name.trim() || displayName(item.file.name),
          fileName: item.file.name,
          durationMs: item.result?.media?.durationMs ?? 0,
          settings,
        })
        created.push(p.id)
        patch(item.key, { state: "created", projectId: p.id })
      } catch (e) {
        patch(item.key, { state: "accepted" })
        setCreateError((e as Error).message)
        break
      }
    }
    setCreating(false)
    await queryClient.invalidateQueries({ queryKey: qk.all })
    if (created.length) {
      toast.success(created.length === 1 ? "Project created" : `${created.length} projects created`, { description: "Processing has started." })
      router.push(created.length === 1 ? `/projects/${created[0]}` : "/queue")
    }
  }

  return (
    <ImportLayout
      title="Upload videos"
      description="Import files from your Mac — several at once if you like. They're copied into your ClipForge library and never leave this machine."
      icon={FolderUp}
      aside={
        <>
          <QuotaEstimate amount={minutes} />
          <WhatHappensNext />
        </>
      }
    >
      <Card>
        <CardHeader>
          <CardTitle>Video files</CardTitle>
          <CardDescription>MP4, MOV, MKV, WebM, TS or AVI · up to 20 GB and 6 hours each · up to {MAX_FILES} files</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <button
            type="button"
            onClick={() => inputRef.current?.click()}
            onDragOver={(e) => {
              e.preventDefault()
              setDragging(true)
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={(e) => {
              e.preventDefault()
              setDragging(false)
              addFiles(e.dataTransfer.files)
            }}
            data-testid="upload-dropzone"
            className={cn(
              "flex w-full flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 text-center transition-colors",
              items.length ? "py-6" : "py-14",
              dragging ? "border-primary bg-primary/10" : "hover:border-primary/50 hover:bg-muted/40",
            )}
          >
            <span className={cn("grid place-items-center rounded-2xl bg-primary/12 text-primary transition-transform", items.length ? "size-10" : "size-14", dragging && "scale-110")}>
              <CloudUpload className={items.length ? "size-5" : "size-7"} />
            </span>
            <span className="space-y-1">
              <span className="block font-medium">{dragging ? "Drop to upload" : items.length ? "Add more videos" : "Drag videos here, or click to browse"}</span>
              {!items.length && <span className="block text-sm text-muted-foreground">Each file is validated with ffprobe as soon as it arrives.</span>}
            </span>
          </button>
          <input
            ref={inputRef}
            type="file"
            multiple
            accept={ACCEPT.join(",")}
            className="sr-only"
            onChange={(e) => {
              if (e.target.files) addFiles(e.target.files)
              e.target.value = ""
            }}
          />

          {items.length > 0 && (
            <ul className="space-y-2" aria-label="Uploads">
              {items.map((item) => (
                <UploadRow key={item.key} item={item} onRemove={() => remove(item)} onRetry={() => patch(item.key, { state: "waiting", progress: 0, error: undefined })} onRename={(name) => patch(item.key, { name })} />
              ))}
            </ul>
          )}
        </CardContent>
      </Card>

      {accepted.length > 0 && (
        <>
          <ClipSettingsPanel value={settings} onChange={setSettings} />
          {createError && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>Couldn&apos;t create every project</AlertTitle>
              <AlertDescription>{createError}</AlertDescription>
            </Alert>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            {busy && <span className="mr-auto text-sm text-muted-foreground">Waiting for uploads to finish…</span>}
            <Button variant="ghost" asChild>
              <Link href="/new">Cancel</Link>
            </Button>
            <Button size="lg" onClick={createAll} disabled={creating || busy}>
              {creating ? <Loader2 className="animate-spin" /> : <Sparkles />}
              {accepted.length === 1 ? "Create project" : `Create ${accepted.length} projects`}
            </Button>
          </div>
        </>
      )}
    </ImportLayout>
  )
}

function UploadRow({ item, onRemove, onRetry, onRename }: { item: Item; onRemove: () => void; onRetry: () => void; onRename: (name: string) => void }) {
  const m = item.result?.media
  const bad = item.state === "rejected" || item.state === "error"
  return (
    <li className={cn("flex items-start gap-3 rounded-xl border p-3", bad ? "border-destructive/30 bg-destructive/5" : "bg-muted/20")} data-state={item.state}>
      <span className={cn("mt-0.5 grid size-10 shrink-0 place-items-center rounded-lg", bad ? "bg-destructive/15 text-destructive" : item.state === "accepted" || item.state === "created" ? "bg-success/15 text-success" : "bg-sky-500/15 text-sky-400")}>
        {bad ? <XCircle className="size-5" /> : item.state === "accepted" || item.state === "created" ? <CheckCircle2 className="size-5" /> : <FileVideo className="size-5" />}
      </span>
      <div className="min-w-0 flex-1 space-y-1.5">
        <div className="flex items-baseline justify-between gap-2">
          <p className="truncate text-sm font-medium" title={item.file.name}>
            {item.file.name}
          </p>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {item.state === "uploading" ? `${formatBytes(item.file.size * item.progress)} / ${formatBytes(item.file.size)}` : formatBytes(item.file.size)}
          </span>
        </div>

        {item.state === "waiting" && <p className="text-xs text-muted-foreground">Waiting…</p>}
        {item.state === "uploading" && <ProgressBar value={item.progress} animated label={`Uploading ${item.file.name}`} />}
        {item.state === "validating" && (
          <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" /> Validating with ffprobe…
          </p>
        )}
        {bad && (
          <p className="text-xs text-destructive">
            {item.error ?? "Rejected"}
            {item.result?.error?.code && <code className="ml-1.5 rounded bg-destructive/10 px-1 font-mono text-[10px]">{item.result.error.code}</code>}
          </p>
        )}
        {(item.state === "accepted" || item.state === "creating" || item.state === "created") && m && (
          <>
            <div className="flex flex-wrap gap-1.5">
              <Badge variant="outline">{formatDuration(m.durationMs)}</Badge>
              <Badge variant="outline">
                {m.video.width}×{m.video.height}
              </Badge>
              <Badge variant="outline">{Math.round(m.video.fps * 100) / 100} fps</Badge>
              <Badge variant="outline" className="uppercase">
                {m.video.codec}
              </Badge>
              <Badge variant="outline" className={m.hasAudio ? undefined : "border-warning/40 text-warning"}>
                {m.hasAudio ? `${m.audio[0]?.codec ?? "audio"} · ${m.audio[0]?.channels ?? 2}ch` : "No audio"}
              </Badge>
            </div>
            {item.result?.warnings.map((w) => (
              <p key={w} className="text-xs text-warning">
                {w.split(": ").slice(1).join(": ") || w}
              </p>
            ))}
            {item.result?.duplicateOf && (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Copy className="size-3" /> Same file as{" "}
                <Link className="underline" href={`/projects/${item.result.duplicateOf.project_id}`}>
                  {item.result.duplicateOf.name}
                </Link>
              </p>
            )}
            {item.state === "accepted" ? (
              <Input value={item.name} onChange={(e) => onRename(e.target.value)} className="mt-1 h-8 text-sm" aria-label={`Project name for ${item.file.name}`} placeholder="Project name" />
            ) : item.state === "creating" ? (
              <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <Loader2 className="size-3 animate-spin" /> Creating project…
              </p>
            ) : (
              <Link href={`/projects/${item.projectId}`} className="text-xs text-primary underline">
                Open project
              </Link>
            )}
          </>
        )}
      </div>
      <div className="flex shrink-0 gap-1">
        {item.state === "error" && (
          <Button variant="ghost" size="icon-sm" aria-label={`Retry ${item.file.name}`} onClick={onRetry}>
            <RotateCcw />
          </Button>
        )}
        {item.state !== "creating" && item.state !== "created" && (
          <Button variant="ghost" size="icon-sm" aria-label={`Remove ${item.file.name}`} onClick={onRemove}>
            <X />
          </Button>
        )}
      </div>
    </li>
  )
}
