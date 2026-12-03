/**
 * persistent-memory-onboard — the local installer server.
 *
 * SECURITY: binds 127.0.0.1 ONLY (loopback, single-user desktop). It deliberately
 * runs privileged install commands (brew/docker/npm) on the user's machine — that
 * is its job — and is single-use + self-terminating. It MUST NOT be containerized
 * or shipped to the server. Secrets (token, passwords) live in memory + the .env
 * file the stack already needs; masked in every preview.
 */
import { spawn } from 'node:child_process'
import { readFileSync, existsSync } from 'node:fs'
import { dirname, join, win32 } from 'node:path'
import { homedir } from 'node:os'
import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { registerEnvWriteRoute } from './env-route.js'
import { registerInstallRoute } from './install-route.js'
import { readInstalledEmbeddingPin } from './installed-embedding.js'
import {
  buildPrereqInstallPlan,
  prereqInstallCapabilities,
  parseCommandPresence,
  parseOllamaTags,
  hasModel,
  homebrewManualInstallCommands,
  manualPrereqHint,
  type PrereqComponent,
  type PrereqInstallStep,
  PREREQ_COMPONENTS,
  node24FromWingetVersions,
} from './prereq.js'
import { parseEnvFile, type WizardPayload } from './install.js'
import { readApps } from './detect.js'
import { readResources } from './resources.js'
import { resourceGate } from './resource-gate.js'
import { recommendResources } from '../shared/resource-policy.js'
import { registerEmbeddingTestRoute } from './embedding-test.js'
import { readEmbeddingSelection } from './embedding-config.js'
import { parseEnv } from 'node:util'
import { readDefaultRule, defaultMemoryBlock } from './rule.js'
import { originGuardReason } from './guard.js'
import { testExtractionConnection, type ExtractionProvider } from './extraction-test.js'
import { hostCommand, hostEnvironment, nativeWindowsPath, presenceCommand } from './host.js'
import { IdleLifecycle } from './idle-lifecycle.js'
import { createNdjsonStream } from './ndjson.js'
import { createPrereqOutputParser } from './progress.js'
import { chooseFolder } from './folder-picker.js'
import { agentProfileEnvironment } from './agent-profiles.js'
import { readEnvironment } from './environment.js'
import { registerMutationNonce } from './session-guard.js'

const PORT = Number(process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : process.env.ONBOARD_PORT ?? 4319)
const PM_ROOT = process.platform === 'win32' ? nativeWindowsPath(process.env.PM_ROOT ?? process.cwd()) : process.env.PM_ROOT ?? process.cwd()
const API_URL = process.env.API_URL ?? 'http://localhost:8090'
const DEFAULT_DASHBOARD_URL = 'http://localhost:3200'
const ENV_PATH = join(PM_ROOT, '.env.persistent-memory')
// This server runs on the host; generated Compose environments address the same
// host service through Docker's hostname instead.
const OLLAMA_URL = (process.env.OLLAMA_URL ?? 'http://localhost:11434')
  .replace('host.docker.internal', 'localhost').replace(/\/$/, '')

// In-memory only — the captured bootstrap token (shown once; never persisted).
let bootstrapToken: string | null = null
const dashboardUrl = process.env.DASHBOARD_URL ?? process.env.ADMIN_URL ?? DEFAULT_DASHBOARD_URL

const app = Fastify({ logger: false })
const idleLifecycle = new IdleLifecycle()
app.addHook('onRequest', async () => { idleLifecycle.touch() })

// ── DNS-rebinding guard (loopback-only; privileged install endpoints) ────────────
// Applies to /api/* only — /healthz and static assets are exempt. Rejects any
// request whose Host is not loopback:<PORT>, and any POST carrying a foreign Origin.
app.addHook('onRequest', async (req, reply) => {
  if (!req.url.startsWith('/api')) return
  const reason = originGuardReason(req.method, req.headers.host, req.headers.origin, PORT)
  if (reason) return reply.code(403).send({ error: reason })
})
registerMutationNonce(app)

function execCapture(cmd: string, args: string[]): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve) => {
    let resolved: ReturnType<typeof hostCommand>
    try { resolved = hostCommand(cmd, args) } catch (error) { resolve({ code: 1, stdout: String(error) }); return }
    const child = spawn(resolved.command, resolved.args, { env: resolved.env, windowsHide: true })
    const timeout = setTimeout(() => child.kill(), 10_000)
    let stdout = ''
    child.stdout.on('data', (b: Buffer) => (stdout += b.toString()))
    child.stderr.on('data', (b: Buffer) => (stdout += b.toString()))
    child.on('error', () => { clearTimeout(timeout); resolve({ code: 1, stdout }) })
    child.on('close', (code) => { clearTimeout(timeout); resolve({ code: code ?? 1, stdout }) })
  })
}

