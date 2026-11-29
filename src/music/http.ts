import { fetch } from "ags/fetch"

export function queryString(
  params: Record<string, string | number | boolean | undefined>,
): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`)
  }
  return parts.join("&")
}

// Single JSON entry point for every provider. Errors deliberately omit the
// URL so API keys, tokens and usernames cannot leak into logs.
export async function getJson<T>(
  url: string,
  headers?: Record<string, string>,
): Promise<T | null> {
  try {
    const res = await fetch(url, headers ? { headers } : undefined)
    if (!res || res.ok === false) return null
    const text = await res.text()
    const trimmed = text?.trim() ?? ""
    if (!trimmed || (!trimmed.startsWith("{") && !trimmed.startsWith("["))) return null
    return JSON.parse(trimmed) as T
  } catch (e) {
    console.error("music http:", e)
    return null
  }
}
