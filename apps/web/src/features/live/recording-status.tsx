import { Ban, CheckCircle2, CircleDashed, Clock, Loader2, Radio, RefreshCw, Save, Square, XCircle } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import type { Recording, RecordingStatus } from "@/lib/types"
import { cn } from "@/lib/utils"

const META: Record<RecordingStatus, { label: string; icon: React.ElementType; className: string; spin?: boolean; pulse?: boolean }> = {
  queued: { label: "Queued", icon: Clock, className: "bg-muted text-muted-foreground" },
  connecting: { label: "Connecting", icon: Loader2, className: "bg-info/15 text-info", spin: true },
  waiting: { label: "Waiting for stream", icon: CircleDashed, className: "bg-warning/15 text-warning", pulse: true },
  recording: { label: "Recording", icon: Radio, className: "bg-destructive text-white", pulse: true },
  reconnecting: { label: "Reconnecting", icon: RefreshCw, className: "bg-warning/15 text-warning", spin: true },
  stopping: { label: "Stopping", icon: Square, className: "bg-muted text-foreground" },
  finalizing: { label: "Saving", icon: Save, className: "bg-primary/15 text-primary", pulse: true },
  completed: { label: "Saved", icon: CheckCircle2, className: "bg-success/15 text-success" },
  failed: { label: "Failed", icon: XCircle, className: "bg-destructive/15 text-destructive" },
  cancelled: { label: "Cancelled", icon: Ban, className: "bg-muted text-muted-foreground" },
}

export function RecordingStatusBadge({ status, className }: { status: RecordingStatus; className?: string }) {
  const m = META[status]
  return (
    <Badge variant="secondary" className={cn("gap-1 border-0 font-medium", m.className, m.pulse && "animate-pulse", className)}>
      <m.icon className={cn(m.spin && "animate-spin")} />
      {m.label}
    </Badge>
  )
}

export const STOP_REASONS: Record<NonNullable<Recording["stopReason"]>, string> = {
  user: "Stopped by you",
  source_ended: "The stream ended",
  max_duration: "Reached the maximum duration",
  disk_low: "Stopped: disk nearly full",
  connection_lost: "The stream stopped responding",
}

export function formatClock(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`
}
