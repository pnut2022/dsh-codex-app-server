import { fingerprint, identity } from './threads.mjs'
import { newInbox, request, split, toolOutput, toolsFor } from './messages.mjs'
import { namespace } from './persistent.mjs'

// DSH uses the last sample for context pressure. Summing every prompt in
// a multi-tool turn would greatly overstate the live context.
export function usageChunk(usage) {
  const cached = usage.cachedInputTokens ?? 0
  const written = usage.cacheWriteInputTokens ?? 0
  return { type: 'usage', usage: {
    inputTokens: Math.max(0, usage.inputTokens - cached - written),
    cacheReadTokens: cached, outputTokens: usage.outputTokens,
    ...(written ? { cacheWriteTokens: written } : {}),
    ...(usage.reasoningOutputTokens ? { reasoningTokens: usage.reasoningOutputTokens } : {}),
    ...(usage.totalTokens === usage.inputTokens + usage.outputTokens ? { totalTokens: usage.totalTokens } : {})
  } }
}

function checkThread(start, model) {
  if (start.isolatedDynamicTools !== true || start.instructionSources?.length !== 0 ||
      start.sandbox?.type !== 'readOnly' || start.sandbox.networkAccess !== false ||
      start.modelProvider !== 'openai' || start.model !== model) {
    throw Error('Codex did not confirm the requested model and isolated tools. Check the Codex version and configuration.')
  }
  return start.thread.id
}

function lastCheckpoint(messages) {
  const checkpoint = messages.findLast(m => m.source?.kind === 'compact-checkpoint')
  return checkpoint?.source.compactionId ?? checkpoint?.id ?? checkpoint
}

