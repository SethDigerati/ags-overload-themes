import GLib from "gi://GLib?version=2.0"
import Gio from "gi://Gio?version=2.0"
import Soup from "gi://Soup?version=3.0"

const DEFAULT_TIMEOUT_MS = 15_000
const decoder = new TextDecoder()

let sharedSession: Soup.Session | null = null

function session(): Soup.Session {
  if (!sharedSession) {
    const s = new Soup.Session()
    // Belt (libsoup timeout) and braces (GLib watchdog below): DNS, connect
    // and a stalled body all have to fail instead of hanging a poll forever.
    s.timeout = 15
    s.idle_timeout = 30
    sharedSession = s
  }
  return sharedSession
}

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

export type HttpResponse = {
  ok: boolean
  status: number
  bytes: Uint8Array | null
  error?: string
}

// `ags/fetch` parses URLs with GLib.UriFlags.NONE, which decodes `%xx` before
// the request is built: `term=Radiohead%20Creep` arrives as a raw space and
// iTunes/Last.fm answer HTTP 400 (a `+` survives, which is why some URLs
// worked). Soup.Message keeps the URI encoded, so every request with an
// escaped query string must go through here. Unescaped URLs may still use
// `ags/fetch`.
export function httpGet(
  url: string,
  headers?: Record<string, string>,
  timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<HttpResponse> {
  return new Promise((resolve) => {
    let settled = false
    let watchdog = 0

    const finish = (result: HttpResponse): void => {
      if (settled) return
      settled = true
      if (watchdog) {
        GLib.source_remove(watchdog)
        watchdog = 0
      }
      resolve(result)
    }

    let msg: Soup.Message | null = null
    try {
      msg = Soup.Message.new("GET", url)
    } catch {
      msg = null
    }
    if (!msg) {
      finish({ ok: false, status: 0, bytes: null, error: "invalid url" })
      return
    }

    for (const [name, value] of Object.entries(headers ?? {})) {
      if (value) msg.get_request_headers().append(name, value)
    }

    const cancellable = new Gio.Cancellable()
    watchdog = GLib.timeout_add(GLib.PRIORITY_DEFAULT, timeoutMs, () => {
      watchdog = 0
      try {
        cancellable.cancel()
      } catch {
        /* already finished */
      }
      finish({ ok: false, status: 0, bytes: null, error: "timeout" })
      return GLib.SOURCE_REMOVE
    })

    try {
      session().send_and_read_async(
        msg,
        GLib.PRIORITY_DEFAULT,
        cancellable,
        (sess, res) => {
          let bytes: Uint8Array | null = null
          try {
            const body = sess.send_and_read_finish(res)
            const data = body?.get_data()
            // Copy: the GBytes owns its buffer and may free it after this.
            bytes = data && data.length > 0 ? new Uint8Array(data) : null
          } catch (e) {
            finish({
              ok: false,
              status: 0,
              bytes: null,
              error: settled ? "timeout" : String(e),
            })
            return
          }
          const status = msg!.get_status()
          finish({ ok: status >= 200 && status < 300, status, bytes })
        },
      )
    } catch (e) {
      finish({ ok: false, status: 0, bytes: null, error: String(e) })
    }
  })
}

export async function httpGetText(
  url: string,
  headers?: Record<string, string>,
  timeoutMs?: number,
): Promise<HttpResponse & { text: string }> {
  const res = await httpGet(url, headers, timeoutMs)
  return { ...res, text: res.bytes ? decoder.decode(res.bytes) : "" }
}

export type JsonResponse<T> = {
  ok: boolean
  status: number
  data: T | null
  error?: string
}

export async function httpGetJson<T>(
  url: string,
  headers?: Record<string, string>,
  timeoutMs?: number,
): Promise<JsonResponse<T>> {
  const res = await httpGet(url, headers, timeoutMs)
  if (res.status === 0) {
    return { ok: false, status: 0, data: null, error: res.error ?? "network error" }
  }

  const text = res.bytes ? decoder.decode(res.bytes).trim() : ""
  let data: T | null = null
  let parsed = false
  if (text) {
    try {
      data = JSON.parse(text) as T
      parsed = true
    } catch {
      /* not json */
    }
  }

  if (res.ok) {
    if (parsed) return { ok: true, status: res.status, data }
    return {
      ok: false,
      status: res.status,
      data: null,
      error: text ? "invalid json" : "empty body",
    }
  }
  // Error payloads (Last.fm error 33, API 401 bodies) still carry the reason;
  // keep the parsed body so callers can surface it instead of "HTTP 403".
  return {
    ok: false,
    status: res.status,
    data,
    error: res.error ?? `HTTP ${res.status}`,
  }
}
