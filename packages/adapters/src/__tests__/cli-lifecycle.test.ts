import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { AgentConfig } from '@openrelay/core'
import { CliAdapter } from '../cli.js'
import type { AgentChunk, SendOptions } from '../types.js'

describe('CliAdapter process lifecycle', () => {
  let dir: string

  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'openrelay-cli-')) })
  afterEach(() => rmSync(dir, { recursive: true, force: true }))

  async function collect(script: string, options: SendOptions = {}): Promise<AgentChunk[]> {
    const cli = join(dir, 'fake-agent')
    writeFileSync(cli, `#!/bin/sh\n${script}\n`)
    chmodSync(cli, 0o755)
    const config: AgentConfig = {
      id: 'x', role: 'coder', mode: 'cli', cli, model: 'm',
      tokenBudget: 1000, checkpoints: [], workingDir: dir, env: {}, systemPromptExtra: '',
    }
    const chunks: AgentChunk[] = []
    for await (const chunk of new CliAdapter(config).send('hi', [], options)) chunks.push(chunk)
    return chunks
  }

  it('reports a timeout as an error, never as done', async () => {
    const chunks = await collect('echo partial\nexec sleep 8', { timeout: 300 })
    expect(chunks.at(-1)?.type).toBe('error')
    expect(chunks.at(-1)?.content).toContain('timed out')
    expect(chunks.some(c => c.type === 'done')).toBe(false)
  })

  // Some CLIs relaunch themselves, so a grandchild can keep stdout open
  it('does not wait for a grandchild that outlives the timeout', async () => {
    const startedAt = Date.now()
    const chunks = await collect('echo partial\nsleep 8\necho late', { timeout: 300 })
    expect(chunks.at(-1)?.type).toBe('error')
    expect(Date.now() - startedAt).toBeLessThan(4000)
  })

  it('leaves no descendant running after a timeout', async () => {
    await collect('sh -c "trap \'\' TERM; while :; do echo x >> alive; sleep 0.1; done" &\necho partial\nwait', { timeout: 300 })
    const size = () => statSync(join(dir, 'alive')).size
    const before = size()
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(size()).toBe(before)
  })

  // A daemonized process leaves the tree, so it can hold stdout past the kill
  it('ends even when a detached process keeps stdout open', async () => {
    const chunks = await collect('(sleep 9 &)\necho partial\nexec sleep 9', { timeout: 300 })
    expect(chunks.at(-1)?.content).toContain('timed out')
  }, 7000)

  it('reports a process killed by a signal as an error', async () => {
    const chunks = await collect('echo partial\nkill -KILL $$')
    expect(chunks.at(-1)?.type).toBe('error')
    expect(chunks.some(c => c.type === 'done')).toBe(false)
  })

  it('reports a missing CLI as an error', async () => {
    const chunks = await collect('exec /nonexistent/agent')
    expect(chunks.at(-1)?.type).toBe('error')
  })

  it('still reports success as done', async () => {
    const chunks = await collect('echo hello')
    expect(chunks.map(c => c.type)).toEqual(['text', 'done'])
  })
})
