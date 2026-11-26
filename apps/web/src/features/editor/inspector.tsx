"use client"

import { useState } from "react"
import { toast } from "sonner"
import { Captions, Check, Clapperboard, Crop, Download, Film, Loader2, ScanFace, Sparkles } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Slider } from "@/components/ui/slider"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ProgressBar } from "@/components/common/progress-bar"
import { ScoreRing } from "@/components/common/score-badge"
import { CaptionStylePicker } from "@/features/ingest/clip-settings-panel"
import { formatTimecode } from "@/lib/format"
import type { AspectPreset, Clip } from "@/lib/types"
import { cn } from "@/lib/utils"
import { HIGHLIGHTS, type CaptionPosition, type Editor, type ReframeMode } from "./use-editor"

interface InspectorProps {
  editor: Editor
  clip: Clip
  onRender: () => void
  rendering: boolean
}

export function Inspector({ editor, clip, onRender, rendering }: InspectorProps) {
  return (
    <Tabs defaultValue="captions" className="gap-4">
      <TabsList className="w-full">
        <TabsTrigger value="captions">
          <Captions /> <span className="hidden sm:inline">Captions</span>
        </TabsTrigger>
        <TabsTrigger value="reframe">
          <Crop /> <span className="hidden sm:inline">Reframe</span>
        </TabsTrigger>
        <TabsTrigger value="ai">
          <Sparkles /> <span className="hidden sm:inline">AI score</span>
        </TabsTrigger>
        <TabsTrigger value="export">
          <Download /> <span className="hidden sm:inline">Export</span>
        </TabsTrigger>
      </TabsList>
      <TabsContent value="captions">
        <CaptionsTab editor={editor} />
      </TabsContent>
      <TabsContent value="reframe">
        <ReframeTab editor={editor} clip={clip} />
      </TabsContent>
      <TabsContent value="ai">
        <AiTab clip={clip} />
      </TabsContent>
      <TabsContent value="export">
        <ExportTab editor={editor} clip={clip} onRender={onRender} rendering={rendering} />
      </TabsContent>
    </Tabs>
  )
}

