import { test } from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { nativeBatch, nativeExchange, nativeStore } from '../src/native.mjs'
import { toolsFor } from '../src/messages.mjs'
import { apply } from '../src/index.mjs'

const cwd = resolve('test')
const input = (id, text) => ({ id, role: 'user', source: { kind: 'agent-message' }, content: [{ type: 'text', text }] })
const task = input('m1', 'run checks')
const change = input('m2', 'use the new branch')
const event = (method, data) => ({ method, params: { threadId: 'thread', ...data } })
const item = (type, fields) => event('item/completed', { item: { type, ...fields } })
const completed = [
  item('agentMessage', { phase: 'final_answer', text: 'ok' }),
  event('thread/tokenUsage/updated', { tokenUsage: { last: { inputTokens: 300, cachedInputTokens: 220, outputTokens: 6 } } }),
  event('turn/completed', { turn: { id: 'work', status: 'completed' } })
]

function setup({ data = new Map(), mode = 'workspace-write', start = {}, events = completed } = {}) {
  const calls = [], sent = [], registration = {}, records = [], hooks = {}
  const ctx = {
    effect(fn) { this.dispose = fn() },
    storageDomain: { async open(spec) {
      registration.spec = spec
      return {
        table() {
          return { get: k => data.get(k), put: (k, value) => data.set(k, spec.tables.threads.valueSchema.parse(value)) }
        },
        close() { registration.closed = true }
      }
    } }
  }
  const agent = {
    ctx: {
      get: name => name === 'sandboxPolicy' ? { overrideOf: () => mode } : undefined,
      on(key, handler) { hooks[key] = handler; return () => { delete hooks[key] } }
    },
    session: { id: 'member', header: { createdAt: 5 }, append: (...args) => records.push(args) },
    inbox: {
      nextStep: [],
      remove(id) {
        const i = this.nextStep.findIndex(m => m.id === id)
        return i !== -1 && this.nextStep.splice(i, 1).length === 1
      }
    }
  }
  const server = {
    bind(signal, turn) { this.turn = turn; this.signal = signal },
    close() { this.closed = true }, watchdog() {}, refresh() {},
    send: row => sent.push(row),
    next: async () => {
      const row = events[server.i++]
      assert.ok(row, 'native turn read past its end')
      return typeof row === 'function' ? row({ hooks, agent, sent }) : row
    },
    i: 0,
    async rpc(method, params) {
      calls.push([method, params])
      if (method === 'turn/start') return { turn: { id: 'work' } }
      return {
        thread: { id: 'thread', cwd, ephemeral: false }, model: 'example', modelProvider: 'openai',
        sandbox: { type: 'workspaceWrite', networkAccess: false }, approvalPolicy: 'never', ...start
      }
    }
  }
  const open = async () => server
  const bindings = nativeStore(ctx)
  const run = (fresh = [task], messages = fresh) => {
    nativeBatch(agent, fresh)
    return Array.fromAsync(nativeExchange(ctx, agent, {
      messages, model: 'example', sessionId: agent.session.id, reasoningEffort: 'high'
    }, cwd, open, new AbortController().signal, bindings, () => {}))
  }
  return { run, calls, server, ctx, data, agent, hooks, sent, records, registration }
}

test('native project thread uses Codex defaults, stores just a binding and resumes after restart', async () => {
  const a = setup()
  await a.run()
  const [method, spec] = a.calls[0]
  assert.equal(method, 'thread/start')
  assert.equal(spec.ephemeral, false)
  assert.equal(spec.cwd, cwd)
  assert.equal(spec.approvalPolicy, 'never')
  assert.equal(spec.sandbox, 'workspace-write')
  for (const key of ['baseInstructions', 'developerInstructions', 'environments', 'dynamicTools', 'isolatedDynamicTools']) {
    assert.equal(Object.hasOwn(spec, key), false)
  }
  assert.deepEqual(a.data.get('member'), { createdAt: 5, cwd, threadId: 'thread' })
  assert.deepEqual(a.server.turn, { threadId: 'thread', turnId: 'work' })
  assert.ok(a.server.closed)
  assert.deepEqual(a.hooks, {})
  await a.ctx.dispose()
  assert.ok(a.registration.closed)
  const b = setup({ data: a.data })
  await b.run([change], [task, { role: 'assistant' }, change])
  assert.deepEqual(b.calls.map(([method]) => method), ['thread/resume', 'turn/start'])
  assert.equal(b.calls[0][1].threadId, 'thread')
  assert.deepEqual(b.calls[1][1], { threadId: 'thread', effort: 'high', input: change.content })
})

