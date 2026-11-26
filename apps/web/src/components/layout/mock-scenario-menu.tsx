"use client"

import { FlaskConical } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { type MockScenario, setScenario, useScenario } from "@/lib/mock/scenario"
import { cn } from "@/lib/utils"
import { useHydrated } from "@/components/common/client-gate"

export const SCENARIOS: { value: MockScenario; label: string; hint: string }[] = [
  { value: "normal", label: "Normal", hint: "Seeded mock data" },
  { value: "slow", label: "Slow network", hint: "2s latency — see loading states" },
  { value: "empty", label: "Empty library", hint: "No projects or clips" },
  { value: "error", label: "Backend down", hint: "Every request fails" },
]

/** Phase 1 only: lets reviewers force loading / empty / error states. */
export function MockScenarioMenu() {
  const hydrated = useHydrated()
  const stored = useScenario()
  const scenario = hydrated ? stored : "normal"
  const active = scenario !== "normal"
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant={active ? "secondary" : "ghost"} size={active ? "sm" : "icon"} aria-label="Mock data scenario" className={cn(active && "text-warning")}>
          <FlaskConical className="size-4" />
          {active && <span className="hidden sm:inline">{SCENARIOS.find((s) => s.value === scenario)?.label}</span>}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel>Mock data scenario</DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuRadioGroup value={scenario} onValueChange={(v) => setScenario(v as MockScenario)}>
          {SCENARIOS.map((s) => (
            <DropdownMenuRadioItem key={s.value} value={s.value} className="flex-col items-start gap-0">
              <span>{s.label}</span>
              <span className="text-xs text-muted-foreground">{s.hint}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