// One Codex turn may span multiple DSH steps. Suspend at each tool request
// until the harness has applied its own permission policy and run the tool.
export async function* exchange(ctx, options, directory, open, signal, threads, observeWindow, durable) {
  const { persona, current } = split(options)
  const dynamicTools = toolsFor(options, directory)
  const scope = identity(options.model, directory, persona, dynamicTools)
  const key = options.sessionId
  const cached = !durable && !options.purpose && threads.resume(key, scope, options.messages.slice(0, current))
  let server = cached?.server, threadId = cached?.threadId, parked = false
  let transcript = options.messages
  const initialCheckpoint = lastCheckpoint(transcript)
  try {
    let binding
    if (durable) {
      if (persona) throw Error('Empty Persistent requires an empty DSH persona.')
      server = await open(signal)
      binding = await durable.store.attach(server, durable.agent, directory, options, current, dynamicTools)
      threadId = binding.threadId
    }
    const { history, input } = await request(ctx, options, cached ? current : binding?.skip, durable ? namespace : undefined)
    if (binding) await binding.begin()
    else if (cached) server.bind(signal)
    else {
      server = await open(signal)
      const start = await server.rpc('thread/start', {
        cwd: server.cwd, model: options.model, allowProviderModelFallback: false, ephemeral: true,
        approvalPolicy: 'never', sandbox: 'read-only', isolatedDynamicTools: true, dynamicTools,
        environments: [], selectedCapabilityRoots: [], baseInstructions: persona, developerInstructions: ''
      })
      threadId = checkThread(start, options.model)
    }
    if (history.length) await server.rpc('thread/inject_items', { threadId, items: history })
    const startedTurn = await server.rpc('turn/start', {
      threadId, input, environments: [], effort: options.reasoningEffort,
      ...(binding && { additionalContext: binding.additionalContext })
    })
    if (durable) server.bind(signal, { threadId, turnId: startedTurn.turn.id })

    const waitForModel = () => server.watchdog(420000, 'No Codex activity for seven minutes. Check the connection and retry.')
    waitForModel()
    let text = '', usage, index = 0, activity = '', onlyUpdates = false
    const started = Date.now()
    let nextNotice = started + 30000
    // Only show elapsed time as status. Never replay reasoning as conversation.
    function* endActivity() {
      if (!activity) return
      yield { type: 'block-end', index, block: { type: 'reasoning', text: activity } }
      activity = ''
      index++
    }
    function* endText() {
      if (!text) return
      yield { type: 'block-end', index, block: { type: 'text', text } }
      text = ''
      onlyUpdates = false
      index++
    }
    const comments = new Set()
    const seenCalls = new Set()
    while (true) {
      const { id, method, params: p } = await server.next()
      if (method === 'item/tool/call' && id != null) {
        const tool = dynamicTools.find(t => t.name === p?.tool)
        if (p?.threadId !== threadId || !tool ||
            (durable ? p.namespace !== namespace : !!p.namespace) || !p.callId || seenCalls.has(p.callId)) {
          throw Error('Unexpected or duplicate tool request from Codex.')
        }
        seenCalls.add(p.callId)
        server.watchdog(0)
        const block = { type: 'tool-call', id: p.callId, name: p.tool, arguments: JSON.stringify(p.arguments) }
        yield* endActivity()
        yield* endText()
        yield { type: 'block-start', index, blockType: block.type }
        yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
        yield { type: 'block-end', index, block }
        const step = yield { type: 'finish', reason: { kind: 'tool-calls' } }
        signal.throwIfAborted()
        const inbox = await newInbox(ctx, transcript, step.messages, signal)
        transcript = step.messages
        const result = step.messages.findLast(m => m.role === 'tool' && m.toolCallId === p.callId)
        if (!result) throw Error('Missing DSH tool result. Stopped to avoid executing the command twice.')
        const contentItems = await toolOutput(ctx, result, signal)
        // The DSH wrapper catches parser exceptions and sometimes reports
        // only a numeric status. Diagnose without ever retrying a write.
        if (p.tool === 'pwsh' && /persistent PowerShell/i.test(tool.description) &&
            /[“”]/.test(p.arguments?.command) &&
            contentItems.some(item => /\[exit code: [1-9]\d*\]/.test(item.text))) {
          contentItems.push({ type: 'inputText', text: 'DSH PowerShell may have misparsed curly double quotes. Check for partial writes before retrying. Use [char]0x201C and [char]0x201D for literal curly quotes.' })
        }
        if (inbox.length) {
          if (!startedTurn?.turn?.id) throw Error('Codex did not provide a turn ID for incoming messages.')
          await server.rpc('turn/steer', { threadId, expectedTurnId: startedTurn.turn.id, input: inbox })
        }
        server.send({ id, result: { success: !result.isError, contentItems } })
        waitForModel()
        index = 0
        usage = undefined
        continue
      }
      if (p?.threadId !== threadId) continue
      const boundary = method === 'item/started' || method === 'item/completed'
      if (boundary || method?.endsWith('/delta') || method === 'thread/tokenUsage/updated' || method === 'turn/started') {
        server.refresh()
      }
      if (boundary && p.item?.type === 'reasoning' && !text && Date.now() >= nextNotice) {
        const seconds = Math.floor((Date.now() - started) / 1000)
        const note = (activity ? '\n' : '') + 'Codex · ' + seconds + ' s'
        if (!activity) yield { type: 'block-start', index, blockType: 'reasoning' }
        activity += note
        yield { type: 'reasoning-delta', index, text: note }
        nextNotice = Date.now() + 60000
      }
      if (boundary && p.item?.type === 'contextCompaction' && durable && !text) {
        const note = (activity ? '\n' : '') + (method === 'item/started' ? 'Codex · 压缩上下文' : 'Codex · 已压缩上下文')
        if (!activity) yield { type: 'block-start', index, blockType: 'reasoning' }
        activity += note
        yield { type: 'reasoning-delta', index, text: note }
      }
      if (method === 'item/started' && p.item.type === 'agentMessage' &&
          (p.item.phase === 'commentary' || (durable && p.item.delivery === 'async'))) {
        comments.add(p.item.id)
      }
      if (method === 'model/rerouted' && p.toModel !== options.model) {
        throw Error('Codex changed the selected model. Please select a supported model in DSH.')
      }
      if (method === 'thread/tokenUsage/updated') {
        observeWindow(options.model, p.tokenUsage.modelContextWindow)
        usage = p.tokenUsage.last
      }
      if (method === 'item/agentMessage/delta' && !comments.has(p.itemId) && p.delta) {
        yield* endActivity()
        if (!text) yield { type: 'block-start', index, blockType: 'text' }
        text += p.delta
        onlyUpdates = false
        yield { type: 'text-delta', index, text: p.delta }
      }
      if (method === 'item/completed' && p.item.type === 'agentMessage' &&
          p.item.phase !== 'commentary' && (!text || onlyUpdates) && p.item.text) {
        yield* endActivity()
        if (!text) yield { type: 'block-start', index, blockType: 'text' }
        onlyUpdates = durable && p.item.delivery === 'async'
        const delta = p.item.text + (onlyUpdates ? '\n\n' : '')
        text += delta
        yield { type: 'text-delta', index, text: delta }
      }
      if (method === 'turn/completed') {
        server.watchdog(0)
        yield* endActivity()
        if (p.turn.status !== 'completed') throw Error(p.turn.error?.message ?? p.turn.status)
        if (!text.trim()) throw Error('Codex returned no final text.')
        // DSH can commit a summary while a tool is running. Finish the tool
        // turn, but never cache its old context under the shortened history.
        const answer = { role: 'assistant', content: [{ type: 'text', text }] }
        if (binding) {
          signal.throwIfAborted()
          await binding.commit([...transcript, answer])
        } else if (!options.purpose && key && !signal.aborted && initialCheckpoint === lastCheckpoint(transcript)) {
          threads.park(key, { server, threadId, scope, history: fingerprint([...transcript, answer]) })
          parked = true
        }
        yield* endText()
        if (usage) yield usageChunk(usage)
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
    }
  } finally {
    if (!parked) server?.close()
  }
}