test('fail closed instead of crossing projects, silently escalating, or replaying history', async () => {
  for (const value of [{ cwd: resolve('different') }, { createdAt: 42 }]) {
    const a = setup({ data: new Map([['member', { threadId: 'other', createdAt: 5, cwd, ...value }]]) })
    await assert.rejects(a.run(), /identity or workspace/)
    assert.equal(a.calls.length, 0)
  }
  for (const start of [
    { sandbox: { type: 'dangerFullAccess' } }, { sandbox: { type: 'workspaceWrite', networkAccess: true } },
    { sandbox: { type: 'workspaceWrite', networkAccess: false, writableRoots: [resolve('other')] } },
    { modelProvider: 'other' }, { thread: { id: 'thread', cwd, ephemeral: true } }
  ]) {
    const a = setup({ start })
    await assert.rejects(a.run(), /did not confirm/)
    assert.equal(a.calls.length, 1)
    assert.ok(a.server.closed)
  }
  await assert.rejects(setup().run([task], [{ role: 'assistant' }, task]), /Missing native thread/)
  await assert.rejects(setup().run([], [task]), /new message/)
  await assert.rejects(setup({ mode: 'unknown' }).run(), /Unsupported/)
  const b = setup({ data: new Map([['member', { createdAt: 5, cwd, threadId: 'changed' }]]) })
  await assert.rejects(b.run(), /did not confirm/)
  assert.equal(b.calls.length, 1)
})

test('only an explicitly selected full-access policy starts a full-access thread', async () => {
  const a = setup({ mode: 'danger-full-access', start: { sandbox: { type: 'dangerFullAccess' } } })
  await a.run()
  assert.equal(a.calls[0][1].sandbox, 'danger-full-access')
  const b = setup({ mode: 'read-only', start: { sandbox: { type: 'readOnly', networkAccess: false } } })
  await b.run()
  assert.equal(b.calls[0][1].sandbox, 'read-only')
})

test('native activity is visible separately, with no replay of raw command, patches or private reasoning', async () => {
  const a = setup({ events: [
    event('item/started', { item: { type: 'agentMessage', phase: 'commentary', id: 'comment' } }),
    event('item/agentMessage/delta', { itemId: 'comment', delta: 'Progress' }),
    item('agentMessage', { phase: 'commentary', id: 'comment', text: 'Progress' }),
    item('reasoning', { text: 'hidden-thoughts' }),
    item('commandExecution', { status: 'completed', exitCode: 0, command: 'hidden-command', aggregatedOutput: 'hidden-output' }),
    item('fileChange', { status: 'completed', changes: [{ path: resolve('math.js'), diff: 'hidden-patch' }] }),
    event('item/agentMessage/delta', { itemId: 'final', delta: 'ok' }), ...completed
  ] })
  const chunks = await a.run()
  const blocks = chunks.filter(r => r.type === 'block-end').map(r => r.block)
  assert.equal(blocks[0].type, 'reasoning')
  assert.match(blocks[0].text, /Progress[\s\S]*exit 0[\s\S]*math.js/)
  assert.deepEqual(blocks[1], { type: 'text', text: 'ok' })
  assert.equal(blocks.length, 2)
  assert.doesNotMatch(JSON.stringify(chunks), /hidden-/)
  assert.equal(chunks.at(-2).usage.cacheReadTokens, 220)
  assert.equal(chunks.at(-1).reason.kind, 'stop')
})

test('in-flight steer uses one pipe reader, consumes only acknowledged updates, and leaves a late one queued', async () => {
  for (const ok of [true, false]) {
    const a = setup({ events: [
      ({ agent, hooks, sent }) => {
        agent.inbox.nextStep.push(change)
        hooks['agent/inbox/inserted']({ agent, message: change })
        assert.equal(sent.length, 1)
        assert.deepEqual(sent[0].params, { threadId: 'thread', expectedTurnId: 'work', input: change.content })
        return { id: sent[0].id, ...(ok ? { result: { turnId: 'work' } } : { error: { message: 'late' } }) }
      }, ...completed
    ] })
    await a.run()
    assert.deepEqual(a.agent.inbox.nextStep, ok ? [] : [change])
    assert.deepEqual(a.records, ok ? [['user/message', change, { surfaceOp: 'append' }]] : [])
    assert.deepEqual(a.hooks, {})
  }
})

test('failure closes the pipe and never starts a substitute thread', async () => {
  const a = setup({ events: [event('turn/completed', { turn: { id: 'work', status: 'failed', error: { message: 'quota' } } })] })
  await assert.rejects(a.run(), /quota/)
  assert.ok(a.server.closed)
  assert.deepEqual(a.hooks, {})
  assert.equal(a.calls.length, 2)
})

test('tool hints stay on matching schemas and the native preset rejects unrelated providers', () => {
  const parameters = { properties: { agent_preset: { enum: ['codex-empty', 'codex-native'] } } }
  const tools = toolsFor({ tools: [
    { name: 'subagent', description: 'Delegate', parameters },
    { name: 'subagent', description: 'Delegate', parameters: {} },
    { name: 'pwsh', description: 'Run commands in a persistent PowerShell shell.' }
  ] })
  assert.match(tools[0].description, /codex-native/)
  assert.equal(tools[1].description, 'Delegate')
  assert.match(tools[2].description, /201C/)
  const hooks = {}
  apply({
    on: (k, fn) => { hooks[k] = fn }, effect() {}, llm: { registerAdapter() {} },
    agentPresets: { composedPreset: () => 'codex-native' }
  })
  assert.throws(() => hooks['agent/pre-step']({ agent: {}, modelSelection: { provider: 'other' } }), /requires/)
})
