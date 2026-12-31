#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const productionRoots = ['apps/server/src/', 'apps/web/src/', 'packages/contracts/src/']
const isProductionSource = (file) => productionRoots.some((prefix) => file.startsWith(prefix))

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
  'apps/server/src/modules/chat/tool-guardrails.ts',
  'apps/server/src/modules/chat/forget-guardrails.ts',
  'apps/server/src/modules/chat/owner-directive.ts',
  'apps/server/src/modules/chat/delegation-intent.ts',
  'apps/server/src/modules/chat/delegation-urls.ts',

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

function explicitAnyLine(file, content) {
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest)
  function visit(node) {
    if (node.kind === ts.SyntaxKind.AnyKeyword)
      return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1
    return ts.forEachChild(node, visit)
  }
  return visit(source)
}

function literalText(node) {
  while (
    ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node) ||
    ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node)
  ) node = node.expression
  return ts.isStringLiteralLike(node) ? node.text : undefined
}

// A raw tool array bypasses fencing, spillover checks and URL provenance together.
function bypassesToolGuard(file, content) {
  if (!file.startsWith('apps/server/src/modules/chat/') || !content.includes('converse')) return false
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest)
  const modelCalls = new Set()
  const namespaces = new Set()
  const methods = new Set(['converse', 'converseResult'])
  const guards = new Set()
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement)) continue
    const bindings = statement.importClause?.namedBindings
    if (!bindings) continue
    const path = statement.moduleSpecifier.text
    const pi = path.includes('/adapters/pi/')
    if (ts.isNamespaceImport(bindings)) {
      if (pi) namespaces.add(bindings.name.text)
      continue
    }
    for (const { propertyName, name } of bindings.elements) {
      const imported = (propertyName ?? name).text
      if (pi && methods.has(imported)) modelCalls.add(name.text)
      if (path === './tool-loop-guard.js' && imported === 'guardTools') guards.add(name.text)
    }
  }
  function modelCall(expression) {
    if (ts.isIdentifier(expression)) return modelCalls.has(expression.text)
    if (!ts.isPropertyAccessExpression(expression) && !ts.isElementAccessExpression(expression)) return false
    if (!ts.isIdentifier(expression.expression) || !namespaces.has(expression.expression.text)) return false
    return methods.has((expression.name ?? expression.argumentExpression).text)
  }
  function visit(node) {
    if (ts.isCallExpression(node) && modelCall(node.expression)) {
      const input = node.arguments[0]
      if (!input || !ts.isObjectLiteralExpression(input)) return true
      let tools
      for (const property of input.properties) {
        if (ts.isSpreadAssignment(property)) {
          tools = undefined
          continue
        }
        const { name } = property
        const key = ts.isComputedPropertyName(name) ? literalText(name.expression) : name.text
        if (key === undefined) return true
        if (key === 'tools') tools = property
      }
      if (!tools || !ts.isPropertyAssignment(tools)) return true
      const value = tools.initializer
      if (ts.isArrayLiteralExpression(value) && !value.elements.length) return ts.forEachChild(node, visit)
      if (!ts.isCallExpression(value) || !ts.isIdentifier(value.expression) || !guards.has(value.expression.text) ||
          value.arguments.length < 3 || ['null', 'undefined'].includes(value.arguments[2].getText(source))) return true
    }
    return ts.forEachChild(node, visit)
  }
  return ts.forEachChild(source, visit) === true
}

function assignsOwnerOrigin(file, content) {
  if (!/\.tsx?$/u.test(file)) return false
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest)
  function visit(node) {
    if (ts.isTypeNode(node)) return
    if (ts.isPropertyAssignment(node) && literalText(node.initializer) === 'owner') {
      const { name } = node
      if (ts.isIdentifier(name) && name.text === 'origin') return true
      if (literalText(ts.isComputedPropertyName(name) ? name.expression : name) === 'origin') return true
    }
    return ts.forEachChild(node, visit)
  }
  return visit(source) === true
}

