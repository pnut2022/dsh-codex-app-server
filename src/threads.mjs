import { createHash } from 'node:crypto'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const trace = message => {
  if (process.env.DSH_CODEX_DEBUG === '1') console.info('[dsh-codex-app-server] ' + message)
}

// Compare what the model saw, ignoring DSH's timestamps, provider metadata,
// transient progress and generated message IDs. Never trust session ID alone.
export function fingerprint(messages) {
  return digest(messages.filter(m => m.role !== 'system').map(m => [
    m.role, m.source?.kind === 'compact-checkpoint', m.toolCallId, !!m.isError,
    m.content.filter(b => b.type !== 'reasoning').map(b => {
      if (b.type === 'text') return ['text', b.text]
      if (b.type === 'tool-call') return [b.type, b.id, b.name, b.arguments]
      return b
    })
  ]))
}

export function identity(model, directory, persona, tools) {
  return digest([model, directory, persona, tools])
}

// Each preset owns its storage domain. DSH serializes and persists these
// bindings independently of the adapter process and the live thread cache.
export function bindingStore(ctx, name, parse) {
  let pending
  ctx.effect(() => () => pending?.then(domain => domain.close()))
  return async () => {
    pending ??= ctx.storageDomain.open({
      name, version: 1, tables: { threads: { valueSchema: { parse } } }
    }).catch(error => { pending = undefined; throw error })
    return (await pending).table('threads')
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
    if (entry.server.alive && entry.scope === scope && entry.history === fingerprint(prefix)) {
      trace('Continuing live thread.')
      return entry
    }
    trace('History or configuration changed. Replaying DSH history.')
    entry.server.close()
  }
  return { resume, park, close() { for (const key of idle.keys()) discard(key) } }
}
