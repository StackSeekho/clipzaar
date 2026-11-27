/**
 * The single data-access surface for the UI.
 *
 * NEXT_PUBLIC_DATA_MODE:
 *  - "api"  (default) — projects, uploads, jobs, health, storage and usage come from
 *            the FastAPI backend. Features the backend doesn't implement yet
 *            (YouTube, live, clips, settings) stay on the mock and are labelled in the UI.
 *  - "mock" — everything runs on the in-memory mock (Phase 1 behaviour).
 */
import { httpApi } from "./http-client"
import { mockApi } from "./mock-client"

export type DataMode = "api" | "mock"
export const DATA_MODE: DataMode = process.env.NEXT_PUBLIC_DATA_MODE === "mock" ? "mock" : "api"
export const isMockMode = DATA_MODE === "mock"

export const api: typeof mockApi = isMockMode ? mockApi : { ...mockApi, ...httpApi }

/** Features that are still mock-only while running against the real backend. */
export const PREVIEW_FEATURES = {
  youtube: false, // implemented in Phase 3
  live: false, // live recording implemented in Phase 4A (real-time clipping comes later)
  clips: !isMockMode,
  settings: !isMockMode,
}

export { ApiError } from "./errors"
export { API_URL } from "./http-client"
export { parseYouTubeUrl } from "./mock-client"
export type { CreateProjectInput, LiveSuggestion, LiveTranscriptLine } from "@/lib/mock/db"
