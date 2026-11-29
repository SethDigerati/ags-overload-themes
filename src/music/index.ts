import { env } from "../../config"
import { lastfm } from "./lastfm"
import { listenbrainz } from "./listenbrainz"
import type { MusicProvider } from "./model"

// Registry order is also the auto-selection order.
export const PROVIDERS: MusicProvider[] = [listenbrainz, lastfm]

let warned = false

// Explicit MUSIC_SOURCE always wins. An invalid or unconfigured explicit
// value is an error, not a reason to silently show a different service.
export function resolveSource(): MusicProvider | null {
  const requested = (env.MUSIC_SOURCE || "").trim().toLowerCase()

  if (requested) {
    const provider = PROVIDERS.find((p) => p.id === requested)
    if (provider?.isConfigured()) return provider
    if (!warned) {
      console.warn(`music: source "${requested}" is not configured`)
      warned = true
    }
    return null
  }

  const provider = PROVIDERS.find((p) => p.isConfigured())
  if (!provider && !warned) {
    console.warn("music: no provider configured")
    warned = true
  }
  return provider ?? null
}
