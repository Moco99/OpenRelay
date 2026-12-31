import { randomUUID } from 'crypto'
import { createAdapter } from '@openrelay/adapters'
import type { MessageBus, ProjectConfig } from '@openrelay/core'
import type { IAgentAdapter } from '@openrelay/adapters'
import { PlanGenerator } from './plan-generator.js'
import type { DeviationReport, Plan } from './types.js'
import { DeviationDetector } from './deviation-detector.js'
import { BudgetTracker } from './budget-tracker.js'
import { TaskExecutor } from './task-executor.js'
import { CheckpointGate } from './checkpoint-gate.js'
import { SummaryGenerator } from './summary-generator.js'
import type { PlanTask } from './types.js'

interface SessionManagerOptions {
  checkpointPollMs?: number
  executorAdapterFactory?: () => IAgentAdapter
}

export class SessionManager {
  private sessionId: string

  constructor(
    private bus: MessageBus,
    private config: ProjectConfig,
    private plannerAdapter: IAgentAdapter,
    private options: SessionManagerOptions = {},
  ) {
    this.sessionId = randomUUID()
  }

  getSessionId(): string {
    return this.sessionId
  }

  async run(task: string): Promise<void> {
    const plannerConfig = this.config.agents.find(a => a.role === 'planner')
    const executorConfig = this.config.agents.find(a => a.role === 'coder')

    if (!plannerConfig) throw new Error('No agent with role "planner" found in config')
    if (!executorConfig) throw new Error('No agent with role "coder" found in config')

    this.bus.createSession(this.sessionId, this.config.session.workingDir, task)

    const pollMs = this.options.checkpointPollMs ?? 200
    const checkpointGate = new CheckpointGate(
      this.bus, this.sessionId, pollMs, this.config.session.checkpointTimeout * 1000,
    )
    const budgetTracker = new BudgetTracker(this.bus, this.sessionId, this.config.agents)
    const planGenerator = new PlanGenerator(
      this.plannerAdapter, this.bus, plannerConfig, this.sessionId,
    )
    const deviationDetector = new DeviationDetector(
      this.plannerAdapter, this.bus, plannerConfig, this.sessionId,
    )

    const adapterFactory = this.options.executorAdapterFactory
      ?? (() => createAdapter(executorConfig))
    const taskExecutor = new TaskExecutor(
      adapterFactory, this.bus, this.sessionId, executorConfig.id, budgetTracker,
    )
    const summaryGenerator = new SummaryGenerator(
      this.plannerAdapter, this.bus, plannerConfig, this.sessionId,
    )

    // 1. Generate plan
    let plan: Plan
    try {
      plan = await planGenerator.generate(task)
    } catch (err) {
      // Mark all agents idle and surface the error to the TUI
      for (const agent of this.config.agents) {
        this.bus.upsertAgentState(this.sessionId, agent.id, { status: 'error' })
      }
      this.bus.updateSession(this.sessionId, { status: 'failed', endedAt: Date.now() })
      this.bus.publish({
        sessionId: this.sessionId,
        fromAgent: 'session', toAgent: 'session',
        type: 'session_end',
        payload: { reason: 'executor_error', error: `Plan generation failed: ${String(err)}` },
        tokensIn: 0, tokensOut: 0,
      })
      return
    }

    // 2. Checkpoint: plan_ready (if planner config requires it)
    if (plannerConfig.checkpoints.includes('plan_ready')) {
      const cpMsg = this.bus.publish({
        sessionId: this.sessionId,
        fromAgent: plannerConfig.id,
        toAgent: 'human',
        type: 'checkpoint_request',
        payload: { event: 'plan_ready', plan, agentId: plannerConfig.id },
        tokensIn: 0, tokensOut: 0,
      })
      const decision = await checkpointGate.waitForResponse(cpMsg.id)
      if (decision === 'rejected') {
        this.bus.updateSession(this.sessionId, { status: 'cancelled', endedAt: Date.now() })
        this.bus.publish({
          sessionId: this.sessionId,
          fromAgent: 'session', toAgent: 'session',
          type: 'session_end',
          payload: { reason: 'plan_rejected' },
          tokensIn: 0, tokensOut: 0,
        })
        return
      }
    }

    // 3. Execute tasks in insertion order
    const tasks = this.bus.getTasks(this.sessionId)
    const planTaskMap = new Map<string, PlanTask>(plan.tasks.map(t => [t.id, t]))
    const maxRetries = this.config.session.maxRetries

    for (const busTask of tasks) {
      const planTask = planTaskMap.get(busTask.id)
      const retryStrategy = planTask?.retryStrategy ?? 'resubmit'

      let output: string
      try {
        output = await taskExecutor.execute(busTask)
      } catch (err) {
        this.bus.updateSession(this.sessionId, { status: 'failed', endedAt: Date.now() })
        this.bus.publish({
          sessionId: this.sessionId,
          fromAgent: 'session', toAgent: 'session',
          type: 'session_end',
          payload: { reason: 'executor_error', error: String(err) },
          tokensIn: 0, tokensOut: 0,
        })
        return
      }

      // Publish progress so the user sees the orchestrator is actively evaluating
      this.bus.publish({
        sessionId: this.sessionId,
        fromAgent: plannerConfig.id,
        toAgent: 'session',
        type: 'task_progress',
        payload: { text: `Evaluating task: ${busTask.title}` },
        tokensIn: 0, tokensOut: 0,
      })

      let report: DeviationReport
      try {
        report = await deviationDetector.evaluate(busTask, output)
      } catch (err) {
        // Without this the session would stay 'active' forever
        this.bus.updateTask(busTask.id, { status: 'failed', actualOutput: output })
        this.bus.updateSession(this.sessionId, { status: 'failed', endedAt: Date.now() })
        this.bus.publish({
          sessionId: this.sessionId,
          fromAgent: 'session', toAgent: 'session',
          type: 'session_end',
          payload: { reason: 'evaluator_error', error: String(err) },
          tokensIn: 0, tokensOut: 0,
        })
        return
      }

      // Retry once if deviation found and strategy allows
      if (!report.passed && retryStrategy !== 'none' && busTask.retries < maxRetries) {
        this.bus.publish({
          sessionId: this.sessionId,
          fromAgent: plannerConfig.id,
          toAgent: 'session',
          type: 'task_progress',
          payload: { text: `Retrying task: ${busTask.title} (attempt ${busTask.retries + 2})` },
          tokensIn: 0, tokensOut: 0,
        })
        const retried = { ...busTask, retries: busTask.retries + 1, status: 'pending' as const }
        this.bus.updateTask(busTask.id, { retries: retried.retries, status: 'pending' })
        try {
          output = await taskExecutor.execute(retried)
          report = await deviationDetector.evaluate(retried, output)
        } catch {
          // retry failure is non-fatal — continue to next task
        }
      }

      // Escalate if still failing
      if (!report.passed && retryStrategy === 'escalate'
          && plannerConfig.checkpoints.includes('deviation_found')) {
        const cpMsg = this.bus.publish({
          sessionId: this.sessionId,
          fromAgent: plannerConfig.id,
          toAgent: 'human',
          type: 'checkpoint_request',
          payload: { event: 'deviation_found', report, agentId: plannerConfig.id },
          tokensIn: 0, tokensOut: 0,
        })
        await checkpointGate.waitForResponse(cpMsg.id)
      }

      // Periodic summarization: compress context if enough new messages have accumulated
      const allMsgs = this.bus.getMessages(this.sessionId)
      const lastSummary = this.bus.getLatestSummary(this.sessionId)
      const coveredSeq = lastSummary?.coveredUpToSeq ?? 0
      const newMsgCount = allMsgs.filter(m => m.seq > coveredSeq).length
      if (newMsgCount >= this.config.session.summaryInterval) {
        await summaryGenerator.summarize()
      }
    }

    // 4. Complete — mark all agents idle so the TUI reflects final state
    for (const agent of this.config.agents) {
      this.bus.upsertAgentState(this.sessionId, agent.id, { status: 'idle' })
    }

    this.bus.updateSession(this.sessionId, { status: 'completed', endedAt: Date.now() })
    this.bus.publish({
      sessionId: this.sessionId,
      fromAgent: 'session', toAgent: 'session',
      type: 'session_end',
      payload: { planId: plan.id },
      tokensIn: 0, tokensOut: 0,
    })
  }
}
