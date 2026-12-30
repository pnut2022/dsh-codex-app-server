import test from 'node:test'
import assert from 'node:assert/strict'
import { createAdapter, apply } from '../src/index.mjs'
import { request } from '../src/messages.mjs'
import { discover } from '../src/server.mjs'

const provider = 'codex-app-server'
const model = 'example-model'
const text = text => ({ type: 'text', text })
const user = value => ({ role: 'user', source: { kind: 'user' }, content: [text(value)] })
const options = {
  provider, model, sessionId: 'a', messages: [user('hello')],
  tools: [{ name: 'lookup', description: 'Query a table', parameters: { type: 'object' } }]
}
const event = (method, data, id) => ({ id, method, params: { threadId: 't', ...data } })
const call = event('item/tool/call', { tool: 'lookup', callId: 'one', arguments: { x: 1 } }, 8)
const done = [
  event('item/agentMessage/delta', { delta: 'OK' }),
  event('item/completed', { item: { type: 'agentMessage', text: 'OK' } }),
  event('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 12, cachedInputTokens: 7, outputTokens: 2 } } }),
  event('turn/completed', { turn: { status: 'completed' } })
]
const result = { role: 'tool', toolCallId: 'one', content: [text('result')] }
const collect = stream => Array.fromAsync(stream)

test('warn on silent PowerShell quote failures without modifying or repeating the command', async () => {
  const command = "Write-Output '“sample”'"
  const invocation = event('item/tool/call', { tool: 'pwsh', callId: 'one', arguments: { command } }, 8)
  const { run, servers } = setup({ events: [invocation, ...done] })
  const tools = [{ ...options.tools[0], name: 'pwsh', description: 'Run commands in a persistent PowerShell shell.' }]
  const chunks = await run({ tools })
  assert.equal(JSON.parse(chunks.find(c => c.type === 'block-end').block.arguments).command, command)
  await run({ tools, messages: [...options.messages, { ...result, content: [text('[exit code: 1]')] }] })
  assert.equal(servers[0].sent.length, 1)
  const items = servers[0].sent[0].result.contentItems
  assert.equal(items[0].text, '[exit code: 1]')
  assert.match(items[1].text, /partial writes/)
})

function setup(...scripts) {
  const events = {}, servers = []
  const ctx = {
    effect(fn) { this.dispose = fn() },
    on(key, cb) { events[key] = cb },
    agents: { get: () => ({ session: {} }) },
    workingDirectory: { get: () => 'work' },
    attachments: { async readImage() { return { ref: { mediaType: 'image/png' }, data: Buffer.from('fixture') } } }
  }
  const open = async signal => {
    const script = scripts.shift()
    assert.ok(script, 'an unexpected process was started')
    const queue = [...(script.events ?? done)]
    const server = {
      sent: [], calls: [], cwd: 'isolated', signal, alive: script.live ?? false,
      bind(next) { this.signal = next },
      async rpc(method, params) {
        this.calls.push(method)
        this[method] = params
        if (method === 'turn/start') return { turn: { id: 'turn-1' } }
        if (method === 'model/list') return { data: [{ model, displayName: 'Example', inputModalities: ['text', 'image', 'audio'] }] }
        if (method === 'thread/start') return {
          isolatedDynamicTools: true, instructionSources: [], thread: { id: 't' },
          sandbox: { type: 'readOnly', networkAccess: false }, modelProvider: 'openai', model,
          ...script.start
        }
      },
      async next() { assert.ok(queue.length); return queue.shift() },
      send(row) { this.sent.push(row) },
      watchdog(ms) { this.timer = ms },
      refresh() {},
      close() { this.closed = true; this.alive = false }
    }
    servers.push(server)
    return server
  }
  const adapter = createAdapter(ctx, open)
  return { adapter, servers, ctx, events, run: (overrides = {}) => collect(adapter.stream({ ...options, ...overrides })) }
}

test('provider does not select a model, install a preset or rename other providers', () => {
  const { ctx, events } = setup()
  ctx.llm = { registerAdapter(ids) { assert.deepEqual(ids, [provider]) } }
  apply(ctx)
  let next = false
  events['agent/pre-step']({ modelSelection: { provider: 'other' } }, () => { next = true })
  assert.ok(next)
})

test('catalog comes from Codex, omits unsupported modalities, and rejects missing models', async () => {
  const { adapter, servers } = setup({})
  const [list, resolved] = await Promise.all([adapter.listModels(), adapter.resolveModel(provider, model)])
  assert.equal(servers.length, 1)
  assert.ok(servers[0].closed)
  assert.equal(list[0].id, model)
  assert.deepEqual(resolved.inputModalities, ['text', 'image'])
  assert.ok(resolved.context.contextWindow > 65536)
  await assert.rejects(adapter.resolveModel(provider, 'missing'), /unavailable/)
})

test('pagination terminates on a repeated cursor and closes the process', async () => {
  let closed = false
  await assert.rejects(discover(async () => ({
    rpc: async () => ({ data: [], nextCursor: 'loop' }), close() { closed = true }
  })), /cursor/)
  assert.ok(closed)
})

test('a custom persona, its tools and reasoning effort reach the isolated thread', async () => {
  const { run, servers } = setup({})
  const messages = [{ role: 'system', content: [text('Design the numbers.')] }, ...options.messages]
  const output = await run({ messages, reasoningEffort: 'high' })
  const start = servers[0]['thread/start']
  assert.equal(start.baseInstructions, 'Design the numbers.')
  assert.equal(start.dynamicTools[0].name, 'lookup')
  assert.equal(start.ephemeral, true)
  assert.equal(start.allowProviderModelFallback, false)
  assert.equal(servers[0]['turn/start'].effort, 'high')
  assert.deepEqual(output.filter(e => e.type === 'text-delta').map(e => e.text), ['OK'])
  assert.deepEqual(output.at(-2).usage, { inputTokens: 5, cacheReadTokens: 7, outputTokens: 2 })
  assert.ok(servers[0].closed)
})

test('only the corresponding session can complete a tool call, even during compaction', async () => {
  const { run, servers } = setup({ events: [call, ...done] }, {}, {})
  assert.equal((await run()).at(-1).reason.kind, 'tool-calls')
  assert.equal(servers[0].timer, 0)
  await run({ sessionId: 'b' })
  await run({ purpose: 'compaction', messages: [...options.messages, { role: 'user', content: [text('summarize')] }] })
  assert.deepEqual(servers[2]['thread/start'].dynamicTools, [])
  assert.equal(servers[2]['turn/start'].input[0].text, 'summarize')
  assert.equal(servers[0].sent.length, 0)
  assert.equal((await run({ messages: [result] })).at(-1).reason.kind, 'stop')
  assert.deepEqual(servers[0].sent, [{ id: 8, result: { success: true, contentItems: [{ type: 'inputText', text: 'result' }] } }])
  assert.ok(servers.every(s => s.closed))
})

test('tool errors and images are forwarded in their original roles', async () => {
  const { ctx, run, servers } = setup({ events: [call, ...done] })
  const image = { type: 'image', attachment: {} }
  const failure = { ...result, isError: true, content: [image] }
  await run()
  await run({ messages: [failure] })
  assert.equal(servers[0].sent[0].result.success, false)
  assert.equal(servers[0].sent[0].result.contentItems[0].type, 'inputImage')
  const { history, input } = await request(ctx, { messages: [
    { role: 'developer', content: [text('checkpoint')] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'omit' }, { type: 'tool-call', id: 'one', name: 'lookup', arguments: '{}' }] },
    failure, { ...user('next'), content: [image] }
  ] })
  assert.equal(history[0].role, 'developer')
  assert.equal(history[1].type, 'function_call')
  assert.equal(history[2].type, 'function_call_output')
  assert.equal(history[2].output.at(-1).type, 'input_image')
  assert.equal(input[0].type, 'image')
  assert.doesNotMatch(JSON.stringify(history), /omit/)
})

