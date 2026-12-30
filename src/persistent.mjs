import { isAbsolute, relative, resolve } from 'node:path'
import { bindingStore, fingerprint, identity } from './threads.mjs'

export const persistentPreset = 'codex-persistent'
export const namespace = 'dsh'

const shellPolicies = new Map([
  ['read-only', 'read-only (no file writes)'],
  ['workspace-write', 'workspace-write (project writes allowed)'],
  ['danger-full-access', 'danger-full-access (Full Access, project writes allowed)']
])

// Codex describes its own temporary sandbox as read-only. The project shell
// belongs to DSH. Report its current policy as application context, outside
// the persona and tool schemas, so a change also reaches an existing thread.
function shellContext(agent, tools) {
  const shell = tools.find(t => t.name === 'pwsh' || t.name === 'bash')
  if (!shell) return {}
  const mode = agent.ctx.get('sandboxPolicy')?.resolve({ session: agent.session }).mode
  return {
    dsh_shell: {
      kind: 'application',
      value: 'The read-only Codex sandbox applies to native tools in a temporary directory. ' +
        'The project shell ' + namespace + '.' + shell.name + ' runs under a separate DSH policy: ' +
        (shellPolicies.get(mode) ?? 'unknown') + '. Respect DSH approvals and report actual tool errors.'
    }
  }
}

// Thread-local overrides only. Keep DSH tools direct, including image outputs.
// Never pass the game directory to the non-isolated Codex executor.
const config = {
  'agents.enabled': false,
  'features.multi_agent': false,
  'features.multi_agent_v2': false,
  'skills.include_instructions': false,
  include_environment_context: false,
  project_doc_max_bytes: 0,
  'features.code_mode': {
    enabled: true, direct_only_tool_namespaces: [namespace], excluded_tool_namespaces: ['functions', 'clock']
  },
  'features.default_mode_request_user_input': false,
  'tools.experimental_request_user_input.enabled': false,
  'features.send_message_to_user_async': false,
  'features.shell_tool': false,
  'features.view_image': false,
  'features.image_generation': false,
  'features.plugins': false,
  'features.apps': false,
  'features.hooks': false,
  'features.sleep_tool': false,
  web_search: 'disabled'
}

function parse(row) {
  if (!row || !Number.isSafeInteger(row.createdAt) || typeof row.cwd !== 'string' || !isAbsolute(row.cwd) ||
      !Number.isSafeInteger(row.count) || row.count < 0 ||
      !['threadId', 'scope', 'model'].every(k => typeof row[k] === 'string' && row[k]) ||
      !(row.history === null || typeof row.history === 'string' && row.history)) {
    throw Error('Invalid Empty Persistent thread binding.')
  }
  return row
}

async function connectThread(server, model, threadId, tools) {
  const spec = {
    cwd: server.cwd, model, approvalPolicy: 'never', sandbox: 'read-only',
    baseInstructions: '', developerInstructions: '', config
  }
  const result = threadId
    ? await server.rpc('thread/resume', { ...spec, threadId, excludeTurns: true })
    : await server.rpc('thread/start', {
      ...spec, allowProviderModelFallback: false, ephemeral: false, isolatedDynamicTools: false,
      environments: [], selectedCapabilityRoots: [],
      dynamicTools: tools.length ? [{ type: 'namespace', name: namespace, description: 'DSH workspace and team', tools }] : []
    })
  const { thread, sandbox } = result
  // thread.cwd may refer to the previous process. The top-level cwd reports
  // the runtime directory actually selected for this connection.
  if (!thread?.id || thread.ephemeral !== false || threadId && thread.id !== threadId ||
      !result.cwd || relative(server.cwd, result.cwd) !== '' || result.isolatedDynamicTools ||
      result.instructionSources?.length !== 0 || result.approvalPolicy !== 'never' ||
      result.model !== model || result.modelProvider !== 'openai' ||
      sandbox?.type !== 'readOnly' || sandbox.networkAccess !== false) {
    throw Error('Codex did not confirm the persistent thread, instructions, model or read-only workspace.')
  }
  return thread.id
}

export function persistentStore(ctx, open) {
  const tableFor = bindingStore(ctx, 'codex_persistent', parse)
  const compacting = new Set()
  async function lookup(session, cwd) {
    if (!session?.id || !Number.isSafeInteger(session.header?.createdAt) || !cwd || !isAbsolute(cwd)) {
      throw Error('Missing Empty Persistent session or workspace.')
    }
    const table = await tableFor()
    const row = table.get(session.id)
    if (row && (row.createdAt !== session.header.createdAt || relative(row.cwd, cwd) !== '')) {
      throw Error('Empty Persistent workspace or session changed. Open a new conversation.')
    }
    return { table, row }
  }

  async function attach(server, agent, cwd, options, current, tools) {
    const { session } = agent
    if (session.id !== options.sessionId) throw Error('Empty Persistent session mismatch.')
    const { table, row } = await lookup(session, cwd)
    const additionalContext = shellContext(agent, tools)
    const scope = identity(options.model, cwd, config, tools)
    // An edit, fork, interrupted turn or a changed tool schema must not reuse
    // hidden history from the old timeline. Inject visible history once.
    const reuse = row && row.scope === scope && row.history && row.count <= current &&
      fingerprint(options.messages.slice(0, row.count)) === row.history
    const threadId = await connectThread(server, options.model, reuse ? row.threadId : null, tools)
    const record = {
      createdAt: session.header.createdAt, cwd: resolve(cwd), model: options.model, scope, threadId
    }
    return {
      threadId, additionalContext, skip: reuse ? row.count : 0,
      // Mark the binding dirty before mutating Codex history. A crash cannot
      // silently associate an unfinished tool turn with the previous prefix.
      begin: () => table.put(session.id, { ...record, history: null, count: 0 }),
      commit: messages => table.put(session.id, {
        ...record, history: fingerprint(messages), count: messages.length
      })
    }
  }

  async function compact(agent, signal) {
    const { session } = agent
    if (compacting.has(session.id)) throw Error('Codex compaction is already running.')
    compacting.add(session.id)
    let server
    try {
      const { row } = await lookup(session, ctx.workingDirectory.get(session))
      if (!row?.history || fingerprint(session.deriveMessages()) !== row.history) {
        throw Error('Finish a turn on the current history before compacting.')
      }
      server = await open(signal)
      await connectThread(server, row.model, row.threadId)
      await server.rpc('thread/compact/start', { threadId: row.threadId })
      server.watchdog(420000, 'Codex compaction timed out.')
      let completed = false
      for (;;) {
        const { id, method, params } = await server.next()
        if (method && id != null) throw Error('Unexpected tool request during compaction.')
        if (params?.threadId !== row.threadId) continue
        if (method === 'item/completed' && params.item?.type === 'contextCompaction') completed = true
        if (method === 'turn/completed') {
          if (!completed || params.turn.status !== 'completed') throw Error('Codex did not confirm compaction.')
          return
        }
      }
    } finally {
      server?.close()
      compacting.delete(session.id)
    }
  }
  return { attach, compact, isCompacting: key => compacting.has(key) }
}
