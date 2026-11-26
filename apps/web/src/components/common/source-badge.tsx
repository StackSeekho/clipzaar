import { FolderUp, MonitorPlay, Radio } from "lucide-react"
import type { SourceType } from "@/lib/types"
import { cn } from "@/lib/utils"

export const SOURCE_META: Record<SourceType, { label: string; icon: React.ElementType; className: string }> = {
  youtube: { label: "YouTube", icon: MonitorPlay, className: "text-red-400" },
  upload: { label: "Upload", icon: FolderUp, className: "text-sky-400" },
  live: { label: "Live stream", icon: Radio, className: "text-rose-400" },
}

export function SourceBadge({ source, className, showLabel = true }: { source: SourceType; className?: string; showLabel?: boolean }) {
  const meta = SOURCE_META[source]
  const Icon = meta.icon
  return (
    <span className={cn("inline-flex items-center gap-1.5 text-xs text-muted-foreground", className)}>
      <Icon className={cn("size-3.5", meta.className)} aria-hidden />
      {showLabel && meta.label}
    </span>
  )
}
