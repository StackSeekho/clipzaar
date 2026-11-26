"use client"

import Link from "next/link"
import { useRouter } from "next/navigation"
import { useEffect, useRef, useState } from "react"
import { AlertTriangle, CheckCircle2, CloudUpload, FileVideo, FolderUp, Loader2, Sparkles, X } from "lucide-react"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { ProgressBar } from "@/components/common/progress-bar"
import type { ApiError } from "@/lib/api/client"
import { useCreateProject } from "@/lib/api/queries"
import { DEFAULT_CLIP_SETTINGS } from "@/lib/mock/db"
import { formatBytes, formatDuration } from "@/lib/format"
import type { ClipSettings } from "@/lib/types"
import { cn } from "@/lib/utils"
import { ClipSettingsPanel } from "./clip-settings-panel"
import { ImportLayout, QuotaEstimate, WhatHappensNext } from "./import-layout"

const ACCEPT = [".mp4", ".mov", ".mkv", ".webm", ".m4v", ".ts"]
const MAX_BYTES = 20 * 1024 ** 3

interface PickedFile {
  file: File
  durationMs?: number
  resolution?: string
  progress: number
  state: "uploading" | "done"
}

function validate(file: File): string | null {
  const ext = `.${file.name.split(".").pop()?.toLowerCase()}`
  if (!ACCEPT.includes(ext)) return `“${file.name}” isn't a supported video. Use ${ACCEPT.join(", ")}.`
  if (file.size > MAX_BYTES) return `“${file.name}” is ${formatBytes(file.size)} — the limit is 20 GB.`
  if (file.size === 0) return `“${file.name}” is empty.`
  return null
}

/** Reads duration and resolution in the browser so the quota estimate is accurate before upload. */
function readMetadata(file: File): Promise<{ durationMs?: number; resolution?: string }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const video = document.createElement("video")
    const done = (r: { durationMs?: number; resolution?: string }) => {
      URL.revokeObjectURL(url)
      resolve(r)
    }
    video.preload = "metadata"
    video.onloadedmetadata = () =>
      done({
        durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : undefined,
        resolution: video.videoWidth ? `${video.videoWidth}×${video.videoHeight}` : undefined,
      })
    video.onerror = () => done({})
    setTimeout(() => done({}), 4000)
    video.src = url
  })
}

