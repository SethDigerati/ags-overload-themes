import { env } from "../../config"
import { lastfm } from "./lastfm"
import { listenbrainz } from "./listenbrainz"
import type { MusicProvider } from "./model"

// Registry order is also the auto-selection order.
export const PROVIDERS: MusicProvider[] = [listenbrainz, lastfm]

let warned = false
let logged = false

// Explicit MUSIC_SOURCE always wins. An invalid or unconfigured explicit
// value is an error, not a reason to silently show a different service.
export function resolveSource(): MusicProvider | null {
  const requested = (env.MUSIC_SOURCE || "").trim().toLowerCase()

  if (requested) {
    const provider = PROVIDERS.find((p) => p.id === requested)
    if (provider?.isConfigured()) {
      if (!logged) {
        console.log(`music source: ${provider.id} (explicit)`)
        logged = true
      }
      return provider
    }
    if (!warned) {
      console.warn(`music source: none (MUSIC_SOURCE="${requested}" is not configured)`)
      warned = true
    }
    return null
  }

  const provider = PROVIDERS.find((p) => p.isConfigured())
  if (provider) {
    if (!logged) {
      console.log(`music source: ${provider.id} (auto)`)
      logged = true
    }
    return provider
  }
  if (!warned) {
    console.warn("music source: none (no provider configured)")
    warned = true
  }
  return null
}
