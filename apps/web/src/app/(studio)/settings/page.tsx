import type { Metadata } from "next"
import { Suspense } from "react"
import { PageSkeleton } from "@/components/common/page-skeleton"
import { SettingsView } from "@/features/settings/settings-view"

export const metadata: Metadata = { title: "Settings" }

export default function SettingsPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <SettingsView />
    </Suspense>
  )
}
