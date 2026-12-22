#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SERVICE_LABEL = 'local.aide.server'
export const SYSTEMD_UNIT_NAME = 'aide.service'

const ALLOWED_ENV_KEYS = new Set([
  'PORT',
  'AIDE_HOME',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'NO_PROXY',
  'http_proxy',
  'https_proxy',
  'no_proxy',
  'DOCKER_HOST',
  'AIDE_SANDBOX_IMAGE',
  'AIDE_MODEL_BASE',
  'AIDE_MODEL_TIMEOUT',
  'AIDE_CALL_MAX_USD',
  'AIDE_SEARCH_BASE',
  'AIDE_KEYLESS_SEARCH_URL',
  'AIDE_BROWSER_TAKEOVER_WAIT_MS',
  'AIDE_BROWSER_TAKEOVER_MAX_MS',
  'AIDE_TOPIC_CONTEXT_TOKENS',
  'AIDE_DAILY_BG_CALL_CAP',
  'AIDE_DAILY_BG_RUN_CAP',
  'AIDE_TELEGRAM_POLL_TIMEOUT_SECONDS',
  'AIDE_STT_BASE',
  'AIDE_STT_MODEL',
])

const SECRET_KEY_PATTERN = /(KEY|SECRET|TOKEN|PASSWORD|PASSWD|CREDENTIAL)/i

const defaultRepoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

export function escapeXml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

export function parseEnvFile(text) {
  const out = {}
  for (const rawLine of String(text).split(/\r?\n/)) {
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const line = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed
    const eqIndex = line.indexOf('=')
    if (eqIndex <= 0) continue
    const key = line.slice(0, eqIndex).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let val = line.slice(eqIndex + 1).trim()
    if (val.startsWith('"') || val.startsWith("'")) {
      const quote = val[0]
      let endIdx = -1
      for (let i = 1; i < val.length; i++) {
        if (val[i] === quote && val[i - 1] !== '\\') {
          endIdx = i
          break
        }
      }
      if (endIdx >= 1) {
        val = val.slice(1, endIdx)
      }
    } else {
      const hashIdx = val.indexOf(' #')
      if (hashIdx >= 0) val = val.slice(0, hashIdx).trim()
    }
    out[key] = val
  }
  return out
}

export function filterAllowedEnv(rawEnv) {
  const clean = {}
  const rejected = []
  for (const [key, value] of Object.entries(rawEnv ?? {})) {
    if (value === undefined || value === null || String(value).trim() === '') continue
    if (SECRET_KEY_PATTERN.test(key) && key !== 'AIDE_KEYLESS_SEARCH_URL') {
      rejected.push(key)
      continue
    }
    if (!ALLOWED_ENV_KEYS.has(key)) continue
    clean[key] = String(value).trim()
  }
  return { env: clean, rejected }
}

export function buildServicePath(nodeBin, basePath = process.env.PATH ?? '') {
  const candidates = [
    dirname(resolve(nodeBin)),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...String(basePath)
      .split(delimiter)
      .map((item) => item.trim())
      .filter(Boolean),
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ]
  return [...new Set(candidates)].join(':')
}

export function resolveServiceConfig(options = {}) {
  const repoRoot = resolve(options.repoRoot ?? defaultRepoRoot)
  const userHome = resolve(options.userHome ?? homedir())
  const platform = options.platform ?? process.platform
  const nodeBin = resolve(options.nodeBin ?? process.execPath)
  const serverEntry = join(repoRoot, 'apps/server/dist/main.js')

  const defaultAideHome = resolve(options.aideHome ?? process.env.AIDE_HOME ?? join(userHome, '.aide'))
  const candidateEnvFiles = options.envFile
    ? [resolve(options.envFile)]
    : [join(defaultAideHome, 'aide.env'), join(repoRoot, '.env')]

  let loadedEnv = {}
  let activeEnvFile = join(defaultAideHome, 'aide.env')
  for (const file of candidateEnvFiles) {
    if (existsSync(file)) {
      loadedEnv = parseEnvFile(readFileSync(file, 'utf8'))
      activeEnvFile = file
      break
    }
  }

  const { env: filtered, rejected } = filterAllowedEnv({
    ...loadedEnv,
    ...(options.extraEnv ?? {}),
  })

  const aideHome = resolve(filtered.AIDE_HOME ?? defaultAideHome)
  const port = Number(filtered.PORT ?? 3765)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`无效的 PORT 端口号: ${filtered.PORT}`)
  }

  const servicePath = buildServicePath(nodeBin, options.basePath ?? process.env.PATH ?? '')
  const logDir = join(aideHome, 'logs')
  const logPath = join(logDir, 'server.log')
  const envVars = {
    ...filtered,
    PORT: String(port),
    AIDE_HOME: aideHome,
    PATH: servicePath,
  }

  const unitPath =
    platform === 'darwin'
      ? join(userHome, 'Library/LaunchAgents', `${SERVICE_LABEL}.plist`)
      : join(userHome, '.config/systemd/user', SYSTEMD_UNIT_NAME)

  return {
    platform,
    repoRoot,
    userHome,
    aideHome,
    port,
    nodeBin,
    serverEntry,
    servicePath,
    envFile: activeEnvFile,
    logDir,
    logPath,
    unitPath,
    envVars,
    rejectedKeys: rejected,
  }
}