test('unconfirmed isolation or model fallback stops before sending history', async () => {
  for (const start of [{ model: 'other' }, { isolatedDynamicTools: false }, { sandbox: { type: 'dangerFullAccess' } }, { instructionSources: ['external'] }]) {
    const { run, servers } = setup({ start })
    await assert.rejects(run(), /isolated/)
    assert.ok(servers[0].closed)
    assert.equal(servers[0]['turn/start'], undefined)
  }
})

test('unexpected tools, including calls during summarization, fail closed', async () => {
  for (const overrides of [{ tools: [] }, { purpose: 'compaction' }]) {
    const { run, servers } = setup({ events: [call] })
    await assert.rejects(run(overrides), /Unexpected/)
    assert.equal(servers[0].sent.length, 0)
    assert.ok(servers[0].closed)
  }
})

test('missing or repeated tool results cannot run the same request twice', async () => {
  const { run } = setup({ events: [call] }, { events: [call, call] })
  await run()
  await assert.rejects(run({ messages: [{ ...result, toolCallId: 'unrelated' }] }), /Missing/)
  await run()
  await assert.rejects(run({ messages: [result] }), /duplicate/)
})

test('idle and cancellation dispose pending work, a later message can start cleanly', async () => {
  const { run, servers, events } = setup({ events: [call] }, {})
  await run()
  events['agent/status']({ agent: { session: { id: 'a' } }, status: 'idle' })
  assert.ok(servers[0].signal.aborted)
  await assert.rejects(run({ signal: AbortSignal.abort() }), { name: 'AbortError' })
  await assert.rejects(run({ messages: [...options.messages, result] }), /fresh user/)
  assert.equal((await run()).at(-1).reason.kind, 'stop')
})