async function detectBrewPath(): Promise<string | null> {
  if (process.platform !== 'darwin') return null
  const which = await execCapture('which', ['brew'])
  if (which.code === 0 && which.stdout.trim()) return which.stdout.trim().split(/\r?\n/)[0] ?? null
  for (const p of ['/opt/homebrew/bin/brew', '/usr/local/bin/brew']) {
    if (existsSync(p)) return p
  }
  return null
}

async function brewEnv(): Promise<NodeJS.ProcessEnv> {
  const brew = await detectBrewPath()
  const env = hostEnvironment()
  if (!brew) return env
  const out = await execCapture(brew, ['shellenv'])
  for (const line of out.stdout.split(/\r?\n/)) {
    const m = /^export\s+([A-Z0-9_]+)="?([^";]+)"?;?$/.exec(line.trim())
    if (m) env[m[1]!] = m[2]!
  }
  env.PATH = [dirname(brew), env.PATH ?? process.env.PATH ?? ''].filter(Boolean).join(':')
  Object.assign(process.env, env)
  return env
}

async function prereqState() {
  const saved = existsSync(ENV_PATH) ? parseEnv(readFileSync(ENV_PATH, 'utf8')) as Record<string, string> : {}
  const [environment, brewPath, wingetWhich, ollamaWhich, ollamaTags] = await Promise.all([
    readEnvironment({ root: PM_ROOT, env: saved }),
    detectBrewPath(),
    process.platform === 'win32' ? execCapture(presenceCommand('winget').command, presenceCommand('winget').args) : Promise.resolve({ code: 1, stdout: '' }),
    execCapture(presenceCommand('ollama').command, presenceCommand('ollama').args),
    fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok ? r.json() : null).catch(() => null),
  ])
  const models = parseOllamaTags(ollamaTags)
  const wingetPath = parseCommandPresence('WinGet', wingetWhich.stdout, wingetWhich.code).path ?? null
  const dockerDesktopPath = process.platform === 'win32' ? win32.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Docker', 'Docker', 'Docker Desktop.exe') : null
  const hasDockerDesktop = !!dockerDesktopPath && existsSync(dockerDesktopPath)
  const ollamaPresence = parseCommandPresence('Ollama', ollamaWhich.stdout, ollamaWhich.code)
  const ollamaInstalled = !!ollamaPresence.installed
  const ollamaRunning = !!ollamaTags && typeof ollamaTags === 'object'
    && 'models' in ollamaTags && Array.isArray(ollamaTags.models)
  return {
    ...environment.checks,
    environment,
    platform: process.platform,
    automaticInstallSupported: process.platform === 'darwin' || process.platform === 'win32',
    automaticInstallComponents: prereqInstallCapabilities(process.platform, { winget: !!wingetPath, dockerDesktop: hasDockerDesktop }),
    wingetPath, dockerDesktopPath, hasDockerDesktop,
    manualHints: process.platform === 'darwin' ? null : Object.fromEntries(
      PREREQ_COMPONENTS.filter(key => key !== 'homebrew').map((key) => [key,
        key === 'ollama' && process.platform === 'win32'
          ? 'Choose Install to download the official Ollama installer, or Start to run an existing installation. The wizard checks readiness automatically.'
          : manualPrereqHint(key, process.platform)]),
    ),
    homebrew: {
      ok: process.platform === 'darwin' ? !!brewPath : true,
      installed: !!brewPath,
      path: brewPath,
      detail: process.platform === 'darwin'
        ? brewPath ? `Homebrew found at ${brewPath}.` : 'Homebrew not found.'
        : 'Homebrew not required on this platform.',
      manualInstall: process.platform === 'darwin' && !brewPath
        ? homebrewManualInstallCommands(process.arch)
        : null,
    },
    ollama: {
      ok: ollamaInstalled && ollamaRunning,
      installed: ollamaInstalled,
      running: ollamaRunning,
      path: ollamaPresence.path,
      detail: !ollamaInstalled
        ? 'Ollama not installed.'
        : !ollamaRunning
          ? 'Ollama is installed but its configured endpoint is unreachable.'
          : `${models.length} model(s) pulled.`,
    },
    models: models.map((m) => m.name),
    recommendedModelPresent: hasModel(models, 'qwen3-embedding:4b'),
  }
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function prereqReady(component: PrereqComponent, state: Awaited<ReturnType<typeof prereqState>>): boolean {
  if (component === 'homebrew') return !!state.homebrew.ok
  if (component === 'node' || component === 'npm' || component === 'git' || component === 'bash') return !!state[component].ok
  if (component === 'docker' || component === 'compose' || component === 'buildx') return !!state.docker.ok && !!state.compose.ok && !!state.buildx.ok
  if (component === 'ollama') return !!state.ollama.ok
  return false
}

