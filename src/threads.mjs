import { createHash } from 'node:crypto'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const trace = message => {
  if (process.env.DSH_CODEX_DEBUG === '1') console.info('[dsh-codex-app-server] ' + message)
}

// Compare what the model saw, ignoring DSH's timestamps, provider metadata,
// transient progress and generated message IDs. Never trust session ID alone.
export function fingerprint(messages) {
  return digest(messages.filter(m => m.role !== 'system').map(m => [
    m.role, m.toolCallId, !!m.isError, m.content.filter(b => b.type !== 'reasoning').map(b => {
      if (b.type === 'text') return ['text', b.text]
      if (b.type === 'tool-call') return [b.type, b.id, b.name, b.arguments]
      return b
    })
  ]))
}

export function identity(model, directory, persona, tools) {
  return digest([model, directory, persona, tools])
}

// App Server retains the compacted state inside the loaded thread. The
// independent, readable DSH checkpoint is also needed for restarts and forks.
async function compact(entry, signal) {
  const { server, threadId } = entry
  server.bind(signal)
  try {
    await server.rpc('thread/compact/start', { threadId })
    server.watchdog(120000, 'Codex compaction timed out.')
    let completed = false
    while (true) {
      const { method, params, id } = await server.next()
      if (method && id != null) throw Error('Unexpected server request during compaction.')
      if (params?.threadId !== threadId) continue
      if (method === 'item/completed' && params.item.type === 'contextCompaction') completed = true
      if (method === 'turn/completed') {
        if (!completed || params.turn.status !== 'completed') throw Error('Codex did not confirm compaction.')
        trace('Native thread compaction completed.')
        return entry
      }
    }
  } finally {
    server.watchdog(0)
    server.bind()
  }
}

export function threadCache() {
  const idle = new Map()
  const enabled = process.env.DSH_CODEX_REUSE !== '0'
  function take(key) {
    const entry = idle.get(key)
    if (entry) {
      clearTimeout(entry.timer)
      idle.delete(key)
    }
    return entry
  }
  function discard(key) { take(key)?.server.close() }
  function park(key, entry) {
    discard(key)
    if (!enabled || !key || !entry.server.alive) return entry.server.close()
    if (idle.size >= 4) discard(idle.keys().next().value)
    entry.server.bind()
    entry.timer = setTimeout(() => discard(key), 600000).unref()
    idle.set(key, entry)
  }
  function resume(key, scope, prefix) {
    const entry = take(key)
    if (!entry) return
    if (entry.server.alive && entry.scope === scope) {
      if (entry.summary) {
        const index = prefix.findIndex(m => m.role !== 'system')
        const checkpoint = prefix[index]
        if (checkpoint?.source?.kind === 'compact-checkpoint' &&
            checkpoint.content.some(b => b.type === 'text' && digest(b.text) === entry.summary)) {
          trace('Continuing native compacted thread.')
          return { ...entry, skip: index + 1 }
        }
      } else if (entry.history === fingerprint(prefix)) {
        trace('Continuing live thread.')
        return { ...entry, skip: prefix.length }
      }
    }
    trace('History or configuration changed. Replaying DSH history.')
    entry.server.close()
  }
  function checkpoint(key, model, prefix, signal) {
    if (process.env.DSH_CODEX_COMPACTION === 'dsh') return
    const entry = take(key)
    if (!entry) return
    if (entry.model !== model || entry.history !== fingerprint(prefix) || !entry.server.alive) {
      trace('Compaction span differs from the live thread. Using DSH only.')
      entry.server.close()
      return
    }
    // No raw items or secrets are exported. If either operation fails, the
    // native thread must never be associated with an uncommitted checkpoint.
    const pending = compact(entry, signal).catch(() => {
      trace('Native compaction unavailable. Using DSH checkpoint.')
      entry.server.close()
      return null
    })
    return {
      async save(text) {
        if (await pending && !signal.aborted && !idle.has(key)) {
          park(key, { ...entry, history: undefined, summary: digest(text) })
        } else entry.server.close()
      },
      close: () => entry.server.close()
    }
  }
  return { resume, park, checkpoint, close() { for (const key of idle.keys()) discard(key) } }
}
