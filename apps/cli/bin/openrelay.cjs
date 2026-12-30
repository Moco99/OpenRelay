#!/usr/bin/env node
'use strict'

// npm guarantees Node but not Bun, and the CLI needs Bun APIs (bun:sqlite),
// so this Node entry point runs the bundle with the Bun installed as a dependency.

const { spawn, spawnSync } = require('node:child_process')
const { statSync } = require('node:fs')
const { constants } = require('node:os')
const { dirname, join } = require('node:path')

const ENTRY = join(__dirname, '..', 'dist', 'openrelay')

// Until its postinstall runs, the bun package ships a tiny text stub as its binary
const MIN_BINARY_BYTES = 1024 * 1024

// ─────────────────────────────────────────
// Section: Bun resolution
// ─────────────────────────────────────────

function isRealBinary(path) {
  try {
    return statSync(path).size > MIN_BINARY_BYTES
  } catch {
    return false
  }
}

function findBundledBun() {
  let packageDir
  try {
    packageDir = dirname(require.resolve('bun/package.json'))
  } catch {
    return null
  }

  // The bun package uses the .exe name on every platform
  const binary = join(packageDir, 'bin', 'bun.exe')
  if (isRealBinary(binary)) return binary

  // --ignore-scripts and pnpm skip the postinstall, so finish it on first run
  spawnSync(process.execPath, ['install.js'], { cwd: packageDir, stdio: 'ignore' })
  return isRealBinary(binary) ? binary : null
}

function findBun() {
  const bundled = findBundledBun()
  if (bundled) return bundled
  const probe = spawnSync('bun', ['--version'], { stdio: 'ignore' })
  return probe.status === 0 ? 'bun' : null
}

// ─────────────────────────────────────────
// Section: Launch
// ─────────────────────────────────────────

function fail(reason) {
  console.error(
    `[openrelay] ${reason}\n` +
      'Reinstall with: npm install -g @velantex/openrelay\n' +
      'or install Bun manually: https://bun.sh',
  )
  process.exit(1)
}

const bun = findBun()
if (!bun) fail('Could not find the Bun runtime.')

const child = spawn(bun, [ENTRY, ...process.argv.slice(2)], { stdio: 'inherit' })

// The terminal already delivers Ctrl+C to the child; stay alive until it cleans up
process.on('SIGINT', () => {})
for (const signal of ['SIGTERM', 'SIGHUP']) {
  process.on(signal, () => child.kill(signal))
}

child.on('error', (error) => fail(`Could not start the Bun runtime: ${error.message}`))
child.on('exit', (code, signal) => {
  process.exit(code ?? 128 + (constants.signals[signal] ?? 0))
})
