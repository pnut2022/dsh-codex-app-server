import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, rmdir } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

let cachedBinary

export async function executable() {
  const specified = process.env.DSH_CODEX_BIN
  if (specified) {
    if (!isAbsolute(specified) || !existsSync(specified)) throw Error('Set DSH_CODEX_BIN to an absolute path to Codex.')
    return specified
  }
  if (cachedBinary && existsSync(cachedBinary)) return cachedBinary
  const windows = process.platform === 'win32'
  if (windows) {
    const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    try {
      const { stdout } = await promisify(execFile)(shell, [
        '-NoProfile', '-NonInteractive', '-Command', '(Get-AppxPackage -Name OpenAI.Codex).InstallLocation'
      ], { windowsHide: true, timeout: 15000 })
      const dir = stdout.trim()
      const binary = join(dir, 'app/resources/codex.exe')
      if (isAbsolute(dir) && existsSync(binary)) return cachedBinary = binary
    } catch { /* A standalone Codex CLI may be on PATH. */ }
  }
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    const binary = join(dir, windows ? 'codex.exe' : 'codex')
    if (isAbsolute(dir) && existsSync(binary)) return cachedBinary = binary
  }
  throw Error('Install Codex or set DSH_CODEX_BIN to the full path of its executable.')
}

function environment() {
  const allow = new Set([
    'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
    'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'LOCALAPPDATA', 'APPDATA',
    'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'USERNAME', 'USER',
    'LANG', 'LC_ALL', 'CODEX_HOME', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
    'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'XDG_CONFIG_HOME', 'XDG_RUNTIME_DIR'
  ])
  return Object.fromEntries(Object.entries(process.env).filter(([k]) => allow.has(k.toUpperCase())))
}

// One line reader per process. Only one request is outstanding during setup.
// During a turn DSH responds to server-initiated tool calls on this same pipe.
export async function connect(signal) {
  const bin = await executable()
  signal?.throwIfAborted()
  const cwd = mkdtempSync(join(tmpdir(), 'dsh-codex-'))
  const child = spawn(bin, ['app-server', '--forced-login-method', 'chatgpt', '--stdio'], {
    cwd, env: environment(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore']
  })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[Symbol.asyncIterator]()
  let seq = 0, failure, timer, closed = false
  const kill = () => { if (child.exitCode === null && !child.killed) child.kill() }
  let interrupt
  const abort = () => {
    if (!interrupt || !child.stdin.writable) return kill()
    // Deliver an explicit stop before tearing down the persistent thread's
    // client. No other turn can start on this connection after cancellation.
    child.stdin.write(JSON.stringify({ id: ++seq, method: 'turn/interrupt', params: interrupt }) + '\n')
    setTimeout(kill, 2000).unref()
  }
  const fail = err => { failure ??= err; kill() }
  child.once('close', () => rmdir(cwd, () => {}))
  child.on('error', fail)
  child.stdin.on('error', fail)
  child.stdout.on('error', fail)
  function bind(next, activeTurn) {
    signal?.removeEventListener('abort', abort)
    signal = next
    interrupt = activeTurn
    signal?.throwIfAborted()
    signal?.addEventListener('abort', abort, { once: true })
  }
  bind(signal)

  function watchdog(ms, message) {
    clearTimeout(timer)
    if (ms) timer = setTimeout(() => fail(Error(message)), ms).unref()
  }
  function close() {
    if (closed) return
    closed = true
    watchdog(0)
    signal?.removeEventListener('abort', abort)
    child.stdin.end()
    if (child.exitCode === null) {
      const stop = setTimeout(kill, 1500).unref()
      child.once('exit', () => clearTimeout(stop))
    }
  }
  function send(row) {
    signal?.throwIfAborted()
    if (failure) throw failure
    child.stdin.write(JSON.stringify(row) + '\n')
  }
  // A second dynamic tool call may arrive before turn/steer is acknowledged.
  // Queue interleaved events for the outer consumer in their original order.
  const pending = []
  async function next() {
    signal?.throwIfAborted()
    return pending.length ? pending.shift() : readRow()
  }
  async function readRow() {
    const { value, done } = await lines.next()
    signal?.throwIfAborted()
    if (failure) throw failure
    if (done) throw Error('Codex App Server exited. Check the Codex version and ChatGPT sign-in.')
    const row = JSON.parse(value)
    if (row.method && row.id != null && row.method !== 'item/tool/call') {
      throw Error('Unexpected Codex server request: ' + row.method)
    }
    return row
  }
  async function rpc(method, params) {
    const id = ++seq
    watchdog(60000, 'Codex did not respond to ' + method + ' within 60 seconds.')
    send({ id, method, params })
    while (true) {
      const row = await readRow()
      if (row.method && method === 'turn/steer') {
        pending.push(row)
        continue
      }
      if (row.method && row.id != null) throw Error('Unexpected tool call during ' + method)
      if (row.method || row.id !== id) continue
      watchdog(0)
      if (row.error) throw Error(method + ': ' + row.error.message)
      return row.result
    }
  }

  try {
    await rpc('initialize', {
      clientInfo: { name: 'dsh_codex_app_server', version: '0.3.0' },
      capabilities: { experimentalApi: true }
    })
    send({ method: 'initialized' })
    const { account } = await rpc('account/read', { refreshToken: false })
    if (account?.type !== 'chatgpt') throw Error('Sign in to Codex with ChatGPT, then restart DSH.')
    return {
      cwd, rpc, next, send, watchdog, refresh: () => timer?.refresh(), close, bind,
      get alive() { return !closed && !failure && !child.killed && child.exitCode === null && !child.stdout.readableEnded }
    }
  } catch (err) {
    close()
    throw err
  }
}

export async function discover(open = connect) {
  const server = await open()
  try {
    const models = new Map()
    const seen = new Set()
    let cursor
    do {
      const page = await server.rpc('model/list', { cursor, includeHidden: false })
      for (const entry of page.data) {
        if (!entry.hidden && entry.model) models.set(entry.model, entry)
      }
      cursor = page.nextCursor
      if (cursor && seen.has(cursor)) throw Error('Repeated Codex model cursor.')
      seen.add(cursor)
    } while (cursor)
    return [...models.values()]
  } finally {
    server.close()
  }
}
