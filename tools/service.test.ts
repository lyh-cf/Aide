import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  filterAllowedEnv,
  parseEnvFile,
  renderLaunchdPlist,
  renderSystemdUnit,
  resolveServiceConfig,
  SERVICE_LABEL,
} from './service.mjs'

describe('self-hosting service templates & config sanitizer', () => {
  it('parses .env files with comments, quotes, and export prefixes while rejecting secret keys', () => {
    const parsed = parseEnvFile(`
      # Comment line
      PORT=3765
      export HTTP_PROXY="http://127.0.0.1:7890"
      NO_PROXY='localhost,127.0.0.1,::1' # inline note skipped inside quotes
      AIDE_MODEL_TIMEOUT=20000 # trailing comment
      OPENAI_API_KEY=sk-should-never-enter-service-plist
      FEISHU_APP_SECRET=sec-123
      TELEGRAM_BOT_TOKEN=tok-456
    `)

    expect(parsed.PORT).toBe('3765')
    expect(parsed.HTTP_PROXY).toBe('http://127.0.0.1:7890')
    expect(parsed.NO_PROXY).toBe('localhost,127.0.0.1,::1')
    expect(parsed.AIDE_MODEL_TIMEOUT).toBe('20000')

    const { env, rejected } = filterAllowedEnv(parsed)
    expect(env).toEqual({
      PORT: '3765',
      HTTP_PROXY: 'http://127.0.0.1:7890',
      NO_PROXY: 'localhost,127.0.0.1,::1',
      AIDE_MODEL_TIMEOUT: '20000',
    })
    expect(rejected).toEqual(
      expect.arrayContaining(['OPENAI_API_KEY', 'FEISHU_APP_SECRET', 'TELEGRAM_BOT_TOKEN']),
    )
  })

  it('renders valid macOS launchd plist with XML escaping and Linux systemd user unit', () => {
    const sandbox = mkdtempSync(join(tmpdir(), 'aide-service-test-'))
    try {
      const envFile = join(sandbox, 'aide.env')
      writeFileSync(
        envFile,
        [
          'PORT=3876',
          'HTTP_PROXY=http://127.0.0.1:7890',
          'NO_PROXY=localhost,127.0.0.1&internal',
          'OPENAI_API_KEY=sk-secret-must-be-stripped',
        ].join('\n'),
        'utf8',
      )

      const macCfg = resolveServiceConfig({
        platform: 'darwin',
        userHome: join(sandbox, 'home'),
        aideHome: join(sandbox, 'home/.aide'),
        nodeBin: '/opt/homebrew/bin/node',
        basePath: '/usr/bin:/bin',
        envFile,
      })

      expect(macCfg.port).toBe(3876)
      expect(macCfg.unitPath).toBe(join(sandbox, 'home/Library/LaunchAgents', `${SERVICE_LABEL}.plist`))
      expect(macCfg.logPath).toBe(join(sandbox, 'home/.aide/logs/server.log'))
      expect(macCfg.rejectedKeys).toContain('OPENAI_API_KEY')

      const plist = renderLaunchdPlist(macCfg)
      expect(plist).toContain(`<string>${SERVICE_LABEL}</string>`)
      expect(plist).toContain('<string>/opt/homebrew/bin/node</string>')
      expect(plist).toContain('<string>localhost,127.0.0.1&amp;internal</string>')
      expect(plist).not.toContain('sk-secret-must-be-stripped')
      expect(plist).not.toContain('{{')

      const linuxCfg = resolveServiceConfig({
        platform: 'linux',
        userHome: join(sandbox, 'home'),
        aideHome: join(sandbox, 'home/.aide'),
        nodeBin: '/usr/local/bin/node',
        basePath: '/usr/bin:/bin',
        envFile,
      })
      const unit = renderSystemdUnit(linuxCfg)
      expect(unit).toContain('ExecStart="/usr/local/bin/node"')
      expect(unit).toContain(`Environment="PORT=3876"`)
      expect(unit).toContain(`EnvironmentFile=-${envFile}`)
      expect(unit).not.toContain('sk-secret-must-be-stripped')
      expect(unit).not.toContain('{{')
    } finally {
      rmSync(sandbox, { recursive: true, force: true })
    }
  })
})
