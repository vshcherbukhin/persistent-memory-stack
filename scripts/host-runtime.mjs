import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, posix, win32 } from 'node:path'

export function supportedNode(version = process.versions.node) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version)
  if (!match) return false
  const [, major, minor] = match.map(Number)
  return major === 24 || (major === 22 && minor >= 12)
}

export function assertSupportedNode(version = process.versions.node) {
  if (!supportedNode(version)) throw new Error(`Node ${version} is outside this application's supported host versions. Use Node 24 LTS (24.x) or Node 22.12+ within 22.x, then restart the installer in that terminal. Other major versions are not validated by this application.`)
}

export function npmInvocation(args, { env = process.env, execPath = process.execPath, exists = existsSync } = {}) {
  const candidates = [env.npm_execpath, join(dirname(execPath), 'node_modules/npm/bin/npm-cli.js'), join(dirname(execPath), '../lib/node_modules/npm/bin/npm-cli.js')]
  const cli = candidates.find(path => path && /npm-cli\.js$/i.test(path) && exists(path))
  if (!cli) throw new Error('Cannot locate npm-cli.js. Install Node with npm, then run this command through npm.')
  return { command: execPath, args: [cli, ...args] }
}

export function gitBashCandidates(env = process.env) {
  const roots = [env.ProgramW6432, env.ProgramFiles, env['ProgramFiles(x86)']].filter(Boolean)
  return [env.PM_GIT_BASH, ...roots.map(root => win32.join(root, 'Git/bin/bash.exe')),
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs/Git/bin/bash.exe')].filter(Boolean)
}

export function findGitBash(env = process.env, exists = existsSync, probe = spawnSync) {
  for (const candidate of gitBashCandidates(env)) {
    if (!win32.isAbsolute(candidate) || !exists(candidate)) continue
    const result = probe(candidate, ['--noprofile', '--norc', '-c', 'uname -s'], { encoding: 'utf8', windowsHide: true, timeout: 5000 })
    if (result.status === 0 && /^(MINGW|MSYS)/.test(result.stdout?.trim())) return candidate
  }
  throw new Error('Git for Windows Bash is required. Install Git for Windows or set PM_GIT_BASH to its full bin/bash.exe path. The WSL bash.exe launcher is not supported.')
}

/** npm scripts and their shebangs must resolve the same Node as their launcher. */
export function nodeEnvironment({ platform = process.platform, env = process.env, execPath = process.execPath } = {}) {
  if (platform === 'win32') return { ...env }
  const runtimeDir = posix.dirname(execPath)
  return { ...env, PATH: [runtimeDir, ...(env.PATH ?? '').split(':').filter(path => path && path !== runtimeDir)].join(':') }
}

export function hostEnvironment({ platform = process.platform, env = process.env, bash, home = homedir(), execPath = process.execPath, exists = existsSync } = {}) {
  if (platform !== 'win32') {
    const result = nodeEnvironment({ platform, env, execPath })
    if (platform === 'darwin') {
      const macHome = env.HOME || home
      const dockerBins = [posix.join(macHome, '.docker/bin'), '/Applications/Docker.app/Contents/Resources/bin',
        posix.join(macHome, 'Applications/Docker.app/Contents/Resources/bin')]
      const available = dockerBins.filter(path => exists(posix.join(path, 'docker')))
      result.PATH = [...new Set([...result.PATH.split(':'), ...available])].join(':')
    }
    return result
  }
  if (!bash) throw new Error('A validated Git for Windows Bash path is required.')
  const pathKey = Object.keys(env).find(key => key.toLowerCase() === 'path') ?? 'PATH'
  const result = { ...env }
  // Windows environment keys are case insensitive; never pass both Path and PATH.
  for (const key of Object.keys(result)) if (key.toLowerCase() === 'path') delete result[key]
  const gitRoot = win32.resolve(win32.dirname(bash), /[\\/]usr[\\/]bin[\\/]bash\.exe$/i.test(bash) ? '../..' : '..')
  result.PATH = [win32.join(gitRoot, 'bin'), win32.join(gitRoot, 'usr/bin'), env[pathKey] ?? '',
    env.LOCALAPPDATA && win32.join(env.LOCALAPPDATA, 'Programs/Ollama'),
    env.ProgramFiles && win32.join(env.ProgramFiles, 'Docker/Docker/resources/bin'),
  ].filter(Boolean).join(';')
  result.HOME = (env.HOME && /^(?:[a-z]:[\\/]|\\\\)/i.test(env.HOME) ? env.HOME : home).replaceAll('\\', '/')
  result.PM_GIT_BASH = bash
  result.MSYS_NO_PATHCONV = '1'
  result.MSYS2_ARG_CONV_EXCL = '*'
  return result
}

export function run(command, args, options = {}) {
  return new Promise((resolveRun, reject) => {
    const child = spawn(command, args, { stdio: 'inherit', windowsHide: true, ...options })
    child.once('error', reject)
    child.once('exit', (code, signal) => code === 0 ? resolveRun() : reject(new Error(`${command} failed (${signal ?? code ?? 'unknown exit'}).`)))
  })
}

export function runNpm(args, options = {}, { platform = process.platform, execPath = process.execPath, exists = existsSync, runCommand = run } = {}) {
  const env = nodeEnvironment({ platform, execPath, env: options.env ?? process.env })
  const invocation = npmInvocation(args, { env, execPath, exists })
  return runCommand(invocation.command, invocation.args, { ...options, env })
}
