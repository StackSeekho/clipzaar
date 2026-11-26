import type { Metadata } from "next"
import { UsageView } from "@/features/usage/usage-view"

export const metadata: Metadata = { title: "Daily usage" }

export default function UsagePage() {
  return <UsageView />
}