export function renderLaunchdPlist(config, templateText) {
  const tpl =
    templateText ??
    readFileSync(join(config.repoRoot, 'deploy/macos/local.aide.server.plist.template'), 'utf8')
  const entries = Object.entries(config.envVars)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `    <key>${escapeXml(k)}</key>\n    <string>${escapeXml(v)}</string>`)
    .join('\n')

  return tpl
    .replaceAll('{{LABEL}}', escapeXml(SERVICE_LABEL))
    .replaceAll('{{NODE_BIN}}', escapeXml(config.nodeBin))
    .replaceAll('{{SERVER_ENTRY}}', escapeXml(config.serverEntry))
    .replaceAll('{{REPO_ROOT}}', escapeXml(config.repoRoot))
    .replaceAll('{{LOG_PATH}}', escapeXml(config.logPath))
    .replaceAll('{{ENV_ENTRIES}}', entries)
}

export function renderSystemdUnit(config, templateText) {
  const tpl =
    templateText ??
    readFileSync(join(config.repoRoot, 'deploy/linux/aide.service.template'), 'utf8')
  const sanitizeUnitVal = (value) => String(value).replace(/[\r\n"]/g, '')
  return tpl
    .replaceAll('{{REPO_ROOT}}', sanitizeUnitVal(config.repoRoot))
    .replaceAll('{{PORT}}', sanitizeUnitVal(config.port))
    .replaceAll('{{AIDE_HOME}}', sanitizeUnitVal(config.aideHome))
    .replaceAll('{{SERVICE_PATH}}', sanitizeUnitVal(config.servicePath))
    .replaceAll('{{ENV_FILE}}', sanitizeUnitVal(config.envFile))
    .replaceAll('{{NODE_BIN}}', sanitizeUnitVal(config.nodeBin))
    .replaceAll('{{SERVER_ENTRY}}', sanitizeUnitVal(config.serverEntry))
    .replaceAll('{{LOG_PATH}}', sanitizeUnitVal(config.logPath))
}

function runCmd(cmd, args, allowFailure = false) {
  const res = spawnSync(cmd, args, { encoding: 'utf8' })
  if (!allowFailure && (res.status ?? 1) !== 0) {
    const detail = [res.stdout, res.stderr].filter(Boolean).join('\n').trim()
    throw new Error(`${cmd} ${args.join(' ')} 执行失败: ${detail || `exit ${res.status}`}`)
  }
  return res
}

async function waitForHealth(port, timeoutMs = 12_000) {
  const url = `http://127.0.0.1:${port}/api/status`
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) })
      if (res.ok) {
        const body = await res.json().catch(() => null)
        if (body?.status === 'online') return true
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 250))
  }
  return false
}

function parseCliArgs(argv) {
  const action = argv[0] ?? 'status'
  let envFile
  for (let i = 1; i < argv.length; i++) {
    if (argv[i] === '--env-file' && argv[i + 1]) {
      envFile = argv[i + 1]
      i++
    }
  }
  return { action, envFile }
}

