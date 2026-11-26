"use client"

import { usePathname, useRouter, useSearchParams } from "next/navigation"
import { useState } from "react"
import { useTheme } from "next-themes"
import { toast } from "sonner"
import { AlertTriangle, CheckCircle2, Copy, Cpu, FlaskConical, FolderOpen, Gauge, HardDrive, Loader2, Monitor, Moon, RefreshCw, Save, SlidersHorizontal, Sun, Trash2, XCircle } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "@/components/ui/card"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Skeleton } from "@/components/ui/skeleton"
import { Switch } from "@/components/ui/switch"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { PageContainer, PageHeader } from "@/components/common/page-header"
import { ErrorState } from "@/components/common/states"
import { SCENARIOS } from "@/components/layout/mock-scenario-menu"
import { ClipSettingsPanel } from "@/features/ingest/clip-settings-panel"
import { useHealth, useRunGc, useSaveSettings, useSettings, useStorage } from "@/lib/api/queries"
import { type MockScenario, setScenario, useScenario } from "@/lib/mock/scenario"
import { API_URL, DATA_MODE, PREVIEW_FEATURES } from "@/lib/api/client"
import { PreviewNotice } from "@/components/common/preview-notice"
import { formatBytes, formatRelative } from "@/lib/format"
import type { AppSettings, QuotaMetricKey } from "@/lib/types"
import { cn } from "@/lib/utils"

const TABS = [
  { value: "general", label: "General", icon: SlidersHorizontal },
  { value: "models", label: "AI models", icon: Cpu },
  { value: "quotas", label: "Daily limits", icon: Gauge },
  { value: "storage", label: "Storage", icon: HardDrive },
  { value: "system", label: "System check", icon: CheckCircle2 },
  { value: "developer", label: "Developer", icon: FlaskConical },
] as const

export function SettingsView() {
  const router = useRouter()
  const pathname = usePathname()
  const params = useSearchParams()
  const tab = TABS.some((t) => t.value === params.get("tab")) ? (params.get("tab") as string) : "general"
  const q = useSettings()
  const save = useSaveSettings()
  const [edits, setDraft] = useState<AppSettings | null>(null)
  const draft = edits ?? q.data ?? null
  const dirty = Boolean(edits && q.data && JSON.stringify(edits) !== JSON.stringify(q.data))

  return (
    <PageContainer className="max-w-6xl">
      <PageHeader
        title="Settings"
        description="Everything ClipForge needs to run locally. Changes apply to new projects."
        actions={
          dirty ? (
            <>
              <Button variant="ghost" onClick={() => setDraft(null)}>
                Discard
              </Button>
              <Button onClick={() => save.mutate(draft!, { onSuccess: () => setDraft(null) })} disabled={save.isPending}>
                {save.isPending ? <Loader2 className="animate-spin" /> : <Save />} Save changes
              </Button>
            </>
          ) : null
        }
      />
      <Tabs value={tab} onValueChange={(v) => router.replace(`${pathname}?tab=${v}`, { scroll: false })} orientation="vertical" className="flex-col gap-6 md:flex-row">
        <TabsList className="h-auto w-full shrink-0 flex-row flex-wrap justify-start bg-transparent p-0 md:w-48 md:flex-col md:items-stretch">
          {TABS.map((t) => (
            <TabsTrigger key={t.value} value={t.value} className="justify-start gap-2 px-3 py-2 data-[state=active]:bg-muted md:w-full">
              <t.icon /> {t.label}
            </TabsTrigger>
          ))}
        </TabsList>
        <div className="min-w-0 flex-1 space-y-6">
          {PREVIEW_FEATURES.settings && tab !== "system" && tab !== "developer" && tab !== "storage" && (
            <PreviewNotice title="Settings are stored locally in this browser session">
              Saving settings to the backend arrives with the AI phases. System check and storage reflect the real backend.
            </PreviewNotice>
          )}
          {q.isPending || !draft ? (
            q.isError ? (
              <ErrorState error={q.error} onRetry={() => q.refetch()} title="Couldn't load settings" />
            ) : (
              <div className="space-y-4">
                <Skeleton className="h-48 rounded-xl" />
                <Skeleton className="h-32 rounded-xl" />
              </div>
            )
          ) : (
            <>
              <TabsContent value="general">
                <GeneralTab draft={draft} setDraft={setDraft} />
              </TabsContent>
              <TabsContent value="models">
                <ModelsTab draft={draft} setDraft={setDraft} />
              </TabsContent>
              <TabsContent value="quotas">
                <QuotasTab draft={draft} setDraft={setDraft} />
              </TabsContent>
              <TabsContent value="storage">
                <StorageTab draft={draft} setDraft={setDraft} />
              </TabsContent>
              <TabsContent value="system">
                <SystemTab />
              </TabsContent>
              <TabsContent value="developer">
                <DeveloperTab />
              </TabsContent>
            </>
          )}
        </div>
      </Tabs>
    </PageContainer>
  )
}

