"use client"

import { Sparkles } from "lucide-react"
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Switch } from "@/components/ui/switch"
import type { AspectPreset, LiveAIConfig, RetainMode } from "@/lib/types"
import { cn } from "@/lib/utils"

export const DEFAULT_LIVE_AI: LiveAIConfig = { minClipS: 15, maxClipS: 60, detectionIntervalS: 60, maxCandidates: 10, autoRender: false, bufferS: 1800, aspect: "9:16" }

export interface LiveAIFormValue {
  enabled: boolean
  config: LiveAIConfig
  retainMode: RetainMode
}

/** Problems the server would reject, shown inline before starting. */
export function liveAiProblems(v: LiveAIFormValue): string[] {
  const c = v.config
  const out: string[] = []
  if (!(c.minClipS >= 5 && c.minClipS <= 120)) out.push("Minimum clip length must be 5–120 s.")
  if (!(c.maxClipS >= 10 && c.maxClipS <= 180)) out.push("Maximum clip length must be 10–180 s.")
  if (c.minClipS >= c.maxClipS) out.push("The minimum must be shorter than the maximum.")
  if (!(c.maxCandidates >= 1 && c.maxCandidates <= 50)) out.push("Keep 1–50 candidates.")
  if (c.bufferS < c.maxClipS * 4) out.push("The buffer must hold at least four maximum-length clips.")
  return out
}

const INTERVALS: [number, string][] = [
  [30, "Every 30 seconds"],
  [60, "Every minute"],
  [120, "Every 2 minutes"],
  [300, "Every 5 minutes"],
]
const BUFFERS: [number, string][] = [
  [600, "10 minutes"],
  [1800, "30 minutes"],
  [3600, "1 hour"],
  [7200, "2 hours"],
]

export function LiveAIOptions({ value, onChange, disabled }: { value: LiveAIFormValue; onChange: (v: LiveAIFormValue) => void; disabled?: boolean }) {
  const c = value.config
  const set = (patch: Partial<LiveAIConfig>) => onChange({ ...value, config: { ...c, ...patch } })
  const problems = value.enabled ? liveAiProblems(value) : []
  const num = (s: string) => (s === "" ? NaN : Math.round(Number(s)))

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Sparkles className="size-4 text-primary" /> Live clip detection
        </CardTitle>
        <CardDescription>
          Transcribes the stream on this Mac as it records and suggests clip-worthy moments. Local models only; nothing leaves your computer.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-5">
        <label className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <span>
            <span className="block text-sm font-medium">Find clips while recording</span>
            <span className="text-xs text-muted-foreground">
              {disabled ? "Live AI is turned off on this server (CLIPFORGE_LIVE_AI_ENABLED)." : "You can turn this off at any time; recording isn't affected."}
            </span>
          </span>
          <Switch checked={value.enabled && !disabled} disabled={disabled} onCheckedChange={(enabled) => onChange({ ...value, enabled })} aria-label="Find clips while recording" />
        </label>

        <div className={cn("space-y-5", (!value.enabled || disabled) && "pointer-events-none opacity-50")} aria-disabled={!value.enabled || disabled}>
          <div className="grid gap-4 sm:grid-cols-3">
            <Field>
              <FieldLabel htmlFor="ai-min">Shortest clip (s)</FieldLabel>
              <Input id="ai-min" type="number" min={5} max={120} value={Number.isNaN(c.minClipS) ? "" : c.minClipS} onChange={(e) => set({ minClipS: num(e.target.value) })} />
            </Field>
            <Field>
              <FieldLabel htmlFor="ai-max">Longest clip (s)</FieldLabel>
              <Input id="ai-max" type="number" min={10} max={180} value={Number.isNaN(c.maxClipS) ? "" : c.maxClipS} onChange={(e) => set({ maxClipS: num(e.target.value) })} />
            </Field>
            <Field>
              <FieldLabel htmlFor="ai-cands">Max candidates</FieldLabel>
              <Input id="ai-cands" type="number" min={1} max={50} value={Number.isNaN(c.maxCandidates) ? "" : c.maxCandidates} onChange={(e) => set({ maxCandidates: num(e.target.value) })} />
              <FieldDescription>Better moments replace weaker ones.</FieldDescription>
            </Field>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel>Look for moments</FieldLabel>
              <Select value={String(c.detectionIntervalS)} onValueChange={(v) => set({ detectionIntervalS: Number(v) })}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {INTERVALS.map(([v, label]) => (
                    <SelectItem key={v} value={String(v)}>
                      {label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <FieldDescription>Transcription runs continuously; this is how often it’s scored.</FieldDescription>
            </Field>
            <Field>
              <FieldLabel>Clip shape</FieldLabel>
              <Select value={c.aspect} onValueChange={(v) => set({ aspect: v as AspectPreset })}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="9:16">9:16 vertical (Shorts, Reels, TikTok)</SelectItem>
                  <SelectItem value="1:1">1:1 square</SelectItem>
                  <SelectItem value="16:9">16:9 landscape</SelectItem>
                </SelectContent>
              </Select>
            </Field>
          </div>

          <label className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <span>
              <span className="block text-sm font-medium">Render suggestions automatically</span>
              <span className="text-xs text-muted-foreground">Encode each new suggestion to MP4 in the background. Off: you pick which ones to render.</span>
            </span>
            <Switch checked={c.autoRender} onCheckedChange={(autoRender) => set({ autoRender })} aria-label="Render suggestions automatically" />
          </label>

          <div className="space-y-3 rounded-lg border p-3">
            <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label="What to keep on disk">
              {(
                [
                  { id: "full", title: "Keep the whole recording", text: "Saved as one MP4 when you stop." },
                  { id: "buffer", title: "Rolling buffer", text: "Keep only the most recent part; disk use stays flat for streams of any length." },
                ] as { id: RetainMode; title: string; text: string }[]
              ).map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={value.retainMode === m.id}
                  onClick={() => onChange({ ...value, retainMode: m.id })}
                  className={cn("rounded-lg border p-3 text-left transition-colors hover:bg-muted/40", value.retainMode === m.id && "border-primary bg-primary/10")}
                >
                  <span className="block text-sm font-medium">{m.title}</span>
                  <span className="text-xs text-muted-foreground">{m.text}</span>
                </button>
              ))}
            </div>
            {value.retainMode === "buffer" && (
              <Field>
                <FieldLabel>Buffer length</FieldLabel>
                <Select value={String(c.bufferS)} onValueChange={(v) => set({ bufferS: Number(v) })}>
                  <SelectTrigger className="w-full sm:w-64">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {BUFFERS.map(([v, label]) => (
                      <SelectItem key={v} value={String(v)}>
                        {label} (~{((v / 3600) * 2.5).toFixed(1)} GB at 1080p)
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <FieldDescription>Older video is deleted while recording, except moments that are waiting to be rendered. Suggestions older than the buffer expire.</FieldDescription>
              </Field>
            )}
          </div>
          {problems.length > 0 && (
            <ul className="space-y-0.5 text-sm text-destructive" role="alert">
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          )}
        </div>
      </CardContent>
    </Card>
  )
}
