import { env } from "../../config"
import { parseDisplayFields } from "./model"

function parseOnOff(raw: string | undefined): boolean {
  const value = (raw ?? "off").trim().toLowerCase()
  return value === "on" || value === "true" || value === "1" || value === "yes"
}

export const MUSIC_OPTIONS = {
  enrichFromLastfm: parseOnOff(env.MUSIC_ENRICH_FROM_LASTFM),
  show: parseDisplayFields(env.MUSIC_SHOW),
}
