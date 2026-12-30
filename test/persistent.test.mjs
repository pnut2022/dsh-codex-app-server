import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { createAdapter, apply } from '../src/index.mjs'
import { apply as installCompact } from '../src/compact.mjs'

const text = value => ({ type: 'text', text: value })
const user = value => ({ role: 'user', id: value, source: { kind: 'user' }, content: [text(value)] })
const answer = { role: 'assistant', content: [text('ok')] }
const tools = ['pwsh', 'read_image', 'subagent', 'list_agents', 'send_message', 'wait_agent', 'interrupt_agent']
  .map(name => ({ name, description: name, parameters: { type: 'object' } }))
const provider = 'codex-app-server'
const event = (method, params = {}, id) => ({ method, params: { threadId: 't', ...params }, id })
const item = fields => event('item/completed', { item: fields })
const done = event('turn/completed', { turn: { id: 'tr', status: 'completed' } })
const final = [item({ type: 'agentMessage', text: 'ok' }), done]
const compacted = [item({ type: 'contextCompaction' }), done]
const call = (tool, i, namespace = 'dsh') => event('item/tool/call', { tool, namespace, callId: 'c' + i, arguments: {} }, i)

function setup(rows = new Map(), scripts = [{}]) {
  const calls = [], sent = [], hooks = {}, opened = []
  const session = { id: 'parent', header: { createdAt: 11 }, deriveMessages: () => [user('a'), answer] }
  const agent = { session, ctx: { get: () => undefined }, status: 'idle' }
  const ctx = {
    agentPresets: { composedPreset: () => 'codex-persistent' },
    storageDomain: { async open(spec) {
      assert.equal(spec.name, 'codex_persistent')
      return { table: () => ({
        get: k => rows.get(k), put: (k, v) => rows.set(k, spec.tables.threads.valueSchema.parse(v))
      }), close() {} }
    } },
    effect(fn) { fn() }, on(name, handler) { hooks[name] = handler },
    agents: { get: () => agent }, workingDirectory: { get: () => resolve('demo') },
    attachments: { async readImage() { return { ref: { mediaType: 'image/png' }, data: Buffer.from('sample') } } }
  }
  const adapter = createAdapter(ctx, async () => {
    const script = scripts.shift()
    assert.ok(script, 'unexpected process')
    const queue = [...(script.events ?? final)]
    const server = {
      cwd: resolve('empty-temp'), bind() {}, watchdog() {}, refresh() {},
      send(row) { sent.push(row) }, close() { this.closed = true },
      async rpc(method, params) {
        calls.push({ method, params })
        if (method === 'turn/start') return { turn: { id: 'tr' } }
        if (method === 'thread/start' || method === 'thread/resume') return {
          thread: { id: 't', ephemeral: false }, sandbox: { type: 'readOnly', networkAccess: false },
          cwd: this.cwd, model: 'model', modelProvider: 'openai', approvalPolicy: 'never', instructionSources: [],
          ...script.start
        }
      },
      async next() { assert.ok(queue.length); return queue.shift() }
    }
    opened.push(server)
    return server
  })
  const run = (messages = [user('a')], extra) => Array.fromAsync(adapter.stream({
    sessionId: session.id, provider, model: 'model', messages, tools, ...extra
  }))
  const compact = () => adapter.compact({ agent, signal: new AbortController().signal, rawInput: '' })
  return { ctx, hooks, agent, rows, calls, sent, opened, run, compact, methods: () => calls.map(c => c.method) }
}