export function UploadImport() {
  const router = useRouter()
  const inputRef = useRef<HTMLInputElement>(null)
  const [dragging, setDragging] = useState(false)
  const [picked, setPicked] = useState<PickedFile | null>(null)
  const [fileError, setFileError] = useState<string | null>(null)
  const [name, setName] = useState("")
  const [settings, setSettings] = useState<ClipSettings>(DEFAULT_CLIP_SETTINGS)
  const create = useCreateProject()

  // Simulated streaming upload; Phase 2 replaces this with XHR progress to POST /api/uploads.
  useEffect(() => {
    if (!picked || picked.state !== "uploading") return
    const t = setInterval(() => {
      setPicked((p) => {
        if (!p) return p
        const step = Math.max(0.02, Math.min(0.12, (200 * 1024 ** 2) / Math.max(p.file.size, 1)))
        const progress = Math.min(1, p.progress + step)
        return { ...p, progress, state: progress >= 1 ? "done" : "uploading" }
      })
    }, 180)
    return () => clearInterval(t)
  }, [picked?.state, picked])

  async function accept(file: File | undefined) {
    if (!file) return
    const err = validate(file)
    setFileError(err)
    if (err) return
    setPicked({ file, progress: 0, state: "uploading" })
    setName(file.name.replace(/\.[^.]+$/, "").replace(/[-_]+/g, " "))
    const meta = await readMetadata(file)
    setPicked((p) => (p && p.file === file ? { ...p, ...meta } : p))
  }

  function onCreate() {
    if (!picked || picked.state !== "done") return
    create.mutate(
      {
        sourceType: "upload",
        name: name.trim() || picked.file.name,
        fileName: picked.file.name,
        durationMs: picked.durationMs ?? 30 * 60_000,
        resolution: picked.resolution,
        settings,
      },
      { onSuccess: (p) => router.push(`/projects/${p.id}`) },
    )
  }

  const minutes = picked?.durationMs ? Math.ceil(picked.durationMs / 60_000) : 0

  return (
    <ImportLayout
      title="Upload a video"
      description="Import a file from your Mac. It's copied into your ClipForge library and never leaves this machine."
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
          <CardTitle>Video file</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {!picked ? (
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
                void accept(e.dataTransfer.files[0])
              }}
              className={cn(
                "flex w-full flex-col items-center justify-center gap-3 rounded-xl border-2 border-dashed px-6 py-14 text-center transition-colors",
                dragging ? "border-primary bg-primary/10" : "hover:border-primary/50 hover:bg-muted/40",
              )}
            >
              <span className={cn("grid size-14 place-items-center rounded-2xl bg-primary/12 text-primary transition-transform", dragging && "scale-110")}>
                <CloudUpload className="size-7" />
              </span>
              <span className="space-y-1">
                <span className="block font-medium">{dragging ? "Drop to upload" : "Drag a video here, or click to browse"}</span>
                <span className="block text-sm text-muted-foreground">MP4, MOV, MKV, WebM · up to 20 GB · up to 6 hours</span>
              </span>
            </button>
          ) : (
            <div className="flex items-center gap-4 rounded-xl border bg-muted/30 p-4">
              <span className="grid size-12 shrink-0 place-items-center rounded-lg bg-sky-500/15 text-sky-400">
                <FileVideo className="size-6" />
              </span>
              <div className="min-w-0 flex-1 space-y-2">
                <div className="flex items-baseline justify-between gap-2">
                  <p className="truncate text-sm font-medium">{picked.file.name}</p>
                  <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                    {picked.state === "done" ? formatBytes(picked.file.size) : `${formatBytes(picked.file.size * picked.progress)} / ${formatBytes(picked.file.size)}`}
                  </span>
                </div>
                {picked.state === "uploading" ? (
                  <ProgressBar value={picked.progress} animated label="Upload progress" />
                ) : (
                  <p className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
                    <span className="flex items-center gap-1 text-success">
                      <CheckCircle2 className="size-3.5" /> Copied to library
                    </span>
                    {picked.durationMs && <span>{formatDuration(picked.durationMs)}</span>}
                    {picked.resolution && <span>{picked.resolution}</span>}
                  </p>
                )}
              </div>
              <Button variant="ghost" size="icon-sm" aria-label="Remove file" onClick={() => setPicked(null)}>
                <X />
              </Button>
            </div>
          )}
          <input ref={inputRef} type="file" accept={ACCEPT.join(",")} className="sr-only" onChange={(e) => void accept(e.target.files?.[0])} />
          {fileError && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>File not accepted</AlertTitle>
              <AlertDescription>{fileError}</AlertDescription>
            </Alert>
          )}
        </CardContent>
      </Card>

      {picked && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Project</CardTitle>
            </CardHeader>
            <CardContent>
              <Field>
                <FieldLabel htmlFor="upload-name">Project name</FieldLabel>
                <Input id="upload-name" value={name} onChange={(e) => setName(e.target.value)} />
              </Field>
            </CardContent>
          </Card>
          <ClipSettingsPanel value={settings} onChange={setSettings} />
          {create.isError && (
            <Alert variant="destructive">
              <AlertTriangle />
              <AlertTitle>Couldn&apos;t create the project</AlertTitle>
              <AlertDescription>{(create.error as ApiError).message}</AlertDescription>
            </Alert>
          )}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" asChild>
              <Link href="/new">Cancel</Link>
            </Button>
            <Button size="lg" onClick={onCreate} disabled={picked.state !== "done" || create.isPending}>
              {create.isPending || picked.state === "uploading" ? <Loader2 className="animate-spin" /> : <Sparkles />}
              {picked.state === "uploading" ? "Uploading…" : "Create clips"}
            </Button>
          </div>
        </>
      )}
    </ImportLayout>
  )
}
