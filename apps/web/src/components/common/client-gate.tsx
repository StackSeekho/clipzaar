"use client"

import { useSyncExternalStore } from "react"

const subscribe = () => () => {}

/** False on the server and during hydration, true afterwards. */
export function useHydrated() {
  return useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  )
}

/**
 * Renders `fallback` on the server and during hydration. All studio data is
 * fetched client-side from the local API, so cached query data must not be
 * rendered before hydration completes (it would not match the server HTML).
 */
export function ClientGate({ children, fallback = null }: { children: React.ReactNode; fallback?: React.ReactNode }) {
  return useHydrated() ? <>{children}</> : <>{fallback}</>
}