test('persistent turns use direct DSH tools and resume the same thread after one native compaction', async () => {
  const a = setup()
  await a.run()
  const start = a.calls[0].params
  assert.equal(start.ephemeral, false)
  assert.equal(start.baseInstructions, '')
  assert.equal(start.developerInstructions, '')
  assert.equal(start.sandbox, 'read-only')
  assert.equal(start.config['agents.enabled'], false)
  assert.equal(start.config['skills.include_instructions'], false)
  assert.equal(start.config.include_environment_context, false)
  assert.deepEqual(start.config['features.code_mode'].direct_only_tool_namespaces, ['dsh'])
  assert.equal(start.dynamicTools[0].name, 'dsh')
  assert.deepEqual(start.dynamicTools[0].tools.map(t => t.name), tools.map(t => t.name))
  assert.deepEqual(a.methods(), ['thread/start', 'turn/start'])
  assert.ok(a.opened[0].closed)
  const previous = a.rows.get('parent')
  assert.deepEqual(Object.keys(previous).sort(), ['count', 'createdAt', 'cwd', 'history', 'model', 'scope', 'threadId'])
  const b = setup(a.rows, [{ events: compacted }, {}])
  assert.equal((await b.compact()).kind, 'success')
  assert.equal(a.rows.get('parent'), previous)
  await b.run([user('a'), answer, user('b')])
  assert.deepEqual(b.methods(), ['thread/resume', 'thread/compact/start', 'thread/resume', 'turn/start'])
  assert.equal(b.calls[2].params.threadId, 't')
  assert.deepEqual(b.calls[2].params.config, start.config)
  assert.deepEqual(b.calls[3].params.input, [{ type: 'text', text: 'b' }])
})

test('DSH shell policy follows the current session on resume without changing native permissions or tools', async () => {
  const a = setup(new Map(), [{}, {}, {}])
  let mode
  a.agent.ctx.get = name => {
    assert.equal(name, 'sandboxPolicy')
    return { resolve({ session }) {
      assert.equal(session, a.agent.session)
      return { mode }
    } }
  }
  const history = []
  for (mode of ['danger-full-access', 'read-only', 'workspace-write']) {
    history.push(user(mode))
    await a.run(history)
    history.push(answer)
    const thread = a.calls.at(-2).params
    assert.equal(thread.sandbox, 'read-only')
    assert.equal(thread.developerInstructions, '')
    const note = a.calls.at(-1).params.additionalContext.dsh_shell
    assert.equal(note.kind, 'application')
    assert.match(note.value, /dsh\.pwsh/)
    assert.ok(note.value.includes(mode + ' ('))
    assert.equal(note.value.includes('project writes allowed'), mode !== 'read-only')
    assert.equal(note.value.includes('Full Access'), mode === 'danger-full-access')
  }
  assert.deepEqual(a.methods(), ['thread/start', 'turn/start', 'thread/resume', 'turn/start', 'thread/resume', 'turn/start'])
})

test('shell context names only available tools and never guesses a missing write grant', async () => {
  const a = setup()
  await a.run(undefined, { tools: [{ ...tools[0], name: 'bash' }] })
  assert.match(a.calls.at(-1).params.additionalContext.dsh_shell.value, /dsh\.bash.*unknown/)
  const b = setup()
  await b.run(undefined, { tools: tools.slice(1) })
  assert.deepEqual(b.calls.at(-1).params.additionalContext, {})
})

test('after editing, branching or changing tools, only visible history is injected into a fresh thread', async () => {
  const first = setup()
  await first.run()
  for (const change of ['edit', 'branch', 'tools']) {
    const a = setup(new Map(first.rows))
    if (change === 'branch') a.agent.session.id = 'fork'
    const before = user(change === 'edit' ? 'edited' : 'a')
    await a.run([before, answer, user('next')], change === 'tools' ? { tools: tools.slice(1) } : {})
    assert.deepEqual(a.methods(), ['thread/start', 'thread/inject_items', 'turn/start'])
    assert.equal(a.calls[1].params.items[0].content[0].text, before.id)
  }
})

