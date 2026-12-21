#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, extname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')

const webLineLimits = new Map(Object.entries({
  'Account.tsx': 650,
  'AuthScreen.tsx': 220,
  'SettingsView.tsx': 650,
  'ModelSettingsCard.tsx': 450,
  'Chat.tsx': 700,
  'ChatTurnView.tsx': 680,
  'ChatComposer.tsx': 450,
  'LibraryView.tsx': 550,
  'Agreement.tsx': 750,
  'ArtifactDrawer.tsx': 750,
  'theme-tokens.css': 1000,
  'workspace-shell.css': 1000,
  'chat-view.css': 1000,
  'cards-forms.css': 1000,
}).map(([file, limit]) => [`apps/web/src/${file}`, limit]))

const BANNED_LEGACY_PATHS = [
  'apps/server/src/modules/research',
  'apps/server/src/modules/resources',
  'apps/server/src/modules/materials',
  'apps/server/src/modules/observations',
  'apps/server/src/routes/resources.ts',
  'apps/server/src/routes/materials.ts',
  'apps/server/src/routes/observations.ts',
  'apps/web/src/Materials.tsx',
  'apps/web/src/materialText.ts',
]

const BANNED_SERVER_PATTERNS = [
  {
    id: 'legacy-system-prompt-channel-denial',
    regex: /不能发邮件、微信、飞书|结果只能投递到\s*Aide\s*站内/u,
    message: 'Hardcoded v1 systemPrompt channel denial contradicts paired Feishu/Telegram runtime capability',
  },
  {
    id: 'legacy-sqlite-migration-ladder',
    regex: /user_version\s*<\s*\d+|pragma\(\s*['"`]user_version\s*=/u,
    files: ['apps/server/src/database.ts'],
    message: 'Legacy incremental PRAGMA user_version migration ladder must be purged in clean v2 schema',
  },
  {
    id: 'legacy-v1-tables',
    regex: /\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(sources|grants|run_events|decisions|history_decisions|rework_requests|report_followups|material_versions|material_references|material_run_snapshots|observation_sources|observation_snapshots|observation_changes|job_profiles|job_matches|job_feedback|report_tracks|tracking_continues)\b/iu,
    message: 'Legacy v1 SQLite table definition still present',
  },
  {
    id: 'browser-mock-handoff-smuggling',
    regex: /AIDE_BROWSER_HANDOFF_MODE|handoffMode\s*===\s*['"]mock['"]/u,
    message: 'Mock browser handoff mode is forbidden in production server code',
  },
  {
    id: 'browser-cookie-length-false-login',
    regex: /if\s*\(\s*cookies\.length\s*>\s*0\s*\)[\s\S]{0,200}logged_in|cookies\.length\s*>\s*0\s*\?\s*['"]logged_in['"]/u,
    message: 'Anonymous cookie count > 0 must never mark a managed browser site as logged_in',
  },
  {
    id: 'raw-chat-completions-bypass-pi',
    regex: /\/chat\/completions[`'"]/u,
    excludeFiles: ['apps/server/src/modules/account/', 'apps/server/src/adapters/pi/'],
    message: 'Model completions must route through adapters/pi rather than raw /chat/completions fetch',
  },
  {
    id: 'dynamic-96k-mid-string-truncation',
    regex: /回答中段已省略/u,
    message: 'Dynamic mid-string history slicing busts Prompt Cache prefix stability; use append-only prefix + compaction',
  },
  {
    id: 'task-turn-polluting-thread-topics',
    regex: /INSERT\s+INTO\s+chat_topics[\s\S]{0,200}SELECT\s+DISTINCT\s+topic\s+FROM\s+turns/iu,
    message: 'Background task turns must never create or migrate into user Side Thread topics',
  },
]

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'dist' || entry.name === 'node_modules' || entry.name.startsWith('.')) {
      continue
    }
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, out)
    else if (entry.isFile()) out.push(full)
  }
  return out
}

export function runArchitectureCheck(options = {}) {
  const root = resolve(options.root ?? defaultRoot)
  const maxCodeLines = options.maxCodeLines ?? 780
  const maxCssLines = options.maxCssLines ?? 1150
  const skipDepcruise = options.skipDepcruise === true
  const violations = []

  // 1. Cross-module dependency-cruiser rules
  if (!skipDepcruise) {
    const depcruiseBin = resolve(defaultRoot, 'node_modules/.bin/depcruise')
    const depcruiseCfg = resolve(root, '.dependency-cruiser.cjs')
    if (existsSync(depcruiseBin) && existsSync(depcruiseCfg)) {
      const res = spawnSync(depcruiseBin, ['--config', depcruiseCfg, 'apps', 'packages'], {
        cwd: root,
        encoding: 'utf8',
      })
      if ((res.status ?? 1) !== 0) {
        violations.push({
          rule: 'depcruise-boundary',
          file: '.dependency-cruiser.cjs',
          detail: (res.stdout + '\n' + res.stderr).trim().slice(0, 1200),
        })
      }
    }
  }

  // 2. Banned legacy v1 directories & files
  for (const rel of BANNED_LEGACY_PATHS) {
    if (existsSync(join(root, rel))) {
      violations.push({
        rule: 'legacy-v1-module-retained',
        file: rel,
        detail: `Legacy v1 path "${rel}" must be physically deleted`,
      })
    }
  }

  // 3. Single-file line limits & banned anti-patterns
  const scannedFiles = [
    ...walkFiles(join(root, 'apps')),
    ...walkFiles(join(root, 'packages')),
  ]

  for (const abs of scannedFiles) {
    const rel = relative(root, abs).replaceAll('\\', '/')
    const ext = extname(rel)
    if (!['.ts', '.tsx', '.css'].includes(ext)) continue
    if (statSync(abs).size === 0) continue

    const content = readFileSync(abs, 'utf8')
    const lines = content.split(/\r?\n/).length - Number(content.endsWith('\n'))
    const isCss = ext === '.css'
    const limit = Math.min(isCss ? maxCssLines : maxCodeLines, webLineLimits.get(rel) ?? Infinity)
    if (lines > limit) {
      violations.push({
        rule: isCss ? 'max-css-file-lines' : 'max-code-file-lines',
        file: rel,
        detail: `${lines} lines exceeds hard ceiling of ${limit} lines`,
      })
    }

    if (rel.startsWith('apps/server/src/')) {
      for (const pat of BANNED_SERVER_PATTERNS) {
        if (pat.files && !pat.files.includes(rel)) continue
        if (pat.excludeFiles?.some((prefix) => rel.startsWith(prefix))) continue
        if (pat.regex.test(content)) {
          violations.push({
            rule: pat.id,
            file: rel,
            detail: pat.message,
          })
        }
      }
    }
  }

  // 4. Require dedicated RuntimeCapabilityRegistry module for systemPrompt synchronization
  const capRegistryPath = join(
    root,
    'apps/server/src/modules/chat/capability-registry.ts',
  )
  if (existsSync(join(root, 'apps/server/src/modules/chat')) && !existsSync(capRegistryPath)) {
    violations.push({
      rule: 'missing-runtime-capability-registry',
      file: 'apps/server/src/modules/chat/capability-registry.ts',
      detail:
        'Chat module must derive systemPrompt and tool schemas from a single RuntimeCapabilityRegistry',
    })
  }

  return {
    ok: violations.length === 0,
    violationCount: violations.length,
    violations,
  }
}

const isMain =
  process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))

if (isMain) {
  const reportOnly = process.argv.includes('--report-only')
  const result = runArchitectureCheck()
  if (!result.ok) {
    console.error(
      `[check-architecture] ${result.violationCount} structural violation(s) detected:`,
    )
    for (const v of result.violations) {
      console.error(`  - [${v.rule}] ${v.file}: ${v.detail}`)
    }
    if (!reportOnly) process.exit(1)
  } else {
    console.log('[check-architecture] 0 structural violations. All boundaries and caps clean.')
  }
}