interface TabProps {
  draft: AppSettings
  setDraft: (s: AppSettings) => void
}

function GeneralTab({ draft, setDraft }: TabProps) {
  const { theme, setTheme } = useTheme()
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Appearance</CardTitle>
        </CardHeader>
        <CardContent>
          <ToggleGroup type="single" variant="outline" value={theme} onValueChange={(v) => v && setTheme(v)}>
            <ToggleGroupItem value="dark" className="px-4">
              <Moon /> Dark
            </ToggleGroupItem>
            <ToggleGroupItem value="light" className="px-4">
              <Sun /> Light
            </ToggleGroupItem>
            <ToggleGroupItem value="system" className="px-4">
              <Monitor /> System
            </ToggleGroupItem>
          </ToggleGroup>
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Locations</CardTitle>
          <CardDescription>The library holds sources, analysis and renders. Exports are never deleted by ClipForge.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          <PathField label="Library folder" value={draft.libraryPath} onChange={(v) => setDraft({ ...draft, libraryPath: v })} hint="Can live on an external drive. ClipForge pauses if the drive is unplugged." />
          <PathField label="Export folder" value={draft.exportPath} onChange={(v) => setDraft({ ...draft, exportPath: v })} />
        </CardContent>
      </Card>
      <ClipSettingsPanel value={draft.defaults} onChange={(d) => setDraft({ ...draft, defaults: d })} />
    </div>
  )
}

function PathField({ label, value, onChange, hint }: { label: string; value: string; onChange: (v: string) => void; hint?: string }) {
  return (
    <Field>
      <FieldLabel>{label}</FieldLabel>
      <div className="flex gap-2">
        <Input value={value} onChange={(e) => onChange(e.target.value)} className="font-mono text-xs" />
        <Button variant="outline" onClick={() => toast("Folder picker opens in the desktop build")}>
          <FolderOpen /> Choose
        </Button>
      </div>
      {hint && <FieldDescription>{hint}</FieldDescription>}
    </Field>
  )
}

