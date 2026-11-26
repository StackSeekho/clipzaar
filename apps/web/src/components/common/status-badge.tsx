import { CheckCircle2, CircleDashed, Clock, Loader2, Radio, Ban, XCircle, Download, Film, EyeOff } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import type { ClipStatus, JobStatus, ProjectStatus } from "@/lib/types"
import { cn } from "@/lib/utils"

type Tone = "neutral" | "info" | "success" | "warning" | "danger" | "live" | "primary"

const toneClass: Record<Tone, string> = {
  neutral: "bg-muted text-muted-foreground",
  info: "bg-info/15 text-info",
  success: "bg-success/15 text-success",
  warning: "bg-warning/15 text-warning",
  danger: "bg-destructive/15 text-destructive",
  live: "bg-destructive text-white",
  primary: "bg-primary/15 text-primary",
}

function Pill({ tone, icon: Icon, label, spin, className }: { tone: Tone; icon: React.ElementType; label: string; spin?: boolean; className?: string }) {
  return (
    <Badge variant="secondary" className={cn("gap-1 border-0 font-medium", toneClass[tone], className)}>
      <Icon className={cn(spin && "animate-spin")} />
      {label}
    </Badge>
  )
}

export function ProjectStatusBadge({ status, className }: { status: ProjectStatus; className?: string }) {
  switch (status) {
    case "ready":
      return <Pill tone="success" icon={CheckCircle2} label="Ready" className={className} />
    case "processing":
      return <Pill tone="primary" icon={Loader2} label="Processing" spin className={className} />
    case "queued":
      return <Pill tone="neutral" icon={Clock} label="Queued" className={className} />
    case "failed":
      return <Pill tone="danger" icon={XCircle} label="Failed" className={className} />
    case "cancelled":
      return <Pill tone="neutral" icon={Ban} label="Cancelled" className={className} />
    case "live":
      return <Pill tone="live" icon={Radio} label="Live" className={cn("animate-pulse", className)} />
  }
}

export function JobStatusBadge({ status }: { status: JobStatus }) {
  switch (status) {
    case "preparing":
      return <Pill tone="info" icon={Loader2} label="Preparing" spin />
    case "processing":
      return <Pill tone="primary" icon={Loader2} label="Processing" spin />
    case "queued":
      return <Pill tone="neutral" icon={CircleDashed} label="Queued" />
    case "completed":
      return <Pill tone="success" icon={CheckCircle2} label="Completed" />
    case "failed":
      return <Pill tone="danger" icon={XCircle} label="Failed" />
    case "cancelled":
      return <Pill tone="neutral" icon={Ban} label="Cancelled" />
  }
}

export function ClipStatusBadge({ status }: { status: ClipStatus }) {
  switch (status) {
    case "rendered":
      return <Pill tone="success" icon={Film} label="Rendered" />
    case "exported":
      return <Pill tone="info" icon={Download} label="Exported" />
    case "rendering":
      return <Pill tone="primary" icon={Loader2} label="Rendering" spin />
    case "selected":
      return <Pill tone="neutral" icon={CircleDashed} label="Not rendered" />
    case "discarded":
      return <Pill tone="neutral" icon={EyeOff} label="Discarded" />
  }
}
