"use client"

import { useEffect, useRef } from "react"
import { Bookmark, Check, CircleStop, Gauge, Loader2, Radio, RefreshCw, Sparkles, Wifi, X } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { Skeleton } from "@/components/ui/skeleton"
import { ProgressBar } from "@/components/common/progress-bar"
import { ScoreBadge } from "@/components/common/score-badge"
import { useLiveActions, useLiveFeed } from "@/lib/api/queries"
import { formatDuration, formatTimecode } from "@/lib/format"
import type { Project } from "@/lib/types"
import { cn } from "@/lib/utils"

export function LivePanel({ project }: { project: Project }) {
  const live = project.live!
  const capturing = live.status !== "ended"
  const { transcript, suggestions } = useLiveFeed(project.id, true)
  const actions = useLiveActions(project.id)
  const lagS = Math.round(live.lagMs / 1000)
  const lagTone = lagS < 60 ? "success" : lagS < 180 ? "warning" : "destructive"

  return (
    <div className="space-y-4">
      <Card className={cn("gap-0 overflow-hidden p-0", capturing && "border-destructive/30")}>
        <div className="flex flex-col gap-4 p-4 lg:flex-row lg:items-center">
          <div className="flex items-center gap-3">
            <span className={cn("relative grid size-11 place-items-center rounded-full", capturing ? "bg-destructive/15 text-destructive" : "bg-muted text-muted-foreground")}>
              {capturing && <span className="absolute inset-0 animate-ping rounded-full bg-destructive/20" />}
              <Radio className="relative size-5" />
            </span>
            <div>
              <p className="flex items-center gap-2 font-medium">
                {live.status === "capturing" && "Capturing live"}
                {live.status === "reconnecting" && (
                  <>
                    <RefreshCw className="size-3.5 animate-spin text-warning" /> Reconnecting…
                  </>
                )}
                {live.status === "starting" && "Starting capture…"}
                {live.status === "ended" && "Capture ended"}
              </p>
              <p className="font-mono text-2xl font-semibold tabular-nums">{formatDuration(live.capturedMs)}</p>
            </div>
          </div>

          <div className="grid flex-1 grid-cols-3 gap-4 lg:mx-6">
            <Metric icon={Gauge} label="Behind live" value={capturing ? `${lagS}s` : "—"}>
              {capturing && <ProgressBar value={Math.min(1, lagS / 180)} tone={lagTone} size="xs" label="Transcription lag" />}
            </Metric>
            <Metric icon={Wifi} label="Reconnects" value={String(live.reconnects)} />
            <Metric icon={Sparkles} label="Suggestions" value={live.autoSuggest ? String(suggestions.data?.length ?? 0) : "Off"} />
          </div>

          {capturing && (
            <div className="flex flex-wrap gap-2">
              <div className="flex overflow-hidden rounded-lg border border-primary/40">
                <Button className="rounded-none" onClick={() => actions.mark.mutate(30)} disabled={actions.mark.isPending}>
                  {actions.mark.isPending ? <Loader2 className="animate-spin" /> : <Bookmark />} Mark last 30s
                </Button>
                <Button variant="secondary" className="rounded-none border-l" onClick={() => actions.mark.mutate(60)} disabled={actions.mark.isPending}>
                  60s
                </Button>
              </div>
              <Dialog>
                <DialogTrigger asChild>
                  <Button variant="outline" className="text-destructive">
                    <CircleStop /> Stop
                  </Button>
                </DialogTrigger>
                <DialogContent>
                  <DialogHeader>
                    <DialogTitle>Stop live capture?</DialogTitle>
                    <DialogDescription>
                      The current segment is closed cleanly. Clips you&apos;ve marked or accepted are kept, and you can process the full recording afterwards.
                    </DialogDescription>
                  </DialogHeader>
                  <DialogFooter>
                    <DialogClose asChild>
                      <Button variant="outline">Keep capturing</Button>
                    </DialogClose>
                    <DialogClose asChild>
                      <Button variant="destructive" onClick={() => actions.stop.mutate()}>
                        Stop capture
                      </Button>
                    </DialogClose>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </div>
          )}
        </div>
        {capturing && lagS >= 60 && (
          <div className="border-t bg-warning/10 px-4 py-2 text-xs text-warning">Transcription is falling behind — LLM scoring is paused until it catches up. Mark moment still works.</div>
        )}
      </Card>

      <div className="grid gap-4 lg:grid-cols-2">
        <Card className="gap-0 p-0">
          <CardHeader className="border-b p-4">
            <CardTitle className="text-sm">Rolling transcript</CardTitle>
            <CardDescription>Whisper processes 30-second chunks with 5 seconds of overlap.</CardDescription>
          </CardHeader>
          <RollingTranscript lines={transcript.data} loading={transcript.isPending} />
        </Card>

        <Card className="gap-0 p-0">
          <CardHeader className="border-b p-4">
            <CardTitle className="text-sm">Live clip suggestions</CardTitle>
            <CardDescription>The last {live.windowSeconds / 60} minutes are scored every 60 seconds.</CardDescription>
          </CardHeader>
          <ScrollArea className="h-72">
            {suggestions.isPending ? (
              <div className="space-y-3 p-4">
                {Array.from({ length: 3 }, (_, i) => (
                  <Skeleton key={i} className="h-16 w-full" />
                ))}
              </div>
            ) : !suggestions.data?.length ? (
              <p className="p-6 text-center text-sm text-muted-foreground">{live.autoSuggest ? "No suggestions yet — the first one usually appears after 4–5 minutes." : "Automatic suggestions are off for this session."}</p>
            ) : (
              <ul className="divide-y">
                {suggestions.data.map((s) => (
                  <li key={s.id} className={cn("flex items-start gap-3 p-4", s.status === "dismissed" && "opacity-45")}>
                    <ScoreBadge score={s.score} />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium">{s.title}</p>
                      <p className="font-mono text-xs text-muted-foreground">
                        {formatTimecode(s.startMs)} – {formatTimecode(s.endMs)}
                      </p>
                      <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">{s.reason}</p>
                    </div>
                    {s.status === "new" ? (
                      <div className="flex shrink-0 gap-1">
                        <Button size="icon-sm" aria-label="Accept suggestion" onClick={() => actions.suggestion.mutate({ sid: s.id, status: "accepted" })}>
                          <Check />
                        </Button>
                        <Button size="icon-sm" variant="ghost" aria-label="Dismiss suggestion" onClick={() => actions.suggestion.mutate({ sid: s.id, status: "dismissed" })}>
                          <X />
                        </Button>
                      </div>
                    ) : (
                      <Badge variant="secondary" className={s.status === "accepted" ? "bg-success/15 text-success" : ""}>
                        {s.status === "accepted" ? "Accepted" : "Dismissed"}
                      </Badge>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </ScrollArea>
        </Card>
      </div>
    </div>
  )
}

function Metric({ icon: Icon, label, value, children }: { icon: React.ElementType; label: string; value: string; children?: React.ReactNode }) {
  return (
    <div className="min-w-0 space-y-1">
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Icon className="size-3.5" /> {label}
      </p>
      <p className="font-heading text-lg font-semibold tabular-nums">{value}</p>
      {children}
    </div>
  )
}

function RollingTranscript({ lines, loading }: { lines?: { id: number; atMs: number; text: string }[]; loading: boolean }) {
  const endRef = useRef<HTMLDivElement>(null)
  const lastId = lines?.at(-1)?.id
  useEffect(() => {
    // Scroll only the transcript viewport, never the page.
    const viewport = endRef.current?.closest<HTMLElement>("[data-slot=scroll-area-viewport]")
    if (viewport) viewport.scrollTop = viewport.scrollHeight
  }, [lastId])

  return (
    <ScrollArea className="h-72">
      {loading ? (
        <div className="space-y-3 p-4">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-5 w-full" />
          ))}
        </div>
      ) : (
        <ul className="space-y-2 p-4 text-sm" aria-live="polite">
          {lines?.map((l, i) => (
            <li key={l.id} className={cn("flex gap-3", i === lines.length - 1 && "animate-in fade-in slide-in-from-bottom-1")}>
              <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">{formatDuration(l.atMs)}</span>
              <span className={i === lines.length - 1 ? "text-foreground" : "text-muted-foreground"}>{l.text}</span>
            </li>
          ))}
          <li className="flex items-center gap-2 pl-15 text-xs text-muted-foreground">
            <Loader2 className="size-3 animate-spin" /> transcribing…
          </li>
          <div ref={endRef} />
        </ul>
      )}
    </ScrollArea>
  )
}