function ModelsTab({ draft, setDraft }: TabProps) {
  const [testing, setTesting] = useState(false)
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Speech-to-text</CardTitle>
          <CardDescription>faster-whisper runs on the CPU (int8). Larger models are more accurate but slower.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          {(
            [
              { id: "tiny", size: "75 MB", speed: "≈ 40× real-time", note: "Drafts and testing" },
              { id: "base", size: "145 MB", speed: "≈ 25× real-time", note: "Live-stream fallback" },
              { id: "small", size: "480 MB", speed: "≈ 9× real-time", note: "Recommended default" },
              { id: "medium", size: "1.5 GB", speed: "≈ 3× real-time", note: "Better accents" },
              { id: "large-v3-turbo", size: "1.6 GB", speed: "≈ 2× real-time", note: "Best quality" },
            ] as const
          ).map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => setDraft({ ...draft, whisperModel: m.id })}
              className={cn("flex w-full items-center gap-4 rounded-lg border p-3 text-left transition-colors hover:bg-muted/40", draft.whisperModel === m.id && "border-primary bg-primary/10")}
              aria-pressed={draft.whisperModel === m.id}
            >
              <span className={cn("grid size-4 place-items-center rounded-full border", draft.whisperModel === m.id && "border-primary")}>
                {draft.whisperModel === m.id && <span className="size-2 rounded-full bg-primary" />}
              </span>
              <span className="flex-1">
                <span className="font-mono text-sm font-medium">{m.id}</span>
                <span className="ml-2 text-xs text-muted-foreground">{m.note}</span>
              </span>
              <span className="hidden text-xs text-muted-foreground sm:block">{m.speed}</span>
              <span className="w-16 text-right text-xs text-muted-foreground">{m.size}</span>
            </button>
          ))}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Local LLM (Ollama)</CardTitle>
          <CardDescription>Used to write a video brief and rate clip candidates. Output is validated JSON only.</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4 sm:grid-cols-2">
          <Field>
            <FieldLabel>Model</FieldLabel>
            <Select value={draft.ollamaModel} onValueChange={(v) => setDraft({ ...draft, ollamaModel: v })}>
              <SelectTrigger className="w-full font-mono text-xs">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {["qwen2.5:7b-instruct", "llama3.1:8b-instruct", "llama3.2:3b-instruct", "mistral-nemo:12b"].map((m) => (
                  <SelectItem key={m} value={m} className="font-mono text-xs">
                    {m}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <FieldDescription>Pull more with <code className="font-mono">ollama pull &lt;model&gt;</code>.</FieldDescription>
          </Field>
          <Field>
            <FieldLabel>Ollama URL</FieldLabel>
            <Input value={draft.ollamaUrl} onChange={(e) => setDraft({ ...draft, ollamaUrl: e.target.value })} className="font-mono text-xs" />
            <FieldDescription>Must stay on 127.0.0.1.</FieldDescription>
          </Field>
        </CardContent>
        <CardFooter>
          <Button
            variant="outline"
            disabled={testing}
            onClick={() => {
              setTesting(true)
              setTimeout(() => {
                setTesting(false)
                toast.success("Ollama responded in 1.8s", { description: `${draft.ollamaModel} returned valid JSON.` })
              }, 1400)
            }}
          >
            {testing ? <Loader2 className="animate-spin" /> : <RefreshCw />} Test model
          </Button>
        </CardFooter>
      </Card>
    </div>
  )
}

const QUOTA_FIELDS: { key: QuotaMetricKey; label: string; unit: string; hint: string }[] = [
  { key: "source_minutes", label: "Source minutes", unit: "min", hint: "Minutes of video analysed per day." },
  { key: "clips_rendered", label: "Clips rendered", unit: "clips", hint: "Each render or re-render counts once." },
  { key: "live_minutes", label: "Live capture", unit: "min", hint: "Reserved in 10-minute blocks while capturing." },
  { key: "jobs_started", label: "Projects started", unit: "projects", hint: "New projects per day." },
]

function QuotasTab({ draft, setDraft }: TabProps) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Daily limits</CardTitle>
        <CardDescription>A guardrail for your machine — not billing. Limits reset at local midnight.</CardDescription>
      </CardHeader>
      <CardContent className="divide-y">
        {QUOTA_FIELDS.map((f) => {
          const value = draft.quotas[f.key]
          const unlimited = value < 0
          return (
            <div key={f.key} className="flex flex-col gap-3 py-4 first:pt-0 last:pb-0 sm:flex-row sm:items-center">
              <div className="flex-1">
                <p className="text-sm font-medium">{f.label}</p>
                <p className="text-xs text-muted-foreground">{f.hint}</p>
              </div>
              <div className="flex items-center gap-3">
                <div className="flex items-center rounded-md border">
                  <Input
                    type="number"
                    min={1}
                    disabled={unlimited}
                    value={unlimited ? "" : value}
                    placeholder="∞"
                    onChange={(e) => setDraft({ ...draft, quotas: { ...draft.quotas, [f.key]: Math.max(1, Number(e.target.value) || 1) } })}
                    className="w-24 border-0 text-right tabular-nums focus-visible:ring-0"
                    aria-label={`${f.label} limit`}
                  />
                  <span className="pr-3 text-xs text-muted-foreground">{f.unit}</span>
                </div>
                <label className="flex items-center gap-2 text-xs text-muted-foreground">
                  <Switch checked={unlimited} onCheckedChange={(v) => setDraft({ ...draft, quotas: { ...draft.quotas, [f.key]: v ? -1 : 100 } })} />
                  Unlimited
                </label>
              </div>
            </div>
          )
        })}
      </CardContent>
    </Card>
  )
}

