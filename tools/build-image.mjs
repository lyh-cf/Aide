import { execFileSync } from 'node:child_process'

if (process.platform === 'darwin') {
  execFileSync('/usr/bin/swiftc', ['apps/server/native/image-input.swift', '-o', 'apps/server/dist/image-input'], { stdio: 'inherit' })
  execFileSync('/usr/bin/swiftc', ['apps/server/native/speech-input.swift', '-o', 'apps/server/dist/speech-input'], { stdio: 'inherit' })
  execFileSync('/usr/bin/swiftc', ['-O', 'apps/server/native/text-embed.swift', '-o', 'apps/server/dist/text-embed'], { stdio: 'inherit' })
}
