import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const image = 'python@sha256:4c47124a8391cb7a9f571164147d154777cf012a4ece5f86097130d7a4478111'
const probe = readFileSync(new URL('./probe.py', import.meta.url), 'utf8')

export function localEngine(home, owner = randomUUID()) {
  assert.match(owner, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
  const env = { PATH: process.env.PATH, HOME: home, LC_ALL: 'C' }
  const prefix = ['--config', home, '--host', 'unix:///var/run/docker.sock']
  const label = `aide.experiment=${owner}`
  function docker(...args) {
    return execFileSync('docker', [...prefix, ...args], {
      cwd: home, env, encoding: 'utf8', timeout: 10000, maxBuffer: 16384, stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
  }
  const version = docker('version', '--format', '{{.Server.Version}}')
  const platform = docker('image', 'inspect', '--format', '{{.Os}}/{{.Architecture}}', image)
  assert.equal(docker('info', '--format', '{{.CgroupVersion}} {{.MemoryLimit}} {{.CPUCfsQuota}} {{.PidsLimit}}'), '2 true true true')

  function owned() {
    const result = docker('container', 'ls', '-aq', '--no-trunc', '--filter', `label=${label}`)
    const ids = result ? result.split('\n') : []
    for (const id of ids) assert.match(id, /^[a-f0-9]{64}$/)
    return ids
  }

  function create(mode) {
    assert.ok(mode === 'hold' || mode === 'check')
    const id = docker('create', '--pull=never', '--label', label, '--network=none', '--ipc=none',
      '--read-only', '--user=65534:65534', '--cap-drop=ALL', '--security-opt=no-new-privileges',
      '--memory=64m', '--memory-swap=64m', '--cpus=0.5', '--pids-limit=16', '--log-driver=none',
      '--tmpfs', '/work:rw,noexec,nosuid,nodev,size=1m,uid=65534,gid=65534,mode=0700', '--workdir=/work',
      '--mount', `type=bind,src=${join(home, mode, 'input')},dst=/input,readonly`,
      '--entrypoint=/usr/local/bin/python3', image, '-I', '-B', '-S', '-c', probe, mode)
    verify(id, mode)
    return id
  }

  function verify(id, mode) {
    if (!owned().includes(id)) throw Error('容器不属于本批实验')
    assert.equal(docker('inspect', '--format', '{{.Config.Image}}', id), image)
    const config = JSON.parse(docker('inspect', '--format', '{{json .HostConfig}}', id))
    assert.equal(config.NetworkMode, 'none')
    assert.equal(config.ReadonlyRootfs, true)
    assert.equal(config.Privileged, false)
    assert.equal(config.Binds?.length ?? 0, 0)
    assert.equal(config.Mounts.length, 1)
    const [input] = config.Mounts
    assert.equal(input.Type, 'bind')
    const modes = mode ? [mode] : ['hold', 'check']
    if (!modes.some((key) => input.Source === join(home, key, 'input'))) throw Error('挂载来源与登记不符')
    assert.equal(input.Target, '/input')
    assert.equal(input.ReadOnly, true)
  }

  function hold(id) {
    const client = spawn('docker', [...prefix, 'start', '-a', id], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''
    const closed = new Promise((resolve) => {
      const watchdog = setTimeout(() => client.kill('SIGKILL'), 35000)
      client.once('close', (code) => {
        clearTimeout(watchdog)
        resolve(code)
      })
    })
    const ready = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('等待隔离任务就绪超时')), 10000)
      client.once('error', reject)
      client.stderr.resume()
      client.stdout.setEncoding('utf8').on('data', (chunk) => {
        if (text.length + chunk.length > 4096) return reject(Error('回执过大'))
        text += chunk
        if (text.includes('\n')) {
          clearTimeout(timer)
          resolve(text.trim())
        }
      })
      closed.then(() => {
        clearTimeout(timer)
        reject(Error('等待任务提前退出'))
      })
    })
    return { ready, closed }
  }

  function remove(id, mode) {
    verify(id, mode)
    docker('container', 'rm', '--force', '--volumes', id)
    assert.ok(!owned().includes(id))
  }

  return {
    owner, image, version, platform, create, hold, remove, owned,
    start(id) {
      verify(id, 'hold')
      docker('start', id)
    },
    check: (id) => docker('start', '-a', id),
    readResult(id) {
      assert.ok(owned().includes(id))
      return docker('exec', '--user=65534:65534', id, '/usr/local/bin/python3', '-I', '-B', '-S', '-c',
        `from pathlib import Path
print(Path('/work/result').read_text())`)
    },
    state: (id) => docker('inspect', '--format', '{{.State.Status}} {{.State.ExitCode}}', id),
  }
}
