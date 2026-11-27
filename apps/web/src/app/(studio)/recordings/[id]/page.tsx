import { Suspense } from "react"
import { PageSkeleton } from "@/components/common/page-skeleton"
import { RecordingDetail } from "@/features/live/recording-detail"

export default function RecordingPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <RecordingDetail />
    </Suspense>
  )
}