const ok = { role: 'assistant', content: [text('OK')] }
const compact = { purpose: 'compaction', messages: [...options.messages, ok, { role: 'user', content: [text('Summarize.')] }] }
const checkpoint = { role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'c1' }, content: [text('header'), text('OK'), text('tail')] }

test('one tool-free summary replaces a warm prefix and replays identically after restart', async () => {
  const { run, servers, ctx } = setup({ live: true }, {}, { live: true, events: [...done, ...done] })
  await run()
  await run(compact)
  assert.equal(servers.length, 2)
  assert.deepEqual(servers[0].calls, ['thread/start', 'turn/start'])
  assert.deepEqual(servers[1].calls, ['thread/start', 'thread/inject_items', 'turn/start'])
  assert.deepEqual(servers[1]['thread/start'].dynamicTools, [])
  assert.equal(servers[1]['turn/start'].input[0].text, 'Summarize.')
  assert.ok(servers[1].closed)

  const messages = [checkpoint, user('kept'), ok, user('recall')]
  await run({ messages })
  assert.ok(servers[0].closed)
  const history = servers[2]['thread/inject_items'].items
  assert.deepEqual(history.map(m => m.content.map(c => c.text)), [['header', 'OK', 'tail'], ['kept'], ['OK']])
  assert.equal(servers[2]['turn/start'].input[0].text, 'recall')
  await run({ messages: [...messages, ok, user('continue')] })
  assert.equal(servers.length, 3)
  ctx.dispose()
  assert.ok(servers.every(s => s.closed))

  const restarted = setup({})
  await restarted.run({ messages })
  assert.deepEqual(restarted.servers[0]['thread/inject_items'].items, history)
})

test('rejected or failed summaries leave the original thread reusable', async () => {
  const failed = event('turn/completed', { turn: { status: 'failed', error: { message: 'summary failed' } } })
  for (const events of [done, [failed]]) {
    const { run, servers, ctx } = setup({ live: true, events: [...done, ...done] }, { events })
    await run()
    if (events === done) await run(compact)
    else await assert.rejects(run(compact), /summary failed/)
    assert.ok(servers[1].closed)
    await run({ messages: [...options.messages, ok, user('next')] })
    assert.equal(servers.length, 2)
    assert.deepEqual(servers[0].calls, ['thread/start', 'turn/start', 'turn/start'])
    assert.equal(servers[0]['turn/start'].input[0].text, 'next')
    ctx.dispose()
  }
})

test('a checkpoint committed during a tool call retires the old thread after one result', async () => {
  const { run, servers } = setup({ live: true, events: [call, ...done] }, {}, {})
  await run()
  await run(compact)
  const messages = [checkpoint, result]
  await run({ messages })
  assert.equal(servers[0].sent.length, 1)
  assert.ok(servers[0].closed)
  await run({ messages: [...messages, ok, user('continue')] })
  assert.equal(servers[2]['thread/inject_items'].items[0].content[1].text, 'OK')
  assert.equal(servers[0].sent.length, 1)
})

test('reprojecting the same checkpoint during a tool call keeps the shortened thread reusable', async () => {
  const { run, servers, ctx } = setup({ live: true, events: [call, ...done, ...done] })
  const messages = [checkpoint, { ...user('lookup'), id: 'request' }]
  await run({ messages })
  const afterTool = [...structuredClone(messages), result]
  await run({ messages: afterTool })
  await run({ messages: [...afterTool, ok, user('again')] })
  assert.equal(servers.length, 1)
  assert.equal(servers[0].sent.length, 1)
  assert.equal(servers[0]['turn/steer'], undefined)
  ctx.dispose()
})

test('identical prefixes reuse a server, edits and tool changes invalidate it', async () => {
  for (const change of [{ messages: [user('edit'), ok, user('next')] }, { tools: [] }]) {
    const { run, servers } = setup({ live: true, events: [...done, ...done] }, {})
    await run()
    const messages = [...options.messages, ok, user('next')]
    await run({ messages })
    assert.equal(servers.length, 1)
    await run({ messages: [...messages, ok, user('third')], ...change })
    assert.equal(servers.length, 2)
    assert.ok(servers[0].closed)
  }
})

