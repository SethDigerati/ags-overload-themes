// Minimal ListenBrainz Socket.IO/Engine.IO wire handling.
//
// ListenBrainz's web frontend connects to `/socket.io/`, emits
// `{"user": "<username>"}` on the default namespace, and listens for
// `playing_now` and `listen` events. GJS has no Socket.IO client, so this
// module only parses the small subset of Engine.IO frames needed here; the
// caller still refreshes over REST after an event.

export type ListenBrainzSocketAction =
  | { kind: "pong" }
  | { kind: "namespace-connect" }
  | { kind: "subscribe" }
  | { kind: "event"; event: string }

const PACKET_SEPARATOR = "\u001e"

export function parseListenBrainzSocketFrames(data: string): ListenBrainzSocketAction[] {
  const actions: ListenBrainzSocketAction[] = []

  for (const rawPacket of data.split(PACKET_SEPARATOR)) {
    const packet = rawPacket.trim()
    if (!packet) continue

    if (packet === "2") {
      actions.push({ kind: "pong" })
    } else if (packet.startsWith("0")) {
      actions.push({ kind: "namespace-connect" })
    } else if (packet.startsWith("40")) {
      actions.push({ kind: "subscribe" })
    } else if (packet.startsWith("42")) {
      try {
        const parsed: unknown = JSON.parse(packet.slice(2))
        if (Array.isArray(parsed) && typeof parsed[0] === "string") {
          actions.push({ kind: "event", event: parsed[0] })
        }
      } catch {
        // A partial/unexpected frame is ignored; REST polling resyncs.
      }
    }
  }

  return actions
}

export function listenBrainzSubscribeFrame(username: string): string {
  return `42["json",{"user":${JSON.stringify(username)}}]`
}