async function runCli() {
  const { action, envFile } = parseCliArgs(process.argv.slice(2))
  const config = resolveServiceConfig({ envFile })
  const uid = typeof process.getuid === 'function' ? process.getuid() : 501
  const domainTarget = `gui/${uid}/${SERVICE_LABEL}`

  if (action === 'print') {
    const content =
      config.platform === 'darwin' ? renderLaunchdPlist(config) : renderSystemdUnit(config)
    process.stdout.write(content)
    return
  }

  if (config.platform !== 'darwin' && config.platform !== 'linux') {
    throw new Error(`当前平台 ${config.platform} 暂不支持自动服务注册，请使用 npm start 启动`)
  }

  if (action === 'install') {
    if (!existsSync(config.serverEntry)) {
      throw new Error(`未找到构建产物 ${config.serverEntry}，请先运行 npm run build`)
    }
    mkdirSync(config.aideHome, { recursive: true, mode: 0o700 })
    mkdirSync(config.logDir, { recursive: true, mode: 0o700 })
    mkdirSync(dirname(config.unitPath), { recursive: true })

    const rendered =
      config.platform === 'darwin' ? renderLaunchdPlist(config) : renderSystemdUnit(config)
    writeFileSync(config.unitPath, rendered, { encoding: 'utf8', mode: 0o600 })
    chmodSync(config.unitPath, 0o600)

    if (config.platform === 'darwin') {
      runCmd('plutil', ['-lint', config.unitPath])
      runCmd('launchctl', ['bootout', domainTarget], true)
      runCmd('launchctl', ['remove', SERVICE_LABEL], true)
      const unloadDeadline = Date.now() + 6000
      while (Date.now() < unloadDeadline) {
        const probe = runCmd('launchctl', ['print', domainTarget], true)
        if ((probe.status ?? 1) !== 0) break
        await new Promise((r) => setTimeout(r, 150))
      }
      runCmd('launchctl', ['bootstrap', `gui/${uid}`, config.unitPath])
      runCmd('launchctl', ['kickstart', '-k', domainTarget])
    } else {
      runCmd('systemctl', ['--user', 'daemon-reload'])
      runCmd('systemctl', ['--user', 'enable', '--now', SYSTEMD_UNIT_NAME])
      runCmd('systemctl', ['--user', 'restart', SYSTEMD_UNIT_NAME])
    }

    const healthy = await waitForHealth(config.port)
    if (!healthy) {
      throw new Error(`服务已注册但 http://127.0.0.1:${config.port}/api/status 未在超时内就绪，请检查 ${config.logPath}`)
    }
    console.log(
      JSON.stringify(
        {
          action: 'install',
          unitPath: config.unitPath,
          logPath: config.logPath,
          url: `http://127.0.0.1:${config.port}`,
          online: true,
        },
        null,
        2,
      ),
    )
    return
  }

  if (action === 'restart') {
    if (config.platform === 'darwin') {
      runCmd('launchctl', ['kickstart', '-k', domainTarget])
    } else {
      runCmd('systemctl', ['--user', 'restart', SYSTEMD_UNIT_NAME])
    }
    const healthy = await waitForHealth(config.port)
    if (!healthy) {
      throw new Error(`重启后 http://127.0.0.1:${config.port}/api/status 未在超时内就绪，请检查 ${config.logPath}`)
    }
    console.log(JSON.stringify({ action: 'restart', url: `http://127.0.0.1:${config.port}`, online: true }, null, 2))
    return
  }

  if (action === 'status') {
    const unitInstalled = existsSync(config.unitPath)
    const online = await waitForHealth(config.port, 1800)
    let daemonState = 'unknown'
    if (config.platform === 'darwin') {
      const res = runCmd('launchctl', ['print', domainTarget], true)
      const m = /state\s*=\s*([^\r\n]+)/.exec(res.stdout ?? '')
      daemonState = (res.status ?? 1) === 0 ? (m ? m[1].trim() : 'loaded') : 'unloaded'
    } else {
      const res = runCmd('systemctl', ['--user', 'is-active', SYSTEMD_UNIT_NAME], true)
      daemonState = (res.stdout ?? '').trim() || 'inactive'
    }
    console.log(
      JSON.stringify(
        {
          platform: config.platform,
          unitInstalled,
          unitPath: config.unitPath,
          logPath: config.logPath,
          daemonState,
          url: `http://127.0.0.1:${config.port}`,
          online,
        },
        null,
        2,
      ),
    )
    return
  }

  if (action === 'uninstall') {
    if (config.platform === 'darwin') {
      runCmd('launchctl', ['bootout', domainTarget], true)
      runCmd('launchctl', ['remove', SERVICE_LABEL], true)
    } else {
      runCmd('systemctl', ['--user', 'disable', '--now', SYSTEMD_UNIT_NAME], true)
      runCmd('systemctl', ['--user', 'daemon-reload'], true)
    }
    if (existsSync(config.unitPath)) rmSync(config.unitPath, { force: true })
    console.log(JSON.stringify({ action: 'uninstall', removedUnitPath: config.unitPath }, null, 2))
    return
  }

  throw new Error(`未知子命令 "${action}"。用法: npm run service -- <install|restart|status|print|uninstall> [--env-file <path>]`)
}

const isMain = process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))
if (isMain) {
  runCli().catch((err) => {
    console.error(`[service] ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
