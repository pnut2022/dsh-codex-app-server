import { basename, isAbsolute, relative, resolve } from 'node:path'
import { newInbox } from './messages.mjs'
import { usageChunk } from './turn.mjs'

export const isNative = (ctx, agent) =>
  !!agent && ctx.agentPresets?.composedPreset(agent.ctx) === 'codex-native'

// The DSH inbox owns delivery. Only the freshly claimed batch may start a
// native turn, even after a stop with no final assistant message.
const batches = new WeakMap()
export function nativeBatch(agent, messages) {
  batches.set(agent, messages)
}

function parse(value) {
  if (!value || typeof value.threadId !== 'string' || !value.threadId ||
      typeof value.cwd !== 'string' || !isAbsolute(value.cwd) || !Number.isSafeInteger(value.createdAt)) {
    throw Error('Invalid DSH native Codex thread binding.')
  }
  return value
}

// DSH owns the storage root, write ordering and durability. No transcript,
// credential or model response is copied into this index.
export function nativeStore(ctx) {
  let pending
  ctx.effect(() => () => pending?.then(domain => domain.close()))
  return async () => {
    pending ??= ctx.storageDomain.open({
      name: 'codex_native', version: 1, tables: { threads: { valueSchema: { parse } } }
    }).catch(error => { pending = undefined; throw error })
    return (await pending).table('threads')
  }
}

const modes = new Map([
  ['read-only', 'readOnly'], ['workspace-write', 'workspaceWrite'], ['danger-full-access', 'dangerFullAccess']
])

function permissions(agent) {
  const policy = agent.ctx.get('sandboxPolicy')
  const mode = policy?.overrideOf(agent.session) ?? policy?.defaultMode ?? 'read-only'
  if (!modes.has(mode)) throw Error('Unsupported DSH sandbox policy.')
  // Parent grants are not a license to elevate. Unattended children cannot
  // request an exception, even if a Codex user profile normally permits one.
  return { sandbox: mode, approvalPolicy: 'never' }
}

function check(start, spec, previous) {
  const { thread, sandbox, model, modelProvider, approvalPolicy, isolatedDynamicTools } = start
  if (!thread?.id || thread.ephemeral !== false || (previous && thread.id !== previous.threadId) ||
      !thread.cwd || relative(spec.cwd, thread.cwd) !== '' || isolatedDynamicTools ||
      model !== spec.model || modelProvider !== 'openai' || approvalPolicy !== 'never' ||
      sandbox?.type !== modes.get(spec.sandbox) ||
      (spec.sandbox !== 'danger-full-access' && sandbox.networkAccess !== false) ||
      sandbox.writableRoots?.some(root => relative(spec.cwd, root) !== '')) {
    throw Error('Codex did not confirm the native thread, workspace, model and permission boundary.')
  }
  return thread.id
}

// Only public progress and a short operation summary belong in a DSH status
// block. Never copy private reasoning, environment, raw shell output or patch
// bodies into it. DSH forwards only the final text block to the producer.
function operation(item, done) {
  const state = done ? item.status ?? 'done' : 'running'
  if (item.type === 'commandExecution') {
    const actions = item.commandActions ?? []
    const labels = actions.map(a => a.type === 'read' && a.path ? 'read ' + basename(a.path) : a.type)
      .filter(label => label && label !== 'unknown')
    return 'Shell · ' + state + (labels.length ? ' · ' + labels.slice(0, 3).join(', ') : '') +
      (done && item.exitCode != null ? ' · exit ' + item.exitCode : '')
  }
  if (item.type === 'fileChange') {
    const files = (item.changes ?? []).slice(0, 6).map(c => basename(c.path))
    return 'Files · ' + state + ' · ' + files.join(', ')
  }
  if (item.type === 'mcpToolCall') return 'MCP · ' + item.tool + ' · ' + state
  if (item.type === 'webSearch') return 'Web · ' + state
  if (item.type === 'contextCompaction') return 'Codex compaction · ' + state
}

// Send text even while Codex is silent (for example, during a long build).
// Keep a single reader on the pipe. Only claim an update after its ack.
// Attachments, queued follow-ups and stale-turn rejections stay with DSH.
function steering(agent, server, threadId, turnId, signal) {
  let pending, closed = false, seq = 0
  function pump() {
    if (closed || pending || signal.aborted) return
    const message = agent.inbox.nextStep[0]
    if (!['user', 'agent-message'].includes(message?.source?.kind) ||
        !message.content.length || message.content.some(b => b.type !== 'text')) return
    const input = message.content.map(({ text }) => ({ type: 'text', text }))
    const id = 'dsh-steer-' + (++seq)
    pending = { id, message }
    server.send({ id, method: 'turn/steer', params: { threadId, expectedTurnId: turnId, input } })
  }
  pump()
  const remove = agent.ctx.on('agent/inbox/inserted', event => {
    if (event.agent === agent) pump()
  })
  return {
    close() {
      if (!closed) remove()
      closed = true
    },
    accept(row) {
      if (!pending || row.id !== pending.id) return false
      const { message } = pending
      pending = undefined
      if (row.error || row.result?.turnId !== turnId) {
        this.close()
        return false
      }
      if (agent.inbox.remove(message.id)) agent.session.append('user/message', message, { surfaceOp: 'append' })
      pump()
      return true
    }
  }
}