// Route commands must propagate decoding errors. Hono's response c.json(value) takes an argument.
function bypassesJsonBoundary(file, content) {
  if (!file.startsWith('apps/server/src/routes/')) return false
  // Bind just this route. Names like "pending" are often reused by unrelated handlers.
  const source = ts.createSourceFile(file, content, ts.ScriptTarget.Latest, true)
  const options = { noResolve: true, noLib: true, types: [] }
  const host = ts.createCompilerHost(options)
  host.getSourceFile = name => name === file ? source : undefined
  const checker = ts.createProgram([file], options, host).getTypeChecker()
  const symbol = node => checker.getSymbolAtLocation(node)
  const readers = new Set()
  const promises = new Set()
  const assignments = []
  function collect(node) {
    if (ts.isImportSpecifier(node) && (node.propertyName ?? node.name).text === 'readJsonBody')
      readers.add(symbol(node.name))
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer)
      assignments.push([symbol(node.name), ts.skipOuterExpressions(node.initializer)])
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left))
      assignments.push([symbol(node.left), ts.skipOuterExpressions(node.right)])
    ts.forEachChild(node, collect)
  }
  collect(source)
  function nameOf(callee) {
    callee = ts.skipOuterExpressions(callee)
    if (ts.isIdentifier(callee)) return callee.text
    if (ts.isPropertyAccessExpression(callee)) return callee.name.text
    if (ts.isElementAccessExpression(callee)) return literalText(callee.argumentExpression)
  }
  function isReader(node) {
    node = ts.skipOuterExpressions(node)
    return nameOf(node) === 'readJsonBody' || (ts.isIdentifier(node) && readers.has(symbol(node)))
  }
  function readsBody(node, pendingOnly = false) {
    if (pendingOnly && (ts.isAwaitExpression(node) || ts.isFunctionLike(node))) return false
    if (ts.isCallExpression(node) && isReader(node.expression)) return true
    if (ts.isIdentifier(node) && promises.has(symbol(node))) return true
    return ts.forEachChild(node, child => readsBody(child, pendingOnly))
  }
  // Follow local aliases to a fixed point, stopping at an awaited, decoded value.
  let before
  do {
    before = readers.size + promises.size
    for (const [target, value] of assignments) {
      if (!target) continue
      if (isReader(value)) readers.add(target)
      if (readsBody(value, true)) promises.add(target)
    }
  } while (readers.size + promises.size !== before)
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const name = nameOf(node.expression)
      if (name === 'json' && node.arguments.length === 0) return true
      if ((name === 'catch' || (name === 'then' && node.arguments.length > 1)) && readsBody(node.expression)) return true
    }
    if (ts.isTryStatement(node) && node.catchClause && readsBody(node.tryBlock)) return true
    if (ts.isBinaryExpression(node) &&
        [ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken].includes(node.operatorToken.kind) &&
        readsBody(node.left)) return true
    return ts.forEachChild(node, visit)
  }
  return visit(source) === true
}

