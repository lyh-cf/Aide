import { expect, test } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, dirname, join } from 'node:path'

test('工程检查能逐条定位绕过模块入口、循环、路由直连库和泄漏的 SDK 类型', () => {
  const root = mkdtempSync(join(tmpdir(),'aide-imports-'))
  try {
    const files = {
      'apps/server/src/modules/chat/index.ts': "import '../materials/private.js'",
      'apps/server/src/modules/materials/private.ts': "import '../chat/index.js'",
      'apps/server/src/routes/materials.ts': "import { DatabaseSync } from 'node:sqlite'; new DatabaseSync('a.db').exec('DELETE FROM materials')",
      'packages/contracts/src/index.ts': "export type { Agent } from '@earendil-works/pi-agent-core'"
    }
    for (const [path, source] of Object.entries(files)) {
      mkdirSync(dirname(join(root,path)), {recursive:true})
      writeFileSync(join(root,path),source)
    }
    const result = spawnSync(resolve('node_modules/.bin/depcruise'),
      ['--config',resolve('.dependency-cruiser.cjs'),'apps','packages'],{cwd:root,encoding:'utf8'})
    const output = result.stdout + result.stderr
    for(const rule of ['module-entry','cycle','route-db','pi-isolation']) expect(output).toContain(rule)
    expect(result.status).toBeGreaterThan(0)
  } finally { rmSync(root,{recursive:true,force:true}) }
})
