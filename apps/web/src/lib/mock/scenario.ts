"use client"

import { useSyncExternalStore } from "react"

/**
 * Developer switch that forces every mock request into a given state, so
 * loading, empty and error UIs can be reviewed without a backend.
 */
export type MockScenario = "normal" | "slow" | "empty" | "error"

const KEY = "clipforge.mockScenario"
const listeners = new Set<() => void>()
let current: MockScenario = "normal"

if (typeof window !== "undefined") {
  try {
    const stored = window.localStorage.getItem(KEY) as MockScenario | null
    if (stored && ["normal", "slow", "empty", "error"].includes(stored)) current = stored
  } catch {
    /* storage unavailable */
  }
}

export function getScenario(): MockScenario {
  return current
}

export function setScenario(next: MockScenario) {
  current = next
  try {
    window.localStorage.setItem(KEY, next)
  } catch {
    /* ignore */
  }
  listeners.forEach((l) => l())
}

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function useScenario(): MockScenario {
  return useSyncExternalStore(subscribe, getScenario, () => "normal")
}