function CaptionsTab({ editor }: { editor: Editor }) {
  const { state, set } = editor
  const [editingIdx, setEditingIdx] = useState<number | null>(null)
  // Only the words inside the current trim are shown for editing.
  const inRange = editor.absWords.map((w, i) => ({ ...w, i })).filter((w) => w.s >= state.startMs && w.e <= state.endMs)

  return (
    <div className="space-y-6">
      <label className="flex items-center justify-between rounded-lg border p-3">
        <span>
          <span className="block text-sm font-medium">Burn in captions</span>
          <span className="text-xs text-muted-foreground">Word-level timing from the transcript.</span>
        </span>
        <Switch checked={state.captionsEnabled} onCheckedChange={(v) => set("captionsEnabled", v)} />
      </label>
      <div className={cn("space-y-6", !state.captionsEnabled && "pointer-events-none opacity-50")}>
        <Field>
          <FieldLabel>Style</FieldLabel>
          <CaptionStylePicker value={state.captionStyle} onChange={(v) => set("captionStyle", v)} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field>
            <div className="flex justify-between">
              <FieldLabel>Size</FieldLabel>
              <span className="text-xs text-muted-foreground tabular-nums">{state.captionSize}px</span>
            </div>
            <Slider min={14} max={36} step={1} value={[state.captionSize]} onValueChange={([v]) => set("captionSize", v)} aria-label="Caption size" />
          </Field>
          <Field>
            <FieldLabel>Position</FieldLabel>
            <ToggleGroup type="single" variant="outline" size="sm" value={state.captionPosition} onValueChange={(v) => v && set("captionPosition", v as CaptionPosition)} className="w-full">
              {(["top", "middle", "bottom"] as const).map((p) => (
                <ToggleGroupItem key={p} value={p} className="flex-1 capitalize">
                  {p}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </Field>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-4">
          <Field className="w-auto">
            <FieldLabel>Highlight colour</FieldLabel>
            <div className="flex gap-2" role="radiogroup" aria-label="Highlight colour">
              {HIGHLIGHTS.map((c) => (
                <button
                  key={c}
                  type="button"
                  role="radio"
                  aria-checked={state.highlight === c}
                  aria-label={c}
                  onClick={() => set("highlight", c)}
                  className={cn("grid size-7 place-items-center rounded-full ring-offset-2 ring-offset-background transition-transform hover:scale-110", state.highlight === c && "ring-2 ring-primary")}
                  style={{ backgroundColor: c }}
                >
                  {state.highlight === c && <Check className="size-3.5 text-black" />}
                </button>
              ))}
            </div>
          </Field>
          <label className="flex items-center gap-2 text-sm">
            <Switch checked={state.uppercase} onCheckedChange={(v) => set("uppercase", v)} /> Uppercase
          </label>
        </div>
        <Field>
          <FieldLabel>Words</FieldLabel>
          <FieldDescription>Click a word to fix a transcription mistake. Timing is kept.</FieldDescription>
          <div className="flex max-h-48 flex-wrap gap-1 overflow-y-auto rounded-lg border bg-muted/20 p-2 text-sm">
            {inRange.map((w) =>
              editingIdx === w.i ? (
                <Input
                  key={w.i}
                  autoFocus
                  defaultValue={w.w}
                  className="h-6 w-28 px-1.5 text-sm"
                  onBlur={(e) => {
                    const v = e.target.value.trim()
                    if (v) set("words", state.words.map((x, i) => (i === w.i ? { ...x, w: v } : x)))
                    setEditingIdx(null)
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") (e.target as HTMLInputElement).blur()
                    if (e.key === "Escape") setEditingIdx(null)
                  }}
                />
              ) : (
                <button key={w.i} type="button" onClick={() => setEditingIdx(w.i)} className="rounded px-1 py-0.5 hover:bg-primary/15 hover:text-primary" title={formatTimecode(w.s)}>
                  {w.w}
                </button>
              ),
            )}
          </div>
        </Field>
      </div>
    </div>
  )
}

function ReframeTab({ editor, clip }: { editor: Editor; clip: Clip }) {
  const { state, set } = editor
  const offset = state.reframeMode === "center" ? 50 : state.reframeMode === "manual" ? state.manualOffset : 42
  const cropW = state.aspect === "9:16" ? (9 / 16) * (9 / 16) * 100 : state.aspect === "1:1" ? (9 / 16) * 100 : 100
  const left = Math.max(0, Math.min(100 - cropW, offset - cropW / 2))

  return (
    <div className="space-y-6">
      <Field>
        <FieldLabel>Output aspect ratio</FieldLabel>
        <ToggleGroup type="single" variant="outline" value={state.aspect} onValueChange={(v) => v && set("aspect", v as AspectPreset)} className="w-full">
          <ToggleGroupItem value="9:16" className="flex-1">
            9:16
          </ToggleGroupItem>
          <ToggleGroupItem value="1:1" className="flex-1">
            1:1
          </ToggleGroupItem>
          <ToggleGroupItem value="16:9" className="flex-1">
            16:9
          </ToggleGroupItem>
        </ToggleGroup>
      </Field>

      <Field>
        <FieldLabel>Crop source frame</FieldLabel>
        <div
          className="relative aspect-video overflow-hidden rounded-lg border"
          style={{ backgroundImage: `linear-gradient(160deg, oklch(0.4 0.12 ${clip.hue}), oklch(0.18 0.05 ${clip.hue}))` }}
        >
          <div className="absolute bottom-0 h-[60%] w-[18%] -translate-x-1/2 rounded-t-full bg-black/30" style={{ left: "42%" }} />
          <div className="absolute inset-y-0 bg-black/55" style={{ left: 0, width: `${left}%` }} />
          <div className="absolute inset-y-0 bg-black/55" style={{ left: `${left + cropW}%`, right: 0 }} />
          <div className="absolute inset-y-0 border-2 border-primary transition-[left] duration-300" style={{ left: `${left}%`, width: `${cropW}%` }}>
            {state.reframeMode === "auto" && (
              <span className="absolute top-[22%] left-1/2 size-8 -translate-x-1/2 rounded border border-dashed border-success" aria-hidden />
            )}
          </div>
        </div>
        {state.aspect === "16:9" && <FieldDescription>Landscape output uses the full frame — no reframing needed.</FieldDescription>}
      </Field>

      <Field>
        <FieldLabel>Framing</FieldLabel>
        <div className="grid gap-2" role="radiogroup" aria-label="Framing mode">
          {(
            [
              { id: "auto", icon: ScanFace, title: "Follow the speaker", text: "MediaPipe face tracking with smoothing. Faces found in 94% of frames." },
              { id: "center", icon: Crop, title: "Center crop", text: "Fixed crop in the middle of the frame." },
              { id: "manual", icon: Film, title: "Manual position", text: "Pick a fixed horizontal position." },
            ] as { id: ReframeMode; icon: React.ElementType; title: string; text: string }[]
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              role="radio"
              aria-checked={state.reframeMode === m.id}
              disabled={state.aspect === "16:9"}
              onClick={() => set("reframeMode", m.id)}
              className={cn(
                "flex items-start gap-3 rounded-lg border p-3 text-left transition-colors hover:bg-muted/40 disabled:opacity-50",
                state.reframeMode === m.id && "border-primary bg-primary/10",
              )}
            >
              <m.icon className={cn("mt-0.5 size-4 shrink-0", state.reframeMode === m.id ? "text-primary" : "text-muted-foreground")} />
              <span>
                <span className="block text-sm font-medium">{m.title}</span>
                <span className="text-xs text-muted-foreground">{m.text}</span>
              </span>
            </button>
          ))}
        </div>
      </Field>
      {state.reframeMode === "manual" && state.aspect !== "16:9" && (
        <Field>
          <div className="flex justify-between">
            <FieldLabel>Horizontal position</FieldLabel>
            <span className="text-xs text-muted-foreground tabular-nums">{state.manualOffset}%</span>
          </div>
          <Slider min={0} max={100} value={[state.manualOffset]} onValueChange={([v]) => set("manualOffset", v)} aria-label="Horizontal crop position" />
        </Field>
      )}
    </div>
  )
}

const HEURISTIC_LABELS: Record<string, string> = {
  hook: "Hook strength",
  energy: "Audio energy",
  pace: "Speaking pace",
  completeness: "Complete thought",
  density: "Content density",
  durationFit: "Length fit",
  deadAir: "No dead air",
  visualChange: "Visual rhythm",
}

const LLM_LABELS: Record<string, string> = {
  hook: "Hook",
  standalone: "Standalone",
  payoff: "Payoff",
  emotion: "Emotion",
  shareability: "Shareability",
}

function AiTab({ clip }: { clip: Clip }) {
  const b = clip.breakdown
  return (
    <div className="space-y-6">
      <div className="flex items-center gap-4 rounded-xl border bg-muted/20 p-4">
        <ScoreRing score={clip.score} size={64} />
        <div className="min-w-0 space-y-1">
          <p className="text-sm font-medium">Rank #{clip.rank} in this project</p>
          <p className="text-sm text-muted-foreground">{clip.reason}</p>
        </div>
      </div>
      <div className="space-y-1">
        <p className="text-xs font-medium text-muted-foreground">Hook line</p>
        <p className="rounded-lg border-l-2 border-primary bg-primary/5 px-3 py-2 text-sm italic">“{clip.hook}”</p>
      </div>
      {b.llm ? (
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <p className="text-sm font-medium">Local LLM rubric</p>
            <Badge variant="secondary">weight {Math.round(b.alpha * 100)}%</Badge>
          </div>
          {Object.entries(b.llm).map(([k, v]) => (
            <ScoreRow key={k} label={LLM_LABELS[k]} value={v / 10} display={`${v}/10`} tone="primary" />
          ))}
        </div>
      ) : (
        <p className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-sm text-warning">No LLM rating — this project was scored with heuristics only.</p>
      )}
      <div className="space-y-3">
        <div className="flex items-center justify-between">
          <p className="text-sm font-medium">Signal heuristics</p>
          <Badge variant="secondary">weight {Math.round((1 - b.alpha) * 100)}%</Badge>
        </div>
        {Object.entries(b.heuristic).map(([k, v]) => (
          <ScoreRow key={k} label={HEURISTIC_LABELS[k]} value={v} display={v.toFixed(2)} tone="gradient" />
        ))}
      </div>
      <p className="font-mono text-[11px] text-muted-foreground">scoring_version: {b.version}</p>
    </div>
  )
}

function ScoreRow({ label, value, display, tone }: { label: string; value: number; display: string; tone: "primary" | "gradient" }) {
  return (
    <div className="grid grid-cols-[8.5rem_1fr_3rem] items-center gap-3 text-xs">
      <span className="text-muted-foreground">{label}</span>
      <ProgressBar value={value} tone={tone} size="sm" label={label} />
      <span className="text-right font-mono tabular-nums">{display}</span>
    </div>
  )
}

function ExportTab({ editor, clip, onRender, rendering }: { editor: Editor; clip: Clip; onRender: () => void; rendering: boolean }) {
  const { state } = editor
  const [quality, setQuality] = useState("high")
  const [fileName, setFileName] = useState(() => `${String(clip.rank).padStart(2, "0")}-${clip.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "")}`)
  const resolution = state.aspect === "9:16" ? "1080 × 1920" : state.aspect === "1:1" ? "1080 × 1080" : "1920 × 1080"
  const rendered = clip.status === "rendered" || clip.status === "exported"

  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field>
          <FieldLabel>Resolution</FieldLabel>
          <Input value={`${resolution} · ${state.aspect}`} readOnly className="bg-muted/30" />
        </Field>
        <Field>
          <FieldLabel>Quality</FieldLabel>
          <Select value={quality} onValueChange={setQuality}>
            <SelectTrigger className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="draft">Draft · fast preview</SelectItem>
              <SelectItem value="high">High · 8 Mbps H.264</SelectItem>
              <SelectItem value="max">Max · 12 Mbps H.264</SelectItem>
            </SelectContent>
          </Select>
        </Field>
      </div>
      <Field>
        <FieldLabel htmlFor="filename">File name</FieldLabel>
        <div className="flex items-center rounded-md border focus-within:ring-2 focus-within:ring-ring/50">
          <Input id="filename" value={fileName} onChange={(e) => setFileName(e.target.value)} className="border-0 focus-visible:ring-0" />
          <span className="pr-3 text-sm text-muted-foreground">.mp4</span>
        </div>
        <FieldDescription>Exports go to ~/Movies/ClipForge/{clip.projectName.slice(0, 24)}…</FieldDescription>
      </Field>

      <div className="space-y-3 rounded-xl border p-4">
        <div className="flex items-center justify-between gap-2">
          <span className="text-sm font-medium">Render</span>
          {rendering ? (
            <span className="text-xs text-primary tabular-nums">{Math.round((clip.renderProgress ?? 0) * 100)}%</span>
          ) : rendered ? (
            <Badge variant="secondary" className="bg-success/15 text-success">
              Up to date
            </Badge>
          ) : null}
        </div>
        {rendering && <ProgressBar value={clip.renderProgress ?? 0} animated label="Render progress" />}
        <p className="text-xs text-muted-foreground">
          FFmpeg crops with the reframe path, burns captions with libass, normalises loudness to −14 LUFS and encodes with VideoToolbox.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={onRender} disabled={rendering}>
            {rendering ? <Loader2 className="animate-spin" /> : <Clapperboard />}
            {rendered ? "Re-render" : "Render clip"}
          </Button>
          <Button
            variant="outline"
            disabled={!rendered || rendering}
            onClick={() => toast.success("Exported", { description: `~/Movies/ClipForge/${fileName}.mp4` })}
          >
            <Download /> Export MP4
          </Button>
        </div>
      </div>
    </div>
  )
}
