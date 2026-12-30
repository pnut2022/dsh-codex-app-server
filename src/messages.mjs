async function imageURL(ctx, block, signal) {
  const { ref, data } = await ctx.attachments.readImage(block.attachment, signal)
  return 'data:' + ref.mediaType + ';base64,' + Buffer.from(data).toString('base64')
}

// App Server uses different block types for injected history, turn/start,
// and responses to live dynamic tool requests.
async function parts(ctx, message, signal, mode = 'history') {
  const items = []
  for (const b of message.content) {
    if (b.type === 'text' && b.text) {
      const type = mode === 'input' ? 'text' : mode === 'result' ? 'inputText'
        : message.role === 'assistant' ? 'output_text' : 'input_text'
      items.push({ type, text: b.text })
    } else if (b.type === 'image' && !b.offloaded && ['user', 'tool'].includes(message.role)) {
      const url = await imageURL(ctx, b, signal)
      if (mode === 'input') items.push({ type: 'image', url })
      else if (mode === 'result') items.push({ type: 'inputImage', imageUrl: url })
      else items.push({ type: 'input_image', image_url: url })
    } else if (b.type === 'file') {
      throw Error('This provider accepts text and images. Use a workspace path for other files.')
    }
  }
  return items
}

export async function toolOutput(ctx, message, signal, live = true) {
  const items = await parts(ctx, message, signal, live ? 'result' : 'history')
  if (!items.length) items.push({ type: live ? 'inputText' : 'input_text', text: '[no output]' })
  if (!live && message.isError) items.unshift({ type: 'input_text', text: '[DSH tool error]' })
  return items
}

export function toolsFor(options, directory) {
  // Compaction may be given the original schemas for prefix caching.
  if (options.purpose) return []
  return (options.tools ?? []).map(({ name, description, parameters }) => {
    if (name === 'subagent' && parameters?.properties?.agent_preset?.enum?.includes('codex-native')) {
      description += ' Use agent_preset="codex-native" for a native Codex software engineer with project instructions and tools. Omit it for an Empty teammate.'
    }
    if (name === 'pwsh' && /persistent PowerShell/i.test(description)) {
      // DSH 0.4 wraps the command in an expandable string without escaping
      // Unicode double quotes. Even a literal here-string can fail silently.
      description += ' Avoid literal curly double quotes in this shell, even in here-strings. Use 「」 or [char]0x201C and [char]0x201D.'
    }
    return {
      type: 'function', name, inputSchema: parameters, deferLoading: false,
      description: description + (directory ? '\nDSH workspace root: ' + JSON.stringify(directory) + '.' : '')
    }
  })
}

// These DSH inbox messages can start a fresh turn. A runtime snapshot,
// a checkpoint or a tool result alone must never repeat an old request.
function isInbox(message) {
  return message.role === 'user' && ['user', 'agent-message', 'subagent-settled'].includes(message.source?.kind)
}

// wait_agent can finish in the same step that the inbox receives the
// actual answer. Forward the new payload before the next model step.
export async function newInbox(ctx, previous, messages, signal) {
  const known = new Set(previous.filter(isInbox).map(m => m.id ?? m))
  const input = []
  for (const m of messages) {
    if (!isInbox(m) || known.has(m.id ?? m)) continue
    input.push(...await parts(ctx, m, signal, 'input'))
  }
  return input
}

export function split({ messages, system, purpose }) {
  const instructions = messages.filter(m => m.role === 'system')
    .flatMap(m => m.content.filter(b => b.type === 'text').map(b => b.text))
  const persona = [system, ...instructions].filter(Boolean).join('\n').trim()
  // DSH's compaction prompt has no source. Checkpoints and injected context
  // must survive a new ephemeral Codex thread.
  const current = messages.findLastIndex(m => m.role === 'user' && (purpose || !m.source || isInbox(m)))
  if (current < 0 || messages.slice(current + 1).some(m => ['assistant', 'tool'].includes(m.role))) {
    throw Error('No fresh user input. Send a new message to continue without repeating an interrupted tool.')
  }
  return { persona, current }
}

export async function request(ctx, options, skip = 0, namespace) {
  const { messages, signal } = options
  const { persona, current } = split(options)
  const history = []
  const calls = new Map()
  for (const [index, m] of messages.entries()) {
    if (index < skip || index === current || m.role === 'system') continue
    if (['assistant', 'user', 'developer'].includes(m.role)) {
      const content = await parts(ctx, m, signal)
      if (content.length) history.push({ type: 'message', role: m.role, content })
      if (m.role === 'assistant') {
        for (const b of m.content) if (b.type === 'tool-call') calls.set(b.id, b)
      }
    }
    if (m.role === 'tool' && calls.has(m.toolCallId)) {
      const call = calls.get(m.toolCallId)
      calls.delete(m.toolCallId)
      history.push(
        { type: 'function_call', ...(namespace ? { namespace } : {}), name: call.name, call_id: call.id, arguments: call.arguments },
        { type: 'function_call_output', call_id: call.id, output: await toolOutput(ctx, m, signal, false) }
      )
    }
  }
  const input = await parts(ctx, messages[current], signal, 'input')
  if (!input.length) throw Error('Send a text message or an image.')
  return { persona, history, input }
}
