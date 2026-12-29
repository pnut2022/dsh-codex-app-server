import { connect, discover } from './server.mjs'
import { threadCache } from './threads.mjs'
import { exchange } from './turn.mjs'

export const name = 'dsh-codex-app-server'
export const inject = ['llm', 'agents', 'sessionTitle', 'attachments', 'workingDirectory']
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
      const iter = exchange(ctx, options, dir, open, controller.signal, threads, observeWindow)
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

export function apply(ctx) {
  ctx.llm.registerAdapter([provider], createAdapter(ctx))
  // Give new Codex chats a local title before DSH schedules an auxiliary model.
  ctx.on('agent/pre-step', ({ agent, modelSelection, messages }, next) => {
    if (modelSelection.provider === provider && !ctx.sessionTitle.get(agent.session)) {
      const first = messages.find(m => m.source?.kind === 'user')
      const line = first?.content.find(b => b.type === 'text')?.text ?? 'Codex'
      ctx.sessionTitle.rename(agent.session, Array.from(line.trim().replace(/\s+/g, ' ')).slice(0, 40).join(''))
    }
    return next()
  }, { prepend: true })
}
