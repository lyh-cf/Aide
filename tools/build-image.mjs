import { execFileSync } from 'node:child_process'

if (process.platform === 'darwin') {
  execFileSync('/usr/bin/swiftc', ['apps/server/native/image-input.swift', '-o', 'apps/server/dist/image-input'], { stdio: 'inherit' })
}
