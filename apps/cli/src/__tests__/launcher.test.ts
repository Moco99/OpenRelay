import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

const LAUNCHER = join(import.meta.dir, '../../bin/openrelay.cjs')
const STUB = 'echo "postinstall was not run" >&2\nexit 1\n'

let root: string
let pathDir: string

// Each test gets a fake installed package whose PATH contains only node
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'openrelay-launcher-'))
  pathDir = join(root, 'path')
  for (const dir of ['bin', 'dist', 'path']) mkdirSync(join(root, dir))
  copyFileSync(LAUNCHER, join(root, 'bin/openrelay.cjs'))
  symlinkSync(Bun.which('node')!, join(pathDir, 'node'))
  writeFileSync(
    join(root, 'dist/openrelay'),
    'console.log(JSON.stringify(process.argv.slice(2))); process.exit(Number(process.argv[2] ?? 0))',
  )
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

function installFakeBun(installScript: string): string {
  const dir = join(root, 'node_modules/bun')
  const binary = join(dir, 'bin/bun.exe')
  mkdirSync(join(dir, 'bin'), { recursive: true })
  writeFileSync(join(dir, 'package.json'), '{"name":"bun","version":"0.0.0"}')
  writeFileSync(join(dir, 'install.js'), installScript)
  writeFileSync(binary, STUB)
  chmodSync(binary, 0o755)
  return binary
}

function launch(...args: string[]) {
  const result = Bun.spawnSync([join(pathDir, 'node'), join(root, 'bin/openrelay.cjs'), ...args], {
    env: { PATH: pathDir },
  })
  return { code: result.exitCode, out: result.stdout.toString(), err: result.stderr.toString() }
}

describe('npm launcher', () => {
  it('uses the bundled Bun, forwarding arguments and exit code', () => {
    const binary = installFakeBun('process.exit(1)')
    rmSync(binary)
    symlinkSync(process.execPath, binary)
    const result = launch('7', 'two words')
    expect(result.out.trim()).toBe('["7","two words"]')
    expect(result.code).toBe(7)
  })

  it('completes the Bun install when lifecycle scripts were skipped', () => {
    installFakeBun(`
      const fs = require('fs')
      fs.unlinkSync('bin/bun.exe')
      fs.symlinkSync(${JSON.stringify(process.execPath)}, 'bin/bun.exe')
    `)
    const result = launch('0')
    expect(result.out.trim()).toBe('["0"]')
    expect(result.code).toBe(0)
  })

  it('falls back to Bun from PATH when the bundled one is unusable', () => {
    installFakeBun('process.exit(1)')
    symlinkSync(process.execPath, join(pathDir, 'bun'))
    expect(launch('0').code).toBe(0)
  })

  it('explains how to recover when no Bun is available', () => {
    const result = launch()
    expect(result.code).toBe(1)
    expect(result.err).toContain('Bun runtime')
    expect(result.err).toContain('https://bun.sh')
  })
})
