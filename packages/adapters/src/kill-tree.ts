import { execa } from 'execa'

const GRACE_MS = 3000

/**
 * Stops a process and everything it started.
 * Agent CLIs relaunch themselves and spawn tools, so killing only the parent
 * would leave a child editing files after the task was reported as failed.
 */
export async function killTree(rootPid: number): Promise<void> {
  if (process.platform === 'win32') {
    await execa('taskkill', ['/pid', String(rootPid), '/T', '/F'], { reject: false })
    return
  }

  // The tree must be read before killing: orphans lose their parent pid
  const pids = [rootPid, ...await listDescendants(rootPid)]
  signalAll(pids, 'SIGTERM')
  await new Promise(resolve => setTimeout(resolve, GRACE_MS))
  signalAll(pids, 'SIGKILL')
}

async function listDescendants(rootPid: number): Promise<number[]> {
  const { stdout } = await execa('ps', ['-A', '-o', 'pid=,ppid='], { reject: false })
  const childrenOf = new Map<number, number[]>()
  for (const line of String(stdout ?? '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number)
    if (!pid || !ppid) continue
    childrenOf.set(ppid, [...(childrenOf.get(ppid) ?? []), pid])
  }

  const found: number[] = []
  const queue = [rootPid]
  while (queue.length > 0) {
    const children = childrenOf.get(queue.shift()!) ?? []
    found.push(...children)
    queue.push(...children)
  }
  return found
}

function signalAll(pids: number[], signal: NodeJS.Signals): void {
  for (const pid of pids) {
    // Throws when the process already exited, which is the goal
    try { process.kill(pid, signal) } catch { /* already gone */ }
  }
}
