import { Suspense } from "react"
import { PageSkeleton } from "@/components/common/page-skeleton"
import { ProjectDetail } from "@/features/projects/project-detail"

export default function ProjectPage() {
  return (
    <Suspense fallback={<PageSkeleton />}>
      <ProjectDetail />
    </Suspense>
  )
}
