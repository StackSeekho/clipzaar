import { cn } from "@/lib/utils"

const tones = {
  primary: "bg-primary",
  success: "bg-success",
  warning: "bg-warning",
  destructive: "bg-destructive",
  muted: "bg-muted-foreground/40",
  gradient: "bg-gradient-to-r from-chart-1 to-chart-5",
} as const

export type ProgressTone = keyof typeof tones

interface ProgressBarProps {
  value: number // 0..1
  tone?: ProgressTone
  size?: "xs" | "sm" | "md"
  animated?: boolean
  className?: string
  label?: string
}

/** Accessible progress bar with tone variants and an optional shimmer for active work. */
export function ProgressBar({ value, tone = "primary", size = "sm", animated, className, label }: ProgressBarProps) {
  const pct = Math.round(Math.min(1, Math.max(0, value)) * 100)
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
      className={cn(
        "relative w-full overflow-hidden rounded-full bg-muted",
        size === "xs" ? "h-1" : size === "sm" ? "h-1.5" : "h-2.5",
        className,
      )}
    >
      <div className={cn("h-full rounded-full transition-[width] duration-700 ease-out", tones[tone])} style={{ width: `${pct}%` }} />
      {animated && pct < 100 && (
        <div className="pointer-events-none absolute inset-0 animate-[shimmer_1.6s_linear_infinite] bg-gradient-to-r from-transparent via-white/25 to-transparent" />
      )}
    </div>
  )
}
