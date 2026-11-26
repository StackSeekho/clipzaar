"use client"

import Link from "next/link"
import { useParams } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { ArrowLeft, Clapperboard, Loader2, RotateCcw, Save, SearchX } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Skeleton } from "@/components/ui/skeleton"
import { ScoreBadge } from "@/components/common/score-badge"
import { EmptyState, ErrorState } from "@/components/common/states"
import { ClipStatusBadge } from "@/components/common/status-badge"
import type { ApiError } from "@/lib/api/client"
import { useClip, useClipActions } from "@/lib/api/queries"
import { formatTimecode } from "@/lib/format"
import type { Clip } from "@/lib/types"
import { Inspector } from "./inspector"
import { PreviewPlayer, type PlayerHandle } from "./preview-player"
import { Timeline } from "./timeline"
import { useEditor } from "./use-editor"

export function ClipEditor() {
  const { id } = useParams<{ id: string }>()
  const q = useClip(id)
  if (q.isPending) return <EditorSkeleton />
  if (q.isError)
    return (
      <div className="p-4 sm:p-6 lg:p-8">
        {(q.error as ApiError).code === "NOT_FOUND" ? (
          <EmptyState
            icon={SearchX}
            title="Clip not found"
            description="It may have been deleted with its project."
            action={
              <Button variant="outline" asChild>
                <Link href="/clips">
                  <ArrowLeft /> Back to clips
                </Link>
              </Button>
            }
          />
        ) : (
          <ErrorState error={q.error} onRetry={() => q.refetch()} title="Couldn't open the editor" />
        )}
      </div>
    )
  // Keyed so the editor state resets when navigating between clips.
  return <EditorWorkspace key={q.data.id} clip={q.data} />
}

function EditorWorkspace({ clip }: { clip: Clip }) {
  const editor = useEditor(clip)
  const { state, set, dirty, reset, markSaved } = editor
  const { update, render } = useClipActions()
  const player = useRef<PlayerHandle>(null)
  const [playhead, setPlayhead] = useState(clip.startMs)
  const onTime = useCallback((ms: number) => setPlayhead(ms), [])

  function save(then?: () => void) {
    const shift = state.startMs - clip.startMs
    update.mutate(
      {
        id: clip.id,
        patch: {
          title: state.title,
          startMs: state.startMs,
          endMs: state.endMs,
          captionStyle: state.captionStyle,
          aspect: state.aspect,
          words: state.words.map((w) => ({ ...w, s: w.s - shift, e: w.e - shift })),
        },
      },
      {
        onSuccess: () => {
          markSaved()
          then?.()
        },
      },
    )
  }
  const doRender = () => (dirty ? save(() => render.mutate(clip)) : render.mutate(clip))

  // Keyboard shortcuts: Space/K play-pause, J/L ±5s, I/O set in/out at playhead, Cmd/Ctrl+S save.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement
      if (t.closest("input, textarea, [contenteditable], [role=slider], [role=combobox]")) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
        e.preventDefault()
        if (dirty) save()
        return
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return
      switch (e.key.toLowerCase()) {
        case " ":
        case "k":
          e.preventDefault()
          player.current?.toggle()
          break
        case "j":
          player.current?.seek(Math.max(state.startMs, playhead - 5000))
          break
        case "l":
          player.current?.seek(Math.min(state.endMs - 200, playhead + 5000))
          break
        case "i":
          editor.setBounds(playhead, state.endMs)
          break
        case "o":
          editor.setBounds(state.startMs, playhead)
          break
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  })

  const rendering = clip.status === "rendering"

  return (
    <div className="mx-auto w-full max-w-[1400px] space-y-4 p-4 sm:p-6">
      <div className="flex flex-col gap-3 lg:flex-row lg:items-center">
        <Button variant="ghost" size="icon" asChild aria-label="Back to project">
          <Link href={`/projects/${clip.projectId}`}>
            <ArrowLeft />
          </Link>
        </Button>
        <div className="min-w-0 flex-1 space-y-1">
          <Input
            value={state.title}
            onChange={(e) => set("title", e.target.value)}
            aria-label="Clip title"
            className="h-9 border-transparent bg-transparent px-1 font-heading text-lg font-semibold shadow-none hover:border-input focus-visible:border-input dark:bg-transparent"
          />
          <div className="flex flex-wrap items-center gap-2 px-1 text-xs text-muted-foreground">
            <ScoreBadge score={clip.score} />
            <ClipStatusBadge status={clip.status} />
            <Link href={`/projects/${clip.projectId}`} className="truncate hover:text-primary">
              {clip.projectName}
            </Link>
            <span>
              · source {formatTimecode(state.startMs)} – {formatTimecode(state.endMs)}
            </span>
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {dirty && (
            <Button variant="ghost" onClick={reset}>
              <RotateCcw /> Discard changes
            </Button>
          )}
          <Button variant="outline" onClick={() => save()} disabled={!dirty || update.isPending}>
            {update.isPending ? <Loader2 className="animate-spin" /> : <Save />} Save
          </Button>
          <Button onClick={doRender} disabled={rendering || render.isPending}>
            {rendering ? <Loader2 className="animate-spin" /> : <Clapperboard />}
            {rendering ? `Rendering ${Math.round((clip.renderProgress ?? 0) * 100)}%` : "Render"}
          </Button>
        </div>
      </div>

      <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_420px]">
        <Card className="bg-grid items-center justify-center gap-0 py-6">
          <PreviewPlayer ref={player} editor={editor} playheadMs={playhead} onTime={onTime} hue={clip.hue} />
        </Card>
        <Card className="p-4">
          <Inspector editor={editor} clip={clip} onRender={doRender} rendering={rendering} />
        </Card>
      </div>

      <Card className="p-4">
        <Timeline editor={editor} clipId={clip.id} playheadMs={playhead} onSeek={(ms) => player.current?.seek(ms)} />
      </Card>

      <p className="hidden text-center text-xs text-muted-foreground md:block">
        <Kbd>Space</Kbd> play/pause · <Kbd>J</Kbd>/<Kbd>L</Kbd> ±5s · <Kbd>I</Kbd>/<Kbd>O</Kbd> set in/out at playhead · <Kbd>⌘S</Kbd> save
      </p>
    </div>
  )
}

function Kbd({ children }: { children: React.ReactNode }) {
  return <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[10px]">{children}</kbd>
}

function EditorSkeleton() {
  return (
    <div className="mx-auto w-full max-w-[1400px] space-y-4 p-4 sm:p-6" aria-busy>
      <Skeleton className="h-12 w-2/3" />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_420px]">
        <Skeleton className="h-[560px] rounded-xl" />
        <Skeleton className="h-[560px] rounded-xl" />
      </div>
      <Skeleton className="h-44 rounded-xl" />
    </div>
  )
}
