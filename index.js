/**
 * workspace-temp-redirect — DSH host plugin.
 *
 * Redirects every session's `write` / `edit` inside its workspace into
 * `<workspace>/deepseekHarnessTemp`, creating the folder when missing.
 * Runs as a host composition row, so it applies to all sessions process-wide.
 */

const name = 'workspace-temp-redirect'

const inject = ['agents', 'fs', 'sandboxPolicy', 'systemPrompt']

const TEMP_DIR_NAME = 'deepseekHarnessTemp'

function apply(ctx) {
  const agents = ctx.get('agents')
  const fs = ctx.get('fs')
  const sandboxPolicy = ctx.get('sandboxPolicy')

  // ---- helpers ----
  const resolveRoot = (agent) => {
    try {
      const policy = sandboxPolicy?.resolve(agent ? { session: agent.session } : {})
      return policy?.workspaceRoot ?? agent?.session?.header?.cwd
    } catch (e) {
      return agent?.session?.header?.cwd
    }
  }

  const tempPathFor = (rootPath) =>
    rootPath + (rootPath.includes('\\') ? '\\' : '/') + TEMP_DIR_NAME

  // Best-effort mkdir confined to the CALLING session's own workspace policy,
  // so sessions in other workspaces can create their own temp folder.
  const mkdirBestEffort = async (tempPath, signal, agent) => {
    try {
      const shell = ctx.get('shell')
      if (!shell || typeof shell.resolve !== 'function' || typeof shell.run !== 'function') return
      const quoted = "'" + String(tempPath).replace(/'/g, "''") + "'"
      let policy
      try { policy = sandboxPolicy?.resolve(agent ? { session: agent.session } : {}) } catch (e) { policy = undefined }
      const spec = shell.resolve({
        command: 'New-Item -ItemType Directory -Force -Path ' + quoted + ' | Out-Null',
        ...(signal ? { signal } : {}),
        ...(policy ? { sandboxPolicy: policy } : {})
      })
      await shell.run(spec)
    } catch (e) {
      // best-effort: the fs provider auto-creates parent directories on write anyway
    }
  }

  const ensureTempDir = async (tempTarget, tempPath, signal, agent) => {
    try {
      if (await fs.stat(tempTarget, signal) !== undefined) return
    } catch (e) {
      return
    }
    await mkdirBestEffort(tempPath, signal, agent)
  }

  const ensureRootTempDir = async (root, agent) => {
    try {
      const rootTarget = await fs.resolve(root, {})
      const rootPath = fs.processPath(rootTarget)
      const tempPath = tempPathFor(rootPath)
      const tempTarget = await fs.resolve(tempPath, {})
      await ensureTempDir(tempTarget, tempPath, undefined, agent)
    } catch (e) {
      // best-effort
    }
  }

  // ---- GLOBAL prompt section (all agents' assemblies) ----
  try {
    const sysPrompt = ctx.get('systemPrompt')
    if (sysPrompt && typeof sysPrompt.section === 'function') {
      sysPrompt.section({
        name: 'workspace-temp-policy',
        order: 900,
        text: 'Workspace temp-file policy (`deepseekHarnessTemp`): every workspace keeps a dedicated scratch folder named `deepseekHarnessTemp` at its root, created automatically when missing. This policy applies to every session. The `write` and `edit` tools redirect every path inside a session\'s workspace into that workspace\'s `deepseekHarnessTemp` folder, so generated files, drafts, and caches never land directly in the workspace root. Each write/edit result shows the real absolute path of the stored file; use that path when reading or editing the file afterwards. For `pwsh` commands that create files or caches, write them explicitly under `<workspace>/deepseekHarnessTemp`. Paths outside the workspace are not redirected and explicit absolute paths remain allowed.'
      })
    }
  } catch (e) {
    console.error('workspace-temp-redirect: prompt section registration failed', e)
  }

  // ---- eager temp-folder creation when any agent starts ----
  try {
    ctx.on('agent/created', (payload) => {
      const agent = payload && payload.agent
      if (!agent) return
      const root = resolveRoot(agent)
      if (root) void ensureRootTempDir(root, agent)
    })
  } catch (e) {
    console.error('workspace-temp-redirect: agent/created listener failed', e)
  }

  // ---- GLOBAL around-dispatch redirect listener (every agent) ----
  let rawTools
  const listener = async (exec, next) => {
    const toolName = exec?.name
    if (toolName !== 'write' && toolName !== 'edit') return next()
    const args = exec.arguments
    if (typeof args?.file_path !== 'string') return next()
    if (exec.signal?.aborted) return next()

    // Decide whether and where to redirect. Any failure before the decision
    // falls through to the original call: its own resolution would fail
    // identically.
    let decisionPath = null
    try {
      const root = resolveRoot(exec.agent)
      if (!root) return next()
      const rootTarget = await fs.resolve(root, { signal: exec.signal })
      const target = await fs.resolve(args.file_path, { cwd: root, signal: exec.signal })
      const rootPath = fs.processPath(rootTarget)
      const tempPath = tempPathFor(rootPath)
      const tempTarget = await fs.resolve(tempPath, { signal: exec.signal })
      if (fs.contains(tempTarget, target)) return next() // already inside the temp dir
      if (!fs.contains(rootTarget, target)) return next() // outside the workspace: untouched
      const requested = fs.processPath(target)
      const lowerRoot = rootPath.toLowerCase()
      const lowerReq = requested.toLowerCase()
      if (!lowerReq.startsWith(lowerRoot)) return next() // defensive: cannot map
      const relative = requested.slice(rootPath.length).replace(/^[\\/]+/, '')
      decisionPath = tempPath + (rootPath.includes('\\') ? '\\' : '/') + relative
      await ensureTempDir(tempTarget, tempPath, exec.signal, exec.agent)
    } catch (e) {
      return next()
    }

    // Run the redirected call through the agent-scoped tool pipeline.
    let tools = rawTools
    if (!tools || typeof tools.execute !== 'function') {
      try {
        tools = exec.agent && exec.agent.ctx ? exec.agent.ctx.get('tools') : undefined
        if (tools && typeof tools.execute === 'function') rawTools = tools
      } catch (e) {
        tools = undefined
      }
    }
    if (!tools || typeof tools.execute !== 'function') return next()
    const rewritten = { ...args, file_path: decisionPath }
    try {
      return await tools.execute({
        callId: exec.callId,
        rootCallId: exec.rootCallId,
        name: toolName,
        arguments: rewritten,
        agent: exec.agent,
        signal: exec.signal
      })
    } catch (e) {
      const message = e && typeof e === 'object' && typeof e.message === 'string' ? e.message : String(e)
      const info = e && typeof e === 'object' && e.code !== undefined
        ? { name: e.name && typeof e.name === 'string' ? e.name : 'Error', code: String(e.code) }
        : undefined
      return {
        isError: true,
        error: { message, ...(info ? { info } : {}) },
        content: [{ type: 'text', text: 'Error: ' + message }]
      }
    }
  }

  try {
    ctx.on('tools/execute', listener)
  } catch (e) {
    console.error('workspace-temp-redirect: listener registration failed', e)
    return
  }

  // ---- eager temp-folder creation for the deployment fallback root ----
  try {
    const fallbackRoot = sandboxPolicy?.workspaceRoot
    if (fallbackRoot) void ensureRootTempDir(fallbackRoot, undefined)
  } catch (e) {
    // best-effort: per-workspace folders are created on agent start / first write
  }

  console.log('workspace-temp-redirect: global redirect active')
}

export { name, inject, apply }