export async function* nativeExchange(ctx, agent, options, cwd, open, signal, bindings, observeWindow) {
  const { session } = agent
  if (!cwd || !isAbsolute(cwd) || session.id !== options.sessionId) throw Error('Missing native Codex workspace or session.')
  const fresh = batches.get(agent)
  batches.delete(agent)
  const input = await newInbox(ctx, [], fresh ?? [], signal)
  if (!input.length) throw Error('Native Codex needs a new message. Refusing to repeat a previous request.')
  const table = await bindings()
  const previous = table.get(session.id)
  const createdAt = session.header.createdAt
  if (previous && (previous.createdAt !== createdAt || relative(previous.cwd, cwd) !== '')) {
    throw Error('The DSH identity or workspace changed. Start a new Codex engineer.')
  }
  if (!previous && options.messages.some(m => m.role === 'assistant')) {
    throw Error('Missing native thread binding. Start a new engineer instead of replaying completed commands.')
  }
  const spec = {
    cwd: resolve(cwd), model: options.model, allowProviderModelFallback: false,
    ...permissions(agent),
    config: { 'features.multi_agent': false, 'features.multi_agent_v2': false }
  }
  const server = await open(signal)
  let updates
  try {
    // Omit instruction/tool overrides. Native Codex loads its own project
    // context, local configuration, skills and built-in execution tools.
    const response = previous
      ? await server.rpc('thread/resume', { ...spec, threadId: previous.threadId, excludeTurns: true })
      : await server.rpc('thread/start', { ...spec, ephemeral: false })
    const threadId = check(response, spec, previous)
    if (!previous) await table.put(session.id, parse({ threadId, cwd: spec.cwd, createdAt }))
    signal.throwIfAborted()
    const { turn } = await server.rpc('turn/start', { threadId, input, effort: options.reasoningEffort })
    if (!turn?.id) throw Error('Missing native Codex turn ID.')
    server.bind(signal, { threadId, turnId: turn.id })
    const watch = () => server.watchdog(420000, 'No native Codex activity for seven minutes.')
    watch()
    let log = '', answer = '', usage
    updates = steering(agent, server, threadId, turn.id, signal)
    const commentary = new Set()
    function* progress(label) {
      if (!label || answer) return
      const text = (log ? '\n\n' : '') + label
      if (!log) yield { type: 'block-start', index: 0, blockType: 'reasoning' }
      log += text
      yield { type: 'reasoning-delta', index: 0, text }
    }
    function* output(text) {
      if (!text) return
      if (!answer) {
        updates.close()
        yield { type: 'block-end', index: 0, block: { type: 'reasoning', text: log } }
        yield { type: 'block-start', index: 1, blockType: 'text' }
      }
      answer += text
      yield { type: 'text-delta', index: 1, text }
    }
    yield* progress(previous ? 'Codex Native · 继续原线程' : 'Codex Native · 开始工作')
    while (true) {
      const row = await server.next()
      const { method, params: p, id } = row
      if (method && id != null) throw Error('Unexpected native Codex request: ' + method)
      if (updates.accept(row)) {
        server.refresh()
        yield* progress('Codex Native · 已收到追加要求')
        continue
      }
      if (p?.threadId !== threadId || (p.turnId && p.turnId !== turn.id)) continue
      server.refresh()
      if (method === 'turn/completed') {
        if (p.turn.id !== turn.id) continue
        if (p.turn.status !== 'completed') throw Error(p.turn.error?.message ?? p.turn.status)
        if (!answer.trim()) throw Error('Native Codex returned no final answer.')
        yield { type: 'block-end', index: 1, block: { type: 'text', text: answer } }
        if (usage) yield usageChunk(usage)
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (method === 'model/rerouted' && p.toModel !== options.model) throw Error('Unexpected Codex model change.')
      if (method === 'thread/tokenUsage/updated') {
        observeWindow(options.model, p.tokenUsage.modelContextWindow)
        usage = p.tokenUsage.last
      }
      if (method === 'item/started' || method === 'item/completed') {
        const done = method === 'item/completed'
        if (p.item.type === 'agentMessage') {
          if (p.item.phase === 'commentary') {
            commentary.add(p.item.id)
            if (done) yield* progress(p.item.text)
          } else if (done && !answer) yield* output(p.item.text)
        } else yield* progress(operation(p.item, done))
      }
      if (method === 'item/agentMessage/delta' && !commentary.has(p.itemId)) yield* output(p.delta)
    }
  } finally {
    updates?.close()
    server.close()
  }
}