async function waitForPrereqReady(component: PrereqComponent, emit: (e: unknown) => void): Promise<boolean> {
  emit({ type: 'progress', id: `wait-${component}`, stage: 'ready' })
  const deadline = Date.now() + 180_000
  for (let i = 0; i < 90 && Date.now() < deadline; i++) {
    const state = await prereqState()
    if (prereqReady(component, state)) {
      emit({ type: 'stdout', id: `wait-${component}`, chunk: `${component} is ready.\n` })
      return true
    }
    const detail =
      component === 'homebrew' ? state.homebrew.detail :
        component === 'node' || component === 'npm' || component === 'git' || component === 'bash' ? state[component].detail :
          component === 'ollama' ? state.ollama.detail :
            `${state.docker.detail} ${state.compose.detail}`
    emit({ type: 'stdout', id: `wait-${component}`, chunk: `${component}: ${detail} (${i + 1}/90)\n` })
    await sleep(2000)
  }
  return false
}

// ── Liveness ──────────────────────────────────────────────────────────────────
app.get('/healthz', async () => ({ ok: true }))

// ── Prerequisite probes ─────────────────────────────────────────────────────────
app.get('/api/prereqs', async () => {
  return prereqState()
})

async function runPrereqStep(step: PrereqInstallStep, emit: (e: unknown) => void): Promise<boolean> {
  const env = { ...(await brewEnv()), ...(step.env ?? {}), PM_OLLAMA_URL: OLLAMA_URL }
  const cmd = step.cmd[0] === 'brew' ? (await detectBrewPath()) ?? 'brew' : step.cmd[0]!
  emit({ type: 'step-start', id: step.id, name: step.name })
  return new Promise((resolve) => {
    const resolved = hostCommand(cmd, step.cmd.slice(1), { env })
    const child = spawn(resolved.command, resolved.args, {
      env: resolved.env,
      windowsHide: true,
      detached: !!step.detached,
      stdio: step.detached ? 'ignore' : ['ignore', 'pipe', 'pipe'],
    })
    if (step.detached) child.once('spawn', () => {
      child.unref()
      emit({ type: 'stdout', id: step.id, chunk: `${step.name} requested.\n` })
      emit({ type: 'step-done', id: step.id, ok: true })
      resolve(true)
    })
    const stdout = createPrereqOutputParser(step.id, emit)
    const stderr = createPrereqOutputParser(step.id, emit)
    child.stdout?.on('data', (b: Buffer) => stdout.write(b))
    child.stderr?.on('data', (b: Buffer) => stderr.write(b))
    child.on('error', (err) => {
      emit({ type: 'stdout', id: step.id, chunk: `spawn error: ${err.message}\n` })
      emit({ type: 'step-done', id: step.id, ok: false })
      resolve(false)
    })
    child.on('close', (code) => {
      stdout.end()
      stderr.end()
      if (step.detached) return
      const ok = code === 0
      emit({ type: 'step-done', id: step.id, ok })
      resolve(ok)
    })
  })
}