test('Codex capacity and cache accounting replace the initial estimate on the next call', async () => {
  const tokenUsage = { modelContextWindow: 200000, last: {
    inputTokens: 19, cachedInputTokens: 10, cacheWriteInputTokens: 1, outputTokens: 8, reasoningOutputTokens: 5, totalTokens: 27
  } }
  const { run, adapter } = setup({}, { events: [done[0], event('thread/tokenUsage/updated', { tokenUsage }), done.at(-1)] })
  await adapter.resolveModel(provider, model)
  const chunks = await run()
  assert.equal((await adapter.resolveModel(provider, model)).context.contextWindow, 200000)
  assert.deepEqual(chunks.at(-2).usage, {
    inputTokens: 8, cacheReadTokens: 10, cacheWriteTokens: 1, outputTokens: 8, reasoningTokens: 5, totalTokens: 27
  })
})

function notice(kind, value, id) {
  return { ...user(value), id, source: { kind } }
}

test('blank persona stays explicit even if DSH omits the system message', async () => {
  for (const body of [null, '', '  ']) {
    const { run, servers } = setup({})
    const system = { role: 'system', content: [text(body)] }
    await run({ messages: body === null ? options.messages : [system, ...options.messages] })
    const start = servers[0]['thread/start']
    assert.equal(start.baseInstructions, '')
    assert.equal(start.developerInstructions, '')
    assert.equal(start.isolatedDynamicTools, true)
  }
})

test('Empty restricts delegation controls for children only, including restored children', () => {
  const { ctx, events } = setup()
  ctx.llm = { registerAdapter() {} }
  ctx.agentPresets = { composedPreset: scope => scope.preset }
  apply(ctx)
  const calls = []
  for (const [preset, level, subagentDepth] of [
    ['standard', 1, 1], ['codex-empty', 0, 0], ['codex-empty', 1, 0], ['codex-empty', 0, 1]
  ]) {
    events['agent/created']({ agent: {
      ctx: { preset, tools: { restrict: args => calls.push(args.deny) } },
      options: { subagentDepth }, session: { header: { delegationDepth: level } }
    } })
  }
  assert.deepEqual(calls, Array(2).fill(['subagent', 'interrupt_agent', 'wait_agent']))
})

test('delegations, follow-ups and settlement notices each wake a fresh Codex turn', async () => {
  const { run, servers } = setup({}, {}, {})
  const history = []
  for (const [i, kind] of ['agent-message', 'agent-message', 'subagent-settled'].entries()) {
    history.push(notice(kind, 'payload-' + i, 'msg-' + i))
    await run({ messages: [...history, notice('runtime-context', 'scope', 'ctx')] })
    assert.deepEqual(servers[i]['turn/start'].input, [{ type: 'text', text: 'payload-' + i }])
    history.push(ok)
  }
  await assert.rejects(run({ messages: [...history, notice('runtime-context', 'snapshot', 'ctx')] }), /fresh user/)
})

test('agent inbox is delivered once before a pending tool resumes', async () => {
  const { run, servers } = setup({ events: [call, ...done] })
  const first = notice('user', 'check', 'msg-0')
  await run({ messages: [first] })
  await run({ messages: [
    structuredClone(first), result, notice('runtime-context', 'metadata', 'ctx'),
    notice('agent-message', 'update', 'msg-1'), notice('subagent-settled', 'done', 'msg-2')
  ] })
  assert.deepEqual(servers[0]['turn/steer'], {
    threadId: 't', expectedTurnId: 'turn-1',
    input: [{ type: 'text', text: 'update' }, { type: 'text', text: 'done' }]
  })
  assert.equal(servers[0].sent.length, 1)
})

test('only an already answered, empty settlement receipt is skipped', async () => {
  const { ctx, events } = setup()
  ctx.llm = { registerAdapter() {} }
  ctx.agentPresets = { composedPreset: () => 'codex-empty' }
  ctx.sessionTitle = { get: () => 'Chat' }
  apply(ctx)
  const inbox = notice('agent-message', 'result', 'm')
  inbox.source.senderSessionId = 'child'
  const receipt = notice('subagent-settled', 'completed', 'r')
  Object.assign(receipt.source, { senderSessionId: 'child', stopReason: 'completed' })
  receipt.content.push(text('It sent you a message just before finishing, so its closing message is omitted.'))
  async function run(messages, last = ok, extra = []) {
    const agent = { session: { deriveMessages: () => [inbox, last] } }
    const decision = await events['agent/pre-step']({ agent, modelSelection: { provider }, messages },
      () => ({ kind: 'enter', messages: [...messages, ...extra] }))
    return decision.messages.length
  }
  assert.equal(await run([receipt]), 0)
  assert.equal(await run([receipt, user('question')]), 2)
  assert.equal(await run([receipt], ok, [user('extra')]), 2)
  assert.equal(await run([receipt], { role: 'assistant', content: [{ type: 'tool-call' }] }), 1)
  assert.equal(await run([{ ...receipt, content: [text('completed'), text('real answer')] }]), 1)
  receipt.source.senderSessionId = 'different-child'
  assert.equal(await run([receipt]), 1)
})
