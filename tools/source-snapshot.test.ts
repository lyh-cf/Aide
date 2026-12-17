import { test, expect, vi } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { snapshot } from '../apps/server/src/modules/resources/directory.js'

function tree(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'aide-snapshot-root-'))
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(join(root, name, '..'), { recursive: true })
    writeFileSync(join(root, name), text)
  }
  return root
}

test('已发布的包只有 dist 里有代码：没有同级 src 时 dist 计入快照；有 src 时 dist 视为构建产物跳过；依赖目录始终跳过', async () => {
  const root = tree({
    'pkg/package.json': '{"name":"sdk","version":"1.0.0"}',
    'pkg/dist/agent-loop.js': 'export function runAgentLoop() {}',
    'pkg/dist/types.d.ts': 'export interface AgentTool {}',
    'pkg/node_modules/dep/index.js': 'module.exports = 1',
    'app/package.json': '{"name":"app"}',
    'app/src/main.ts': 'runAgentLoop()',
    'app/dist/main.js': 'runAgentLoop()',
    'app/build/out.js': 'x',
    'app/lib/dist/helper.js': 'export const helper = 1',
  })
  const home = mkdtempSync(join(tmpdir(), 'aide-snapshot-home-'))
  vi.stubEnv('AIDE_SOURCE_ROOT', root)
  try {
    const pkg = (await snapshot('pkg', home)).map((f) => f.name).sort()
    expect(pkg).toEqual(['dist/agent-loop.js', 'dist/types.d.ts', 'package.json'])
    const app = (await snapshot('app', home)).map((f) => f.name).sort()
    expect(app).toEqual(['build/out.js', 'lib/dist/helper.js', 'package.json', 'src/main.ts'])
  } finally {
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
    rmSync(home, { recursive: true, force: true })
  }
})
