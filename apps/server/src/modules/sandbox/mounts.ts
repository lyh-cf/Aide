import { lstatSync, realpathSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'

export type SandboxMountSpec = {
  source: string
  target: string
  readOnly: boolean
}

function isInsideOrEqual(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
}

function isStrictlyInside(parent: string, child: string): boolean {
  const rel = relative(parent, child)
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel)
}

function assertNoNestedSymlink(baseRoot: string, targetPath: string) {
  if (lstatSync(baseRoot).isSymbolicLink()) {
    throw Error(`沙盒暂存根目录不得为符号链接：${baseRoot}`)
  }
  if (lstatSync(targetPath).isSymbolicLink()) {
    throw Error(`沙盒挂载路径包含符号链接：${targetPath}`)
  }
  const resolvedBase = resolve(baseRoot)
  const resolvedTarget = resolve(targetPath)
  const rel = relative(resolvedBase, resolvedTarget)
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return
  let current: string = resolvedBase
  for (const part of rel.split(sep).filter(Boolean)) {
    current = join(current, part)
    if (lstatSync(current).isSymbolicLink()) {
      throw Error(`沙盒挂载路径包含符号链接：${current}`)
    }
  }
}

function hasForbiddenSecretSegment(targetPath: string): boolean {
  const segments = resolve(targetPath).split(sep).filter(Boolean)
  return segments.some((seg) => {
    const lower = seg.toLowerCase()
    return (
      lower.endsWith('.secret') ||
      lower.includes('.secret.') ||
      lower === 'aide.sqlite' ||
      lower.startsWith('aide.sqlite-')
    )
  })
}

export function assertSafeSandboxMounts(
  mounts: readonly SandboxMountSpec[],
  context: {
    stagingRoot: string
    aideHome: string
    userHome?: string
  },
): void {
  assertSafeStagingRoot(context.stagingRoot, context.aideHome, context.userHome)
  if (mounts.length !== 2) {
    throw Error('沙盒仅允许挂载 /inputs 与 /outputs 两个受控目录')
  }
  const seenTargets = new Set<string>()
  for (const m of mounts) {
    if (seenTargets.has(m.target)) {
      throw Error(`沙盒挂载目标重复：${m.target}`)
    }
    seenTargets.add(m.target)
    if (m.target !== '/inputs' && m.target !== '/outputs') {
      throw Error(`沙盒不允许挂载目标：${m.target}`)
    }
  }
  const inputs = mounts.find((m) => m.target === '/inputs')
  const outputs = mounts.find((m) => m.target === '/outputs')
  if (!inputs || !outputs) {
    throw Error('沙盒挂载目标必须包含 /inputs 与 /outputs')
  }
  if (!inputs.readOnly) {
    throw Error('沙盒 /inputs 挂载必须为只读（readonly）')
  }
  if (outputs.readOnly) {
    throw Error('沙盒 /outputs 挂载必须可写')
  }

  if (lstatSync(context.stagingRoot).isSymbolicLink()) {
    throw Error(`沙盒暂存根目录不得为符号链接：${context.stagingRoot}`)
  }
  const realStagingRoot = realpathSync(context.stagingRoot)
  const resolvedAideHome = resolve(context.aideHome)
  let realAideHome = resolvedAideHome
  try {
    realAideHome = realpathSync(resolvedAideHome)
  } catch {}

  const rawUserHome = context.userHome ?? homedir()
  const resolvedUserHome = resolve(rawUserHome)
  let realUserHome = resolvedUserHome
  try {
    realUserHome = realpathSync(resolvedUserHome)
  } catch {}

  if (isInsideOrEqual(realAideHome, realStagingRoot) || isInsideOrEqual(resolvedAideHome, realStagingRoot)) {
    throw Error('沙盒暂存根目录不得位于 Aide 数据目录内')
  }

  for (const mount of mounts) {
    if (!mount.source || !isAbsolute(mount.source)) {
      throw Error('沙盒挂载来源必须是绝对路径')
    }
    if (hasForbiddenSecretSegment(mount.source)) {
      throw Error(`拒绝挂载敏感密钥或数据库路径：${basename(mount.source)}`)
    }
    assertNoNestedSymlink(context.stagingRoot, mount.source)
    const info = lstatSync(mount.source)
    if (!info.isDirectory()) {
      throw Error('沙盒挂载来源必须是目录')
    }
    const realSource = realpathSync(mount.source)
    if (hasForbiddenSecretSegment(realSource)) {
      throw Error('拒绝挂载包含敏感文件名的真实路径')
    }
    if (
      isInsideOrEqual(realAideHome, realSource) ||
      isInsideOrEqual(resolvedAideHome, realSource) ||
      isInsideOrEqual(realSource, realAideHome)
    ) {
      throw Error('严禁将 Aide 数据目录挂载进容器沙盒')
    }
    if (!isStrictlyInside(realStagingRoot, realSource)) {
      if (isInsideOrEqual(realUserHome, realSource) || isInsideOrEqual(resolvedUserHome, realSource)) {
        throw Error('严禁将宿主机 $HOME 目录挂载进容器沙盒')
      }
      throw Error('沙盒挂载目录必须位于受控隔离暂存区内')
    }
  }
}

export function assertSafeStagingRoot(root: string, aideHome: string, userHome = homedir()) {
  const temp = tmpdir()
  const raw = resolve(root)
  const target = isStrictlyInside(temp, raw) ? join(realpathSync(temp), relative(temp, raw)) : raw
  const system = isStrictlyInside(realpathSync(temp), target) ? [] : ['/var', '/private/var']
  const forbidden = [resolve(userHome), resolve(homedir()), resolve(aideHome), '/etc', '/private/etc', ...system]
  if (
    hasForbiddenSecretSegment(target) ||
    target.includes(',') ||
    forbidden.some((path) => isInsideOrEqual(target, path) || isInsideOrEqual(path, target))
  ) {
    throw Error('拒绝挂载 $HOME、Aide 数据或系统目录')
  }
  let current = target
  for (;;) {
    const entry = lstatSync(current, { throwIfNoEntry: false })
    if (entry) {
      if (entry.isSymbolicLink() || realpathSync(current) !== current) throw Error('拒绝通过符号链接设置暂存目录')
      return
    }
    current = resolve(current, '..')
  }
}

export function assertSafeExtraReadPaths(paths: readonly string[], authorized: ReadonlySet<string> = new Set()) {
  for (const path of paths) {
    if (!isAbsolute(path) || !authorized.has(path) || hasForbiddenSecretSegment(path))
      throw Error('拒绝额外挂载 $HOME、系统路径、密钥或未经授权的文件')
  }
}

export function checkedMediaSource(home: string, source: string) {
  const root = join(home, 'attachments')
  if (hasForbiddenSecretSegment(source) || !isStrictlyInside(root, source) || lstatSync(root).isSymbolicLink()) {
    throw Error('拒绝挂载媒体目录外的文件或符号链接')
  }
  const stat = lstatSync(source, { throwIfNoEntry: false })
  if (!stat) return null
  const expected = join(realpathSync.native(home), 'attachments', basename(source))
  if (stat.isSymbolicLink() || realpathSync.native(source) !== expected) {
    throw Error('拒绝挂载媒体目录外的文件或符号链接')
  }
  return stat.isFile() ? stat : null
}
