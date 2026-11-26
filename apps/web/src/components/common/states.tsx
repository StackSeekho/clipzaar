"use client"

import type { UseQueryResult } from "@tanstack/react-query"
import { AlertTriangle, RefreshCw, SearchX } from "lucide-react"
import { Button } from "@/components/ui/button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@/components/ui/empty"
import type { ApiError } from "@/lib/api/client"
import { cn } from "@/lib/utils"

interface EmptyStateProps {
  icon?: React.ElementType
  title: string
  description?: React.ReactNode
  action?: React.ReactNode
  className?: string
  compact?: boolean
}

export function EmptyState({ icon: Icon = SearchX, title, description, action, className, compact }: EmptyStateProps) {
  return (
    <Empty className={cn("border border-dashed bg-card/40", compact ? "py-8" : "py-14", className)}>
      <EmptyHeader>
        <EmptyMedia variant="icon" className="size-11 rounded-xl bg-primary/10 text-primary [&_svg:not([class*='size-'])]:size-5">
          <Icon />
        </EmptyMedia>
        <EmptyTitle className="text-base">{title}</EmptyTitle>
        {description && <EmptyDescription>{description}</EmptyDescription>}
      </EmptyHeader>
      {action && <EmptyContent>{action}</EmptyContent>}
    </Empty>
  )
}

interface ErrorStateProps {
  error: unknown
  onRetry?: () => void
  title?: string
  className?: string
  compact?: boolean
}

export function ErrorState({ error, onRetry, title = "Couldn't load this", className, compact }: ErrorStateProps) {
  const e = error as Partial<ApiError> | undefined
  return (
    <Empty className={cn("border border-destructive/30 bg-destructive/5", compact ? "py-8" : "py-14", className)} role="alert">
      <EmptyHeader>
        <EmptyMedia variant="icon" className="size-11 rounded-xl bg-destructive/15 text-destructive [&_svg:not([class*='size-'])]:size-5">
          <AlertTriangle />
        </EmptyMedia>
        <EmptyTitle className="text-base">{title}</EmptyTitle>
        <EmptyDescription>{e?.message ?? "An unexpected error occurred."}</EmptyDescription>
        {e?.code && <code className="mt-1 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">{e.code}</code>}
      </EmptyHeader>
      {onRetry && (
        <EmptyContent>
          <Button variant="outline" size="sm" onClick={onRetry}>
            <RefreshCw /> Try again
          </Button>
        </EmptyContent>
      )}
    </Empty>
  )
}

interface QueryViewProps<T> {
  query: UseQueryResult<T>
  loading: React.ReactNode
  isEmpty?: (data: T) => boolean
  empty?: React.ReactNode
  errorTitle?: string
  children: (data: T) => React.ReactNode
}

/** Renders loading / error / empty / data for a React Query result in one place. */
export function QueryView<T>({ query, loading, isEmpty, empty, errorTitle, children }: QueryViewProps<T>) {
  if (query.isPending) return <>{loading}</>
  if (query.isError) return <ErrorState error={query.error} onRetry={() => query.refetch()} title={errorTitle} />
  if (isEmpty?.(query.data) && empty) return <>{empty}</>
  return <>{children(query.data)}</>
}