test('reject a foreign workspace, changed session identity or unexpected runtime before sending chat', async () => {
  const first = setup()
  await first.run()
  for (const change of [{ createdAt: 15 }, { cwd: resolve('different') }]) {
    const a = setup(new Map([['parent', { ...first.rows.get('parent'), ...change }]]))
    await assert.rejects(a.run(), /workspace or session/)
    assert.deepEqual(a.methods(), [])
  }
  for (const start of [{ sandbox: { type: 'dangerFullAccess' } }, { instructionSources: ['AGENTS.md'] },
    { thread: { id: 'foreign', ephemeral: false } }, { isolatedDynamicTools: true }]) {
    const a = setup(first.rows, [{ start }])
    await assert.rejects(a.run([user('a'), answer, user('next')]), /did not confirm/)
    assert.deepEqual(a.methods(), ['thread/resume'])
  }
})

test('60 DSH tool calls, images and agent replies share one turn and survive a restart', async () => {
  const events = Array.from({ length: 60 }, (_, i) => call(tools[i % tools.length].name, i + 1))
  const a = setup(new Map(), [{ events: [...events, ...final] }])
  let messages = [user('a')]
  for (let i = 0; i < events.length; i++) {
    const out = await a.run(messages)
    const block = out.find(x => x.type === 'block-end').block
    assert.equal(block.name, events[i].params.tool)
    if (!i) assert.equal((await a.compact()).kind, 'error')
    const content = block.name === 'read_image' ? [text('preview'), { type: 'image', attachment: {} }] : [text('reply')]
    messages = [...messages, { role: 'assistant', content: [block] }, { role: 'tool', toolCallId: block.id, content }]
  }
  await a.run(messages)
  assert.deepEqual(a.methods(), ['thread/start', 'turn/start'])
  assert.equal(new Set(a.sent.map(row => row.id)).size, 60)
  assert.equal(a.sent[1].result.contentItems[1].type, 'inputImage')
  const b = setup(a.rows)
  await b.run([...messages, answer, user('next')])
  assert.deepEqual(b.methods(), ['thread/resume', 'turn/start'])
})

test('a failed or interrupted turn never resumes hidden history or repeats a tool automatically', async () => {
  for (const ns of [null, 'functions', 'unexpected']) {
    const a = setup(new Map(), [{ events: [call('pwsh', 1, ns)] }])
    await assert.rejects(a.run(), /Unexpected/)
    assert.equal(a.sent.length, 0)
    assert.equal(a.rows.get('parent').history, null)
  }
  const a = setup(new Map(), [{ events: [call('pwsh', 1)] }, {}])
  await a.run()
  a.hooks['agent/status']({ agent: a.agent, status: 'idle' })
  await a.run([user('a'), user('new input')])
  assert.equal(a.methods().includes('thread/resume'), false)
  assert.equal(a.sent.length, 0)
})

test('async visible messages cannot swallow a final answer, including streamed replies', async () => {
  for (const deltas of [[], [event('item/agentMessage/delta', { itemId: 'f', delta: 'ok' })]]) {
    const a = setup(new Map(), [{ events: [
      item({ type: 'agentMessage', delivery: 'async', text: 'update' }), ...deltas, ...final
    ] }])
    const chunks = await a.run()
    assert.equal(chunks.find(c => c.type === 'block-end').block.text, 'update\n\nok')
  }
})

test('manual compaction is scoped, requires matching history and a confirmed completion event', async () => {
  const a = setup(new Map(), [{}, { events: [done] }])
  assert.equal((await a.compact()).kind, 'error')
  await a.run()
  assert.equal((await a.compact()).kind, 'error')
  assert.ok(a.opened[1].closed)
  a.agent.session.deriveMessages = () => [user('edit')]
  assert.equal((await a.compact()).kind, 'error')
  assert.equal(a.opened.length, 2)
  let cmd
  installCompact({ commands: { register(c) { cmd = c } } })
  assert.equal(cmd.name, 'compact')
  const { ctx, hooks, agent } = a
  ctx.llm = { registerAdapter() {} }
  apply(ctx)
  assert.throws(() => hooks['agent/pre-step']({ agent, modelSelection: { provider: 'other' } }), /requires/)
})