let prerequisiteInstallActive = false
app.post<{ Body: { component: PrereqComponent; resourceAcknowledged?: boolean } }>('/api/prereqs/install', async (req, reply) => {
  if (!PREREQ_COMPONENTS.includes(req.body?.component)) return reply.code(400).send({ error: 'unknown_prerequisite', message: 'Choose a supported prerequisite action.' })
  if (installationActive || prerequisiteInstallActive) return reply.code(409).send({ error: 'installation_active', message: 'An installation is already running. Wait for it to finish.' })
  if (req.body?.component === 'ollama') {
    const snapshot = await readResources({ installPath: PM_ROOT })
    const blocked = resourceGate(snapshot, { provider: 'ollama', model: 'nomic-embed-text' }, req.body.resourceAcknowledged === true)
    if (blocked) return reply.code(422).send({ error: 'resource_requirements', message: blocked })
  }
  if (installationActive || prerequisiteInstallActive) return reply.code(409).send({ error: 'installation_active', message: 'An installation is already running. Wait for it to finish.' })
  const stream = createNdjsonStream(reply)
  const { emit } = stream
  prerequisiteInstallActive = true
  const releaseWork = idleLifecycle.beginWork()
  try {
    const state = await prereqState()
    const nodeVersions = process.platform === 'win32' && (req.body.component === 'node' || req.body.component === 'npm')
      ? await execCapture('winget', ['show', '--id', 'OpenJS.NodeJS.LTS', '--exact', '--source', 'winget', '--versions', '--accept-source-agreements']) : null
    const brewPath = state.homebrew.path
    const hasBrewOllama = req.body.component === 'ollama' && !state.ollama.running && state.ollama.installed && !!brewPath
      && (await execCapture(brewPath, ['list', '--versions', 'ollama'])).code === 0
    const plan = buildPrereqInstallPlan(req.body.component, {
      platform: process.platform,
      brewPath: state.homebrew.path,
      hasDocker: !!state.docker.installed,
      hasCompose: !!state.compose.ok,
      hasOllama: !!state.ollama.installed,
      ollamaRunning: state.ollama.running,
      hasBrewOllama,
      root: PM_ROOT,
      wingetPath: state.wingetPath, dockerDesktopPath: state.dockerDesktopPath, hasDockerDesktop: state.hasDockerDesktop,
      node24Version: nodeVersions?.code === 0 ? node24FromWingetVersions(nodeVersions.stdout) : null,
    })
    emit({ type: 'run-start', steps: plan.map((s) => ({ id: s.id, name: s.name })) })
    for (const step of plan) {
      const ok = await runPrereqStep(step, emit)
      if (!ok) {
        emit({ type: 'error', id: step.id, message: `Step "${step.name}" failed.` })
        emit({ type: 'done', ok: false })
        return
      }
    }
    if (req.body.component === 'node' || req.body.component === 'npm') {
      // Replacing the binary on disk cannot change this already-running process.
      emit({ type: 'stdout', id: 'node-restart', chunk: 'Node 24 was installed. Stop this installer with Ctrl+C, open a terminal using Node 24 (verify with node -v), then run npm run install-persistent-memory again. The current installer must be restarted before continuing.\n' })
      emit({ type: 'done', ok: true, restartRequired: true })
      return
    }
    const ready = await waitForPrereqReady(req.body.component, emit)
    if (!ready) {
      const hint = req.body.component === 'ollama'
        ? ' Check the configured Ollama endpoint.' + (process.platform === 'darwin' ? ' For a Homebrew installation, run brew services info ollama in Terminal.' : '')
        : ''
      emit({ type: 'error', message: `${req.body.component} did not become ready in time.${hint}` })
      emit({ type: 'done', ok: false })
      return
    }
    emit({ type: 'done', ok: true })
  } catch (e) {
    emit({ type: 'error', message: e instanceof Error ? e.message : String(e) })
    emit({ type: 'done', ok: false })
  } finally {
    prerequisiteInstallActive = false
    releaseWork()
    stream.end()
  }
})

// ── System specs (→ recommended model) + installed agent apps ────────────────────
app.get('/api/specs', async () => {
  const resources = await readResources({ installPath: PM_ROOT })
  return { totalMemGB: resources.host.totalMemoryBytes == null ? null : resources.host.totalMemoryBytes / 1e9, recommended: recommendResources(resources), resources }
})
app.get('/api/resources', async () => readResources({ installPath: PM_ROOT }))
app.get('/api/apps', async () => readApps())

// The host dialog appears only when the user chooses a project folder.
app.post('/api/choose-folder', async () => chooseFolder(process.platform, execCapture))

// ── Default memory rule (editable in the wizard) ─────────────────────────────────
app.get('/api/rule/default', async () => ({
  ruleText: readDefaultRule(),
  memoryBlock: defaultMemoryBlock('@rules/persistent-memory.md'),
  rulePath: '.claude/rules/persistent-memory.md',
}))

// ── Test a REMOTE server (flows 2/3): public /config + token-gated /whoami ─────────
interface ExtractionTestBody {
  provider?: ExtractionProvider
  model?: string
  apiKey?: string
}

