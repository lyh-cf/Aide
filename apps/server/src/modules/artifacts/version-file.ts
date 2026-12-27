import { lstatSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { sha256Buffer } from './format.js'
import type { ArtifactVersionRow } from './rows.js'

export function versionFileSize(path: string) {
  try {
    const info = lstatSync(path)
    return info.isFile() ? info.size : null
  } catch {
    return null
  }
}

export function readVersionBytes(root: string, version: ArtifactVersionRow) {
  const path = join(root, version.id)
  if (versionFileSize(path) !== version.size) return null
  try {
    const bytes = readFileSync(path)
    return sha256Buffer(bytes) === version.digest ? bytes : null
  } catch {
    return null
  }
}
