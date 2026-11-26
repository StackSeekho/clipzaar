import type { Metadata } from "next"
import { Suspense } from "react"
import { LiveImport } from "@/features/ingest/live-import"
import { PageSkeleton } from "@/components/common/page-skeleton"

export const metadata: Metadata = { title: "Capture a live stream" }

export default function LiveImportPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <LiveImport />
    </Suspense>
  )
}
