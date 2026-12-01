import { env } from "../../config"
import { getLastfmState, lastfm, probeLastfm } from "./lastfm"
import { listenbrainz } from "./listenbrainz"
import type { MusicProvider } from "./model"

// Registry order is also the auto-selection order.
export const PROVIDERS: MusicProvider[] = [listenbrainz, lastfm]

let warned = false
let logged = false
let probedSource: string | null = null

// Explicit MUSIC_SOURCE always wins. An invalid or unconfigured explicit
// value is an error, not a reason to silently show a different service.
// Auto-selection additionally requires a passing capability probe, so a
// provider that is "configured" but rejects every call (Last.fm error 33) is
// skipped instead of becoming the silent default.
export async function resolveSource(): Promise<MusicProvider | null> {
  const requested = (env.MUSIC_SOURCE || "").trim().toLowerCase()

  if (requested) {
    const provider = PROVIDERS.find((p) => p.id === requested)
    if (!provider?.isConfigured()) {
      if (!warned) {
        console.warn(`music source: none (MUSIC_SOURCE="${requested}" is not configured)`)
        warned = true
      }
      return null
    }
    if (provider.probe && !(await provider.probe())) {
      if (!warned) {
        console.warn(
          `music source: ${provider.id} is configured but its API rejected the probe; ` +
            "keeping the explicit choice so the failure is visible",
        )
        warned = true
      }
    }
    if (!logged) {
      console.log(`music source: ${provider.id} (explicit)`)
      logged = true
    }
    return provider
  }

  for (const provider of PROVIDERS) {
    if (!provider.isConfigured()) continue
    const key = provider.id
    if (provider.probe && !(await provider.probe())) {
      if (probedSource !== key) {
        probedSource = key
        console.warn(`music source: ${key} failed its capability probe (skipped)`)
      }
      continue
    }
    if (!logged) {
      console.log(`music source: ${provider.id} (auto)`)
      logged = true
    }
    return provider
  }

  if (!warned) {
    console.warn("music source: none (no working provider)")
    warned = true
  }
  return null
}

// Music.tsx needs the capability state after an enrichment attempt; re-export
// so callers do not import the Last.fm module directly.
export { getLastfmState, probeLastfm }
