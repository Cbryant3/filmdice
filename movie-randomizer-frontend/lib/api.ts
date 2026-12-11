import type { Filters, Genre, InteractionRecord, Movie, UserPreferences } from "./types"

const BASE = (() => {
  // In production, always use the deployed backend URL from the environment.
  // Set NEXT_PUBLIC_API_URL to your backend's public HTTPS address
  // (e.g. https://filmdice-api.up.railway.app) in your host's env settings.
  const env = process.env.NEXT_PUBLIC_API_URL
  if (env) return env.replace(/\/$/, "") // trim any trailing slash

  // Local development fallback only. If you open the dev site from a phone
  // on your LAN, this points at the backend on the same host, port 8000.
  if (typeof window !== "undefined") return `http://${window.location.hostname}:8000`
  return "http://localhost:8000"
})()

// The backend sleeps on free hosting and can take up to a minute to wake.
// Every request first waits (once per page load) for /health to answer, with
// a long timeout, so the first roll doesn't time out during a cold start.
let awake: Promise<void> | null = null

export function ensureAwake(): Promise<void> {
  if (!awake) {
    awake = (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 90_000)
      try {
        const res = await fetch(`${BASE}/health`, { signal: controller.signal })
        if (!res.ok) throw new Error(String(res.status))
      } catch {
        awake = null // let the next request try waking it again
      } finally {
        clearTimeout(timer)
      }
    })()
  }
  return awake
}

// ---- Proof of identity for signed-in users ----
// Signed-in users' IDs start with "google:". The API only lets those accounts
// be read or changed with a short-lived token from our own /api/backend-token
// route, which checks the sign-in session. Anonymous IDs need no token.

const isSignedInId = (userId?: string) => !!userId && userId.startsWith("google:")

let tokenCache: { userId: string; token: string; expiresAt: number } | null = null
let tokenPending: Promise<string | null> | null = null

async function getApiToken(userId: string, refresh = false): Promise<string | null> {
  if (!refresh && tokenCache && tokenCache.userId === userId && Date.now() < tokenCache.expiresAt) {
    return tokenCache.token
  }
  if (!tokenPending) {
    tokenPending = (async () => {
      try {
        const res = await fetch("/api/backend-token", { cache: "no-store" })
        if (!res.ok) return null
        const data = (await res.json()) as { token: string | null; expiresIn?: number }
        if (!data.token) return null
        // Refresh a minute early so a token never expires mid-request.
        const lifetimeMs = ((data.expiresIn ?? 900) - 60) * 1000
        tokenCache = { userId, token: data.token, expiresAt: Date.now() + lifetimeMs }
        return data.token
      } catch {
        return null
      } finally {
        tokenPending = null
      }
    })()
  }
  return tokenPending
}

async function authHeaders(userId?: string, refresh = false): Promise<Record<string, string>> {
  if (!isSignedInId(userId)) return {}
  const token = await getApiToken(userId!, refresh)
  return token ? { Authorization: `Bearer ${token}` } : {}
}

/**
 * fetch() with a timeout, plus the signed-in user's token when userId is a
 * signed-in ID. If the API says the token is missing or stale, get a fresh
 * one and try once more.
 */
async function apiFetch(path: string, init: RequestInit = {}, userId?: string, timeoutMs = 15_000): Promise<Response> {
  await ensureAwake()
  const send = async (refresh: boolean) => {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    try {
      return await fetch(`${BASE}${path}`, {
        ...init,
        headers: {
          "Content-Type": "application/json",
          ...(await authHeaders(userId, refresh)),
          ...(init.headers as Record<string, string> | undefined),
        },
        signal: controller.signal,
      })
    } catch (err) {
      if ((err as Error).name === "AbortError") throw new Error("Request timed out")
      throw err
    } finally {
      clearTimeout(timer)
    }
  }
  const res = await send(false)
  if ((res.status === 401 || res.status === 403) && isSignedInId(userId)) return send(true)
  return res
}

