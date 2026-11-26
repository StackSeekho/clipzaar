import { Skeleton } from "@/components/ui/skeleton"
import { PageContainer } from "./page-header"

/** Generic route-level loading skeleton (used by loading.tsx and Suspense fallbacks). */
export function PageSkeleton() {
  return (
    <PageContainer aria-busy>
      <div className="space-y-2">
        <Skeleton className="h-7 w-64" />
        <Skeleton className="h-4 w-96 max-w-full" />
      </div>
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-28 rounded-xl" />
        ))}
      </div>
      <Skeleton className="h-80 rounded-xl" />
    </PageContainer>
  )
}
