import { resolve } from 'node:path'
import ts from 'typescript'
import { expect, test } from 'vitest'

test('实验工程在没有服务声明产物时也能从源码检查压缩基准', () => {
  const config = ts.getParsedCommandLineOfConfigFile(resolve('experiments/tsconfig.json'), { noEmit: true }, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw Error(String(diagnostic.messageText)) },
  })!
  const host = ts.createCompilerHost(config.options)
  const read = host.readFile
  host.readFile = path => /\/apps\/server\/dist\//u.test(path) ? undefined : read(path)
  const program = ts.createProgram({ rootNames: config.fileNames, options: config.options,
    projectReferences: config.projectReferences, host })
  const source = program.getSourceFile(resolve('experiments/compaction-cache/run.ts'))
  expect(source).toBeDefined()
  expect(program.getSemanticDiagnostics(source).map(d => d.code)).toEqual([])
  expect(program.getSourceFile(resolve('apps/server/src/database.ts'))).toBeDefined()
}, 20_000)
