import type { Metadata } from "next"
import { Suspense } from "react"
import { PageSkeleton } from "@/components/common/page-skeleton"
import { LiveSourcePage } from "@/features/live/live-source-page"

export const metadata: Metadata = { title: "Record a live stream" }

export default function LiveImportPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <LiveSourcePage />
    </Suspense>
  )
}
