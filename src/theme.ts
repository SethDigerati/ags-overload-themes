import { colors } from "../config"

export function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace(/^#/, "")
  const full = value.length === 3
    ? value.split("").map((c) => c + c).join("")
    : value
  const n = Number.parseInt(full, 16)
  if (!Number.isFinite(n) || full.length !== 6) return [1, 1, 1]
  return [
    ((n >> 16) & 0xff) / 255,
    ((n >> 8) & 0xff) / 255,
    (n & 0xff) / 255,
  ]
}

export const accentRgb = hexToRgb(colors.yellow)
export const orangeRgb = hexToRgb(colors.orange)