const BANNED_SERVER_PATTERNS = [
  {
    id: 'legacy-outbox',
    regex: /CREATE\s+(?:TEMP(?:ORARY)?\s+)?TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?[\x60"'\[]?(?:notification_queue|channel_outbox)\b/i,
    message: 'Use the canonical outbox schema',
  },
  {
    id: 'dual-im-reply-column',
    regex: /\breply_json\b/u,
    message: 'Foreground IM replies must route through outbox rather than event_inbox.reply_json',
  },
  {
    id: 'dual-im-sender',
    regex: /\bdeliverInboxReply\b/u,
    message: 'openImDispatcher in modules/outbox is the sole IM outbound sender',
  },
  {
    id: 'fail-open-json-body',
    matches: bypassesJsonBoundary,
    message: 'Use readJsonBody for route JSON input and propagate parsing failures without a fallback',
  },
  {
    id: 'unguarded-model-tools',
    matches: bypassesToolGuard,
    message: 'Pass chat tools through guardTools with the raw-result check before calling the model adapter',
  },
  {
    id: 'unapproved-owner-memory-origin',
    matches: assignsOwnerOrigin,
    excludeFiles: [
      'apps/server/src/routes/memory.ts',
      'apps/server/src/modules/chat/memory-flush.ts',
      'apps/server/src/modules/memory/',
    ],
    message: 'Only trusted memory entry points may assign owner origin',
  },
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
  {
    id: 'browser-write-regex-guardrail',
    regex: /\b(?:IRREVERSIBLE_PAYMENT_PATTERN|IRREVERSIBLE_EXACT_PAYMENT|IRREVERSIBLE_PUBLISH_PATTERN|detectIrreversibleAction)\b/u,
    message: 'Browser write gating must route through unified PreToolUse permissions rather than fragile label regexes',
  },
  {
    id: 'extra-tools-defer-throw',
    regex: /外部工具不能请求执行内部命令/u,
    message: 'Extra/MCP tools must run through unified PreToolUse and support deferred_calls',
  },
]

function walkFiles(root, path, out = []) {
  const dir = join(root, path)
  if (!existsSync(dir)) return out
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const file = `${path}/${entry.name}`
    if (!isProductionSource(file) && (entry.name === 'dist' || entry.name === 'node_modules' || entry.name.startsWith('.'))) {
      continue
    }
    if (entry.isDirectory()) walkFiles(root, file, out)
    else if (entry.isFile()) out.push(file)
  }
  return out
}

function checkFormalManifest(root, violations) {
  const manifest = 'formal/manifest.json'
  if (root !== defaultRoot && !existsSync(join(root, manifest))) return
  const realRoot = realpathSync(root) + sep
  const unsynced = (file, detail) => violations.push({ rule: 'formal-model-unsynced', file, detail })
  function readTracked(file) {
    const path = resolve(root, file)
    if (!path.startsWith(root + sep) || !existsSync(path)) {
      unsynced(file, 'Missing file or path outside the repository')
      return
    }
    const target = realpathSync(path)
    if (!target.startsWith(realRoot) || !statSync(target).isFile()) {
      unsynced(file, 'Expected a regular file inside the repository')
      return
    }
    return readFileSync(target)
  }
  const contents = readTracked(manifest)
  if (!contents) return
  const hashes = JSON.parse(contents.toString('utf8'))
  for (const [file, expected] of Object.entries(hashes)) {
    const bytes = readTracked(file)
    if (!bytes) continue
    const actual = createHash('sha256').update(bytes).digest('hex')
    if (actual !== expected) unsynced(file, `SHA-256 differs from ${manifest} (expected ${expected}, got ${actual})`)
  }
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
    ...walkFiles(root, 'apps'),
    ...walkFiles(root, 'packages'),
  ]

  for (const rel of scannedFiles) {
    const abs = join(root, rel)
    const ext = extname(rel)
    if (!['.ts', '.tsx', '.mts', '.cts', '.css'].includes(ext)) continue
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

    if (!isCss && isProductionSource(rel)) {
      const line = explicitAnyLine(rel, content)
      if (line) violations.push({
        rule: 'no-explicit-any',
        file: rel,
        detail: `Line ${line} uses explicit any. Use a contract or validate unknown input.`,
      })
    }
    if (rel.startsWith('apps/server/src/')) {
      for (const pat of BANNED_SERVER_PATTERNS) {
        if (pat.files && !pat.files.includes(rel)) continue
        if (pat.excludeFiles?.some((path) => path.endsWith('/') ? rel.startsWith(path) : rel === path)) continue
        if (pat.matches ? pat.matches(rel, content) : pat.regex.test(content)) {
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

  checkFormalManifest(root, violations)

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