app.post<{ Body: ExtractionTestBody }>('/api/extraction/test', async (req) => {
  const provider = req.body.provider === 'openai' ? 'openai' : 'anthropic'
  const existing = existingUserKeys()
  const apiKey = (req.body.apiKey ?? '').trim() || (provider === 'anthropic' ? existing.ANTHROPIC_API_KEY : existing.OPENAI_API_KEY) || ''
  return testExtractionConnection({
    provider,
    model: req.body.model ?? '',
    apiKey,
  })
})

// ── Ollama: pull a model (NDJSON progress) ──────────────────────────────────────
app.post<{ Body: { model: string; resourceAcknowledged?: boolean } }>('/api/ollama/pull', async (req, reply) => {
  if (installationActive || prerequisiteInstallActive) return reply.code(409).send({ error: 'installation_active', message: 'An installation is already running. Wait for it to finish.' })
  const blocked = resourceGate(await readResources({ installPath: PM_ROOT }), { provider: 'ollama', model: req.body?.model ?? '' }, req.body?.resourceAcknowledged === true)
  if (blocked) return reply.code(422).send({ error: 'resource_requirements', message: blocked })
  if (installationActive || prerequisiteInstallActive) return reply.code(409).send({ error: 'installation_active', message: 'An installation is already running. Wait for it to finish.' })
  prerequisiteInstallActive = true
  const stream = createNdjsonStream(reply)
  const { emit } = stream
  const releaseWork = idleLifecycle.beginWork()
  try {
    await new Promise<void>((resolve) => {
      const resolved = hostCommand('ollama', ['pull', req.body.model])
      const child = spawn(resolved.command, resolved.args, { env: resolved.env, windowsHide: true })
      child.stdout.on('data', (b: Buffer) => emit({ type: 'stdout', chunk: b.toString() }))
      child.stderr.on('data', (b: Buffer) => emit({ type: 'stdout', chunk: b.toString() }))
      child.on('error', (err) => emit({ type: 'error', message: err.message }))
      child.on('close', (code) => {
        emit({ type: 'done', ok: code === 0 })
        resolve()
      })
    })
  } catch (error) {
    emit({ type: 'error', message: error instanceof Error ? error.message : String(error) })
    emit({ type: 'done', ok: false })
  } finally {
    prerequisiteInstallActive = false
    releaseWork()
    stream.end()
  }
})

// Only provider-key presence is exposed to the browser. Generated service secrets
// stay server-side and are preserved when the wizard saves an existing env file.
function existingUserKeys(): Record<string, string> {
  if (!existsSync(ENV_PATH)) return {}
  const env = parseEnvFile(readFileSync(ENV_PATH, 'utf8'))
  const out: Record<string, string> = {}
  for (const k of [
    'ANTHROPIC_API_KEY',
    'OPENAI_API_KEY',
    'VOYAGE_API_KEY',
  ]) {
    if (env[k] && env[k].trim()) out[k] = env[k]
  }
  return out
}

app.get('/api/env/existing', async () => {
  const k = existingUserKeys()
  const env = existsSync(ENV_PATH) ? parseEnv(readFileSync(ENV_PATH, 'utf8')) as Record<string, string> : {}
  return {
    anthropicKeyPresent: Boolean(k.ANTHROPIC_API_KEY),
    openaiKeyPresent: Boolean(k.OPENAI_API_KEY),
    voyageKeyPresent: Boolean(k.VOYAGE_API_KEY),
    embedding: readEmbeddingSelection(env),
  }
})

// ── Generate + write the .env ───────────────────────────────────────────────────
registerEnvWriteRoute(app, ENV_PATH, {
  readInstalledPin: () => readInstalledEmbeddingPin(PM_ROOT, ENV_PATH),
  canWrite: () => !installationActive && !prerequisiteInstallActive,
})
registerEmbeddingTestRoute(app, ENV_PATH, {
  checkLocalResources: async selection => resourceGate(await readResources({ installPath: PM_ROOT }), selection, (selection as typeof selection & { resourceAcknowledged?: boolean }).resourceAcknowledged === true),
  beginTest: () => {
    if (installationActive || prerequisiteInstallActive) return null
    prerequisiteInstallActive = true
    const releaseWork = idleLifecycle.beginWork()
    return () => { prerequisiteInstallActive = false; releaseWork() }
  },
})