async function req<T>(path: string, init?: RequestInit, userId?: string): Promise<T> {
  const res = await apiFetch(path, init, userId)
  if (!res.ok) {
    const body = await res.text()
    throw new Error(`${res.status} ${res.statusText}: ${body}`)
  }
  return res.json() as Promise<T>
}

export async function fetchRandomMovie(
  userId: string,
  filters: Filters = {},
  rerollMax = 10,
): Promise<Movie> {
  return req<Movie>("/random-movie", {
    method: "POST",
    body: JSON.stringify({ user_id: userId, filters, reroll_max: rerollMax }),
  }, userId)
}

export async function fetchGenres(): Promise<Genre[]> {
  const data = await req<{ genres: Genre[] }>("/genres")
  return data.genres
}

export async function fetchWatchlist(userId: string): Promise<InteractionRecord[]> {
  return req<InteractionRecord[]>(`/users/${encodeURIComponent(userId)}/history?status=liked`, undefined, userId)
}

export async function fetchWatched(userId: string): Promise<InteractionRecord[]> {
  return req<InteractionRecord[]>(`/users/${encodeURIComponent(userId)}/history?status=watched`, undefined, userId)
}

export async function fetchMovieById(id: number): Promise<Movie> {
  return req<Movie>(`/movies/${id}`)
}

export async function sendInteraction(
  userId: string,
  movieId: number,
  status?: "unseen" | "watched" | "liked" | "dropped",
  skip?: boolean,
  context?: "swipe" | "for_you",
): Promise<void> {
  await req("/interactions", {
    method: "POST",
    body: JSON.stringify({ user_id: userId, tmdb_movie_id: movieId, status, skip, context }),
  }, userId)
}

/** Anonymous engagement counter for the public stats page. Fire-and-forget. */
export function trackEvent(name: "trailer_play" | "watch_link"): void {
  fetch(`${BASE}/events`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name }),
    keepalive: true,
  }).catch(() => { /* stats are best-effort */ })
}

export async function fetchStats(): Promise<import("./types").PublicStats> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 75_000) // allow for a cold start
  try {
    const res = await fetch(`${BASE}/stats`, { signal: controller.signal })
    if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
    return res.json()
  } finally {
    clearTimeout(timer)
  }
}

/** Undo a swipe: the movie goes back to "shown but not swiped". */
export async function undoInteraction(
  userId: string,
  movieId: number,
  kind: "like" | "skip" | "watched",
  context: "swipe" | "for_you",
): Promise<void> {
  await req("/interactions/undo", {
    method: "POST",
    body: JSON.stringify({ user_id: userId, tmdb_movie_id: movieId, kind, context }),
  }, userId)
}

export async function deleteInteraction(userId: string, movieId: number): Promise<void> {
  await req(`/interactions/${encodeURIComponent(userId)}/${movieId}`, { method: "DELETE" }, userId)
}

export async function fetchForYou(userId: string, region?: string, rerollMax = 10): Promise<Movie | null> {
  const res = await apiFetch("/for-you", {
    method: "POST",
    body: JSON.stringify({ user_id: userId, region: region || "US", reroll_max: rerollMax }),
  }, userId)
  // 202 = not enough data yet — caller should fall back to regular random
  if (res.status === 202) return null
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`)
  return res.json() as Promise<Movie>
}

/** Permanently delete all swipe history and taste data stored for this user ID. */
export async function deleteUserData(userId: string): Promise<void> {
  const res = await apiFetch(`/users/${encodeURIComponent(userId)}`, { method: "DELETE" }, userId)
  if (!res.ok && res.status !== 404) throw new Error(`${res.status} ${res.statusText}`)
}

export async function fetchUserPreferences(userId: string): Promise<UserPreferences> {
  return req<UserPreferences>(`/users/${encodeURIComponent(userId)}/preferences`, undefined, userId)
}

export const posterUrl = (path: string | null, size = "w500") =>
  path ? `https://image.tmdb.org/t/p/${size}${path}` : null

export const logoUrl = (path: string | null) =>
  path ? `https://image.tmdb.org/t/p/w92${path}` : null
