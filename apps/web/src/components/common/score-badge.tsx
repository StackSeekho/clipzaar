import { Sparkles } from "lucide-react"
import { cn } from "@/lib/utils"

export function scoreTone(score: number) {
  if (score >= 80) return "text-success"
  if (score >= 60) return "text-primary"
  if (score >= 45) return "text-warning"
  return "text-muted-foreground"
}

export function ScoreBadge({ score, className, overlay }: { score: number; className?: string; overlay?: boolean }) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-xs font-semibold tabular-nums",
        overlay ? "bg-black/65 text-white backdrop-blur" : "bg-muted",
        !overlay && scoreTone(score),
        className,
      )}
      title="AI virality score (0–100)"
    >
      <Sparkles className={cn("size-3", overlay && scoreTone(score))} />
      {Math.round(score)}
    </span>
  )
}

/** Circular score gauge used on detail panels. */
export function ScoreRing({ score, size = 56 }: { score: number; size?: number }) {
  const r = (size - 6) / 2
  const c = 2 * Math.PI * r
  const pct = Math.max(0, Math.min(100, score)) / 100
  return (
    <div className="relative grid place-items-center" style={{ width: size, height: size }}>
      <svg width={size} height={size} className="-rotate-90">
        <circle cx={size / 2} cy={size / 2} r={r} strokeWidth={5} className="fill-none stroke-muted" />
        <circle
          cx={size / 2}
          cy={size / 2}
          r={r}
          strokeWidth={5}
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct)}
          className={cn("fill-none stroke-current transition-[stroke-dashoffset] duration-700", scoreTone(score))}
        />
      </svg>
      <span className="absolute font-heading text-sm font-semibold tabular-nums">{Math.round(score)}</span>
    </div>
  )
}
