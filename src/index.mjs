import { connect, discover } from './server.mjs'
import { threadCache } from './threads.mjs'
import { exchange } from './turn.mjs'
import { nativeBatch, nativeExchange, nativeStore, isNative } from './native.mjs'
import { persistentPreset, persistentStore } from './persistent.mjs'

export const name = 'dsh-codex-app-server'
export const inject = ['llm', 'agents', 'sessionTitle', 'attachments', 'workingDirectory', 'agentPresets', 'tools', 'storageDomain']
const provider = 'codex-app-server'

// model/list does not report context capacity. Use a conservative DSH budget
// so its own compaction can run before the underlying thread fills up.
function describe(model, contextWindow = 131072) {
  const efforts = (model.supportedReasoningEfforts ?? []).map(({ reasoningEffort, description }) => ({
    id: reasoningEffort, name: reasoningEffort, description
  }))
  return {
    provider, id: model.model, name: model.displayName || model.model,
    inputModalities: (model.inputModalities ?? ['text']).filter(x => x === 'text' || x === 'image'),
    context: { contextWindow },
    ...(efforts.length ? { reasoning: { efforts, defaultEffort: model.defaultReasoningEffort } } : {})
  }
}

export function createAdapter(ctx, open = connect) {
  const active = new Map()
  const threads = threadCache()
  const bindings = nativeStore(ctx)
  const persistent = persistentStore(ctx, open)
  const windows = new Map()
  function observeWindow(model, value) {
    if (!Number.isSafeInteger(value) || value <= 0 || windows.get(model) === value) return
    windows.set(model, value)
    ctx.emit?.('llm/models-updated', provider)
  }
  let cache, expires = 0
  function catalog() {
    if (!cache || Date.now() >= expires) {
      expires = Date.now() + 60000
      cache = discover(open).then(models => models.map(model => describe(model, windows.get(model.model)))).catch(err => {
        expires = 0
        throw err
      })
    }
    return cache
  }
  async function resolveModel(id, model, signal) {
    signal?.throwIfAborted()
    const entry = (await catalog()).find(m => m.provider === id && m.id === model)
    signal?.throwIfAborted()
    if (!entry) throw Error('Model unavailable in local Codex: ' + model)
    return windows.has(model) ? { ...entry, context: { contextWindow: windows.get(model) } } : entry
  }

  function release(key) {
    const turn = active.get(key)
    if (!turn) return
    active.delete(key)
    turn.controller.abort()
    void turn.iter.return().catch(() => {})
  }
  ctx.effect(() => () => {
    for (const key of active.keys()) release(key)
    threads.close()
  })
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'idle') release(agent.session.id)
  }, { prepend: true })

  async function* stream(options) {
    // Auxiliary requests must never resume an unrelated paused tool call.
    const key = options.purpose || !options.sessionId ? Symbol() : options.sessionId
    if (persistent.isCompacting(key)) throw Error('Wait for Codex compaction to finish before sending another message.')
    let turn = active.get(key)
    if (turn?.busy) throw Error('A Codex step is already running for this session.')
    if (turn && turn.model !== options.model) {
      release(key)
      throw Error('Model changed during a tool call. Send a new message to continue.')
    }
    if (!turn) {
      const agent = options.sessionId && ctx.agents.get(options.sessionId)
      const dir = agent && ctx.workingDirectory.get(agent.session)
      const controller = new AbortController()
      const durable = !options.purpose && agent && ctx.agentPresets?.composedPreset(agent.ctx) === persistentPreset
        ? { store: persistent, session: agent.session } : undefined
      const iter = !options.purpose && isNative(ctx, agent)
        ? nativeExchange(ctx, agent, options, dir, open, controller.signal, bindings, observeWindow)
        : exchange(ctx, options, dir, open, controller.signal, threads, observeWindow, durable)
      turn = { controller, iter, model: options.model }
      active.set(key, turn)
    }
    turn.busy = true
    const abort = () => turn.controller.abort(options.signal.reason)
    options.signal?.addEventListener('abort', abort, { once: true })
    let waiting = false
    try {
      options.signal?.throwIfAborted()
      let next = await turn.iter.next(options)
      while (!next.done) {
        const chunk = next.value
        waiting = chunk.type === 'finish' && chunk.reason.kind === 'tool-calls'
        yield chunk
        if (waiting) return
        next = await turn.iter.next()
      }
    } finally {
      turn.busy = false
      options.signal?.removeEventListener('abort', abort)
      if ((!waiting || turn.controller.signal.aborted) && active.get(key) === turn) release(key)
    }
  }

  return {
    async compact({ agent, signal, rawInput }) {
      if (rawInput.trim()) return { kind: 'error', text: 'Usage: /compact' }
      if (active.has(agent.session.id) || agent.status && agent.status !== 'idle') {
        return { kind: 'error', text: 'Wait for the current turn to finish.' }
      }
      try {
        await persistent.compact(agent, signal)
        return { kind: 'success', text: 'Codex 已压缩上下文，DSH 聊天记录保留。' }
      } catch (error) {
        return { kind: 'error', text: error.message }
      }
    },
    providerInfo: id => ({ id, name: 'Codex App Server · ChatGPT' }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    imageRequestTarget: (_provider, _model, i) => ({
      width: i.width, height: i.height, maxImageBytes: i.bytes, imageTargetBytes: i.bytes
    }),
    async listModels() {
      try { return await catalog() }
      catch (err) {
        console.warn('[dsh-codex-app-server] Model discovery failed:', err.message)
        return []
      }
    },
    resolveModel,
    async prepareCall(id, model, signal) {
      return { model: await resolveModel(id, model, signal), stream }
    },
    stream
  }
}