// ── Run the install (NDJSON stream) — flow-aware ─────────────────────────────────
interface InstallBody {
  resourceAcknowledged?: boolean
  flow?: 'full' | 'engine' | 'mcp'
  mcpRuntime?: 'stream' | 'node'
  personalMemoryEnabled?: boolean
  memoryInstallMode?: 'shared-only' | 'personal-only' | 'personal-and-shared'
  defaultMemorySurface?: 'personal' | 'shared'
  personalApiUrl?: string
  personalUserToken?: string
  sharedApiUrl?: string
  sharedUserToken?: string
  teamName?: string
  userEmail?: string
  userName?: string
  userPassword?: string
  remoteApiUrl?: string
  remoteOllamaUrl?: string
  remoteToken?: string
  pullModel?: string
  apps?: { claudeCli?: boolean; claudeDesktop?: boolean; codexCli?: boolean; codexDesktop?: boolean }
  regLevel?: 'global' | 'project'
  projectPaths?: string[]
  ruleBody?: string
  memoryBlock?: string
}

/** Build the WizardPayload from the request body + server-side defaults. The
 * remote token is used only transiently here (passed to the register step → the
 * MCP config files); it is NEVER written to .env.persistent-memory. */
function buildWizardPayload(body: InstallBody): WizardPayload {
  const flow = body.flow ?? 'full'
  const mcpRuntime = 'stream'
  const localApi = 'http://localhost:8090'
  const localOllama = 'http://localhost:11434'
  const streamUrl = 'http://127.0.0.1:8091/mcp'
  const personalApiUrl = localApi
  const memoryInstallMode = 'personal-only' as const
  const personalMemoryEnabled = true
  const defaultMemorySurface = 'personal' as const
  return {
    flow,
    mcpRuntime,
    personalMemoryEnabled,
    memoryInstallMode,
    defaultMemorySurface,
    personalApiUrl,
    personalUserToken: body.personalUserToken,
    apiUrl: personalApiUrl,
    ollamaUrl: localOllama,
    streamUrl,
    token: '',
    pullModel: body.pullModel,
    wrapperPath: join(PM_ROOT, 'apps', 'mcp', 'persistent-memory-mcp.sh'),
    home: homedir(),
    profileEnv: agentProfileEnvironment(process.env),
    apps: {
      claudeCli: body.apps?.claudeCli ?? false,
      claudeDesktop: body.apps?.claudeDesktop ?? false,
      codexCli: body.apps?.codexCli ?? false,
      codexDesktop: body.apps?.codexDesktop ?? false,
    },
    regLevel: body.regLevel ?? 'global',
    projectPaths: body.projectPaths ?? [],
    ruleBody: body.ruleBody && body.ruleBody.trim() ? body.ruleBody : readDefaultRule(),
    memoryBlock: body.memoryBlock && body.memoryBlock.trim() ? body.memoryBlock : defaultMemoryBlock('@rules/persistent-memory.md'),
  }
}

let installationActive = false
registerInstallRoute<InstallBody>(app, {
  root: PM_ROOT, envPath: ENV_PATH,
  beginInstallation: () => {
    if (installationActive || prerequisiteInstallActive) return null
    installationActive = true
    const releaseWork = idleLifecycle.beginWork()
    return () => { installationActive = false; releaseWork() }
  },
  readResources: () => readResources({ installPath: PM_ROOT }),
  checkEnvironment: (env) => readEnvironment({ root: PM_ROOT, env }),
  buildWizard: buildWizardPayload,
  onToken: token => { bootstrapToken = token },
})

// ── The dashboard URL (so the Done screen knows where to redirect) ───────────────
app.get('/api/finish', async () => ({ dashboardUrl, hasToken: bootstrapToken !== null }))

// ── Self-terminate (after the redirect to the dashboard) ─────────────────────────
app.post('/api/shutdown', async (_req, reply) => {
  reply.send({ ok: true })
  setTimeout(() => process.exit(0), 250)
})

// ── Static SPA (built by vite into web/dist) + SPA fallback ──────────────────────
const DIST = join(PM_ROOT, 'apps', 'onboard', 'web', 'dist')
if (existsSync(DIST)) {
  await app.register(fastifyStatic, { root: DIST })
  app.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api') || req.url === '/healthz') return reply.code(404).send({ error: 'not_found' })
    return reply.sendFile('index.html')
  })
}

// Idle self-exit applies only after all host operations have finished. Streaming
// work can run for hours without another request, including after a tab closes.
setInterval(() => {
  if (idleLifecycle.shouldExit()) process.exit(0)
}, 60_000).unref()

await app.listen({ host: '127.0.0.1', port: PORT })
// eslint-disable-next-line no-console
console.log(`onboard: http://127.0.0.1:${PORT}`)