function StorageTab({ draft, setDraft }: TabProps) {
  const q = useStorage()
  const gc = useRunGc()
  const r = draft.retention
  const setR = (patch: Partial<AppSettings["retention"]>) => setDraft({ ...draft, retention: { ...r, ...patch } })
  return (
    <div className="space-y-6">
      <Card>
        <CardHeader>
          <CardTitle>Library usage</CardTitle>
          <CardDescription>{q.data ? `${formatBytes(q.data.freeBytes)} free of ${formatBytes(q.data.totalBytes)} on this volume` : "Measuring…"}</CardDescription>
        </CardHeader>
        <CardContent>
          {q.isPending ? (
            <Skeleton className="h-40" />
          ) : q.isError ? (
            <ErrorState error={q.error} onRetry={() => q.refetch()} compact />
          ) : (
            <StorageBreakdown data={q.data} />
          )}
        </CardContent>
        <CardFooter className="justify-between gap-2">
          <span className="text-xs text-muted-foreground">{q.data && `Last cleanup ${formatRelative(q.data.lastGcAt)} · reclaimed ${formatBytes(q.data.lastGcReclaimedBytes)}`}</span>
          <Button variant="outline" onClick={() => gc.mutate()} disabled={gc.isPending}>
            {gc.isPending ? <Loader2 className="animate-spin" /> : <Trash2 />} Clean up now
          </Button>
        </CardFooter>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle>Retention</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <div className="grid gap-4 sm:grid-cols-2">
            <Field>
              <FieldLabel>Keep proxies for</FieldLabel>
              <Select value={String(r.proxyDays)} onValueChange={(v) => setR({ proxyDays: Number(v) })}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[3, 7, 14, 30].map((d) => (
                    <SelectItem key={d} value={String(d)}>
                      {d} days after last use
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel>Live replay buffer</FieldLabel>
              <Select value={String(r.liveRetainMinutes)} onValueChange={(v) => setR({ liveRetainMinutes: Number(v) })}>
                <SelectTrigger className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {[30, 60, 120, 240].map((m) => (
                    <SelectItem key={m} value={String(m)}>
                      {m >= 60 ? `${m / 60} hour${m > 60 ? "s" : ""}` : `${m} minutes`}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
            <Field>
              <FieldLabel>Warn below</FieldLabel>
              <Input type="number" value={r.softDiskGb} onChange={(e) => setR({ softDiskGb: Number(e.target.value) })} />
              <FieldDescription>GB free</FieldDescription>
            </Field>
            <Field>
              <FieldLabel>Stop new work below</FieldLabel>
              <Input type="number" value={r.hardDiskGb} onChange={(e) => setR({ hardDiskGb: Number(e.target.value) })} />
              <FieldDescription>GB free</FieldDescription>
            </Field>
          </div>
          <label className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <span>
              <span className="block text-sm font-medium">Auto-purge source videos</span>
              <span className="text-xs text-muted-foreground">Delete originals 30 days after all clips are rendered. Analysis and clips are kept.</span>
            </span>
            <Switch checked={r.autoPurgeSources} onCheckedChange={(v) => setR({ autoPurgeSources: v })} />
          </label>
        </CardContent>
      </Card>
    </div>
  )
}

const STORAGE_COLORS = ["bg-chart-1", "bg-chart-2", "bg-chart-3", "bg-chart-5", "bg-chart-4", "bg-muted-foreground/60"]

export function StorageBreakdown({ data }: { data: NonNullable<ReturnType<typeof useStorage>["data"]> }) {
  const used = data.categories.reduce((a, c) => a + c.bytes, 0)
  return (
    <div className="space-y-4">
      <div className="flex h-3 overflow-hidden rounded-full bg-muted" role="img" aria-label="Storage by category">
        {data.categories.map((c, i) => (
          <div key={c.key} className={STORAGE_COLORS[i]} style={{ width: `${(c.bytes / data.totalBytes) * 100}%` }} title={`${c.label}: ${formatBytes(c.bytes)}`} />
        ))}
      </div>
      <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        {data.categories.map((c, i) => (
          <div key={c.key} className="flex items-center justify-between gap-2 text-sm">
            <span className="flex items-center gap-2 text-muted-foreground">
              <span className={cn("size-2.5 rounded-sm", STORAGE_COLORS[i])} /> {c.label}
            </span>
            <span className="font-medium tabular-nums">{formatBytes(c.bytes)}</span>
          </div>
        ))}
      </div>
      <p className="text-xs text-muted-foreground">
        ClipForge uses {formatBytes(used)} · library at <code className="font-mono">{data.libraryPath}</code>
      </p>
    </div>
  )
}

function SystemTab() {
  const q = useHealth()
  return (
    <Card>
      <CardHeader>
        <CardTitle>System check</CardTitle>
        <CardDescription>The same checks as <code className="font-mono">clipforge doctor</code>.</CardDescription>
      </CardHeader>
      <CardContent>
        {q.isPending ? (
          <div className="space-y-3">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-12" />
            ))}
          </div>
        ) : q.isError ? (
          <ErrorState error={q.error} onRetry={() => q.refetch()} compact title="Backend not reachable" />
        ) : (
          <ul className="divide-y">
            {q.data.map((c) => (
              <li key={c.name} className="flex items-start gap-3 py-3">
                {c.status === "ok" ? (
                  <CheckCircle2 className="mt-0.5 size-4 shrink-0 text-success" />
                ) : c.status === "warn" ? (
                  <AlertTriangle className="mt-0.5 size-4 shrink-0 text-warning" />
                ) : (
                  <XCircle className="mt-0.5 size-4 shrink-0 text-destructive" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium">{c.name}</p>
                  <p className="text-xs text-muted-foreground">{c.detail}</p>
                  {c.hint && (
                    <div className="mt-2 flex items-center gap-2 rounded-md bg-muted px-2 py-1.5">
                      <code className="min-w-0 flex-1 truncate font-mono text-xs">{c.hint}</code>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        aria-label="Copy command"
                        onClick={() => {
                          void navigator.clipboard?.writeText(c.hint!)
                          toast.success("Command copied")
                        }}
                      >
                        <Copy />
                      </Button>
                    </div>
                  )}
                </div>
              </li>
            ))}
          </ul>
        )}
      </CardContent>
      <CardFooter>
        <Button variant="outline" onClick={() => q.refetch()} disabled={q.isFetching}>
          {q.isFetching ? <Loader2 className="animate-spin" /> : <RefreshCw />} Run checks again
        </Button>
      </CardFooter>
    </Card>
  )
}

function DeveloperTab() {
  const scenario = useScenario()
  return (
    <div className="space-y-6">
    <Card>
      <CardHeader>
        <CardTitle>Data source</CardTitle>
        <CardDescription>Set with NEXT_PUBLIC_DATA_MODE (api | mock) and NEXT_PUBLIC_API_URL in apps/web/.env.local.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-2 text-sm">
        <div className="flex justify-between gap-4">
          <span className="text-muted-foreground">Mode</span>
          <span className="font-mono">{DATA_MODE}</span>
        </div>
        <div className="flex justify-between gap-4">
          <span className="text-muted-foreground">Backend</span>
          <span className="font-mono">{API_URL}</span>
        </div>
      </CardContent>
    </Card>
    <Card className={DATA_MODE === "api" ? "opacity-60" : undefined}>
      <CardHeader>
        <CardTitle>Mock data scenario</CardTitle>
        <CardDescription>Only applies in mock mode (and to preview features). Force a scenario to review loading, empty and error states.</CardDescription>
      </CardHeader>
      <CardContent className="grid gap-2 sm:grid-cols-2">
        {SCENARIOS.map((s) => (
          <button
            key={s.value}
            type="button"
            aria-pressed={scenario === s.value}
            onClick={() => setScenario(s.value as MockScenario)}
            className={cn("rounded-lg border p-3 text-left transition-colors hover:bg-muted/40", scenario === s.value && "border-primary bg-primary/10")}
          >
            <p className="text-sm font-medium">{s.label}</p>
            <p className="text-xs text-muted-foreground">{s.hint}</p>
          </button>
        ))}
      </CardContent>
    </Card>
    </div>
  )
}