// In DSH 0.4 a child that used send_message as its final action also
// produces a notice with no answer. Only skip the exact receipt when
// this agent already answered that sender and has nothing else to do.
function answeredReceipt(session, messages) {
  if (messages.length !== 1) return false
  const { source, content } = messages[0]
  if (source?.kind !== 'subagent-settled' || source.stopReason !== 'completed' ||
      !source.senderSessionId || content.length !== 2 || content[1].type !== 'text' ||
      content[1].text !== 'It sent you a message just before finishing, so its closing message is omitted.') return false
  const history = session.deriveMessages()
  const reply = history.at(-1)
  const incoming = history.at(-2)?.source
  return incoming?.kind === 'agent-message' && incoming.senderSessionId === source.senderSessionId &&
    reply?.role === 'assistant' && reply.content.some(b => b.type === 'text' && b.text.trim()) &&
    !reply.content.some(b => b.type === 'tool-call')
}

export function apply(ctx) {
  const adapter = createAdapter(ctx)
  ctx.llm.registerAdapter([provider], adapter)
  ctx.on('dsh-codex/compact', invocation => {
    if (ctx.agentPresets.composedPreset(invocation.agent.ctx) === persistentPreset) {
      return adapter.compact(invocation)
    }
  })
  // Enforce the cap in DSH as well as hiding the recruitment tool from
  // children. Other presets retain their own delegation policy.
  ctx.on('agent/created', ({ agent }) => {
    const preset = ctx.agentPresets.composedPreset(agent.ctx)
    if (['codex-empty', persistentPreset].includes(preset) &&
        Math.max(agent.session.header.delegationDepth ?? 0, agent.options?.subagentDepth ?? 0) > 0) {
      agent.ctx.tools.restrict({ deny: ['subagent', 'interrupt_agent', 'wait_agent'] })
    }
  })
  // Give new Codex chats a local title before DSH schedules an auxiliary model.
  ctx.on('agent/pre-step', ({ agent, modelSelection, messages }, next) => {
    const preset = agent && ctx.agentPresets?.composedPreset(agent.ctx)
    if (preset === persistentPreset && modelSelection.provider !== provider) {
      throw Error('Empty Persistent requires the Codex App Server · ChatGPT provider.')
    }
    if (isNative(ctx, agent) && modelSelection.provider !== provider) {
      throw Error('Codex Native requires the Codex App Server · ChatGPT provider.')
    }
    if (isNative(ctx, agent)) nativeBatch(agent, messages)
    if (modelSelection.provider !== provider) return next()
    if (answeredReceipt(agent.session, messages) && ['codex-empty', persistentPreset].includes(preset)) {
      return Promise.resolve(next()).then(decision =>
        decision.kind === 'enter' && decision.messages.length === 1 && decision.messages[0] === messages[0]
          ? { ...decision, messages: [] } : decision)
    }
    if (!ctx.sessionTitle.get(agent.session)) {
      const first = messages.find(m => m.source?.kind === 'user')
      const line = first?.content.find(b => b.type === 'text')?.text ?? 'Codex'
      ctx.sessionTitle.rename(agent.session, Array.from(line.trim().replace(/\s+/g, ' ')).slice(0, 40).join(''))
    }
    return next()
  }, { prepend: true })
}
