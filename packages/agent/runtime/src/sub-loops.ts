import { Agent, type AgentEvent, type AgentTool, type AgentToolResult } from '@earendil-works/pi-agent-core'
import type { AssistantMessage, FauxProviderHandle, FauxResponseStep } from '@earendil-works/pi-ai'
import type { TenantContext } from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'
import type { ZodType } from 'zod'
import {
  createDeterministicFauxProvider,
  createPiStreamFn,
  FAUX_MODEL_ROUTE,
  resolvePiModelTarget,
  type ModelRouteSpec,
} from './models.ts'

export type SubLoopId = string

export interface SubLoopContext {
  readonly tenant: TenantContext
  readonly modelRoute?: ModelRouteSpec
  readonly maxTokens?: number
  readonly signal?: AbortSignal
  readonly fauxProvider?: FauxProviderHandle
  readonly onEvent?: (event: AgentEvent) => void
}

type CommitResult<TOutput> = (value: unknown, validate?: (output: TOutput) => void) => AgentToolResult

export interface SubLoopSpec<TInput, TOutput> {
  readonly id: SubLoopId
  readonly displayName: string
  readonly description: string
  readonly inputSchema: ZodType<TInput>
  readonly outputSchema: ZodType<TOutput>
  readonly resultTemplate: string
  readonly maxTurns: number
  buildPrompt(input: TInput, ctx: SubLoopContext): string
  buildTools(input: TInput, ctx: SubLoopContext, commitResult: CommitResult<TOutput>): AgentTool[]
  buildFauxResponses?(input: TInput, ctx: SubLoopContext): FauxResponseStep[]
}

export type SubLoopSummary = Pick<SubLoopSpec<unknown, unknown>, 'id' | 'displayName' | 'description' | 'maxTurns'>

export interface SubLoopRunResult<TOutput = unknown> {
  readonly output: TOutput
  readonly modelId: string
  readonly provider: string
  readonly tokensUsed: number
  readonly isFaux: boolean
}

interface RegisteredSubLoop extends SubLoopSummary {
  run(input: unknown, ctx: SubLoopContext): Promise<SubLoopRunResult>
}

export class SubLoopRegistry {
  private readonly slots = new Map<SubLoopId, RegisteredSubLoop>()

  register<TInput, TOutput>(spec: SubLoopSpec<TInput, TOutput>): () => void {
    if (this.slots.has(spec.id)) {
      throw new ZhizhiError({ code: 'CONFLICT', message: `Sub-loop "${spec.id}" is already registered` })
    }
    if (!Number.isSafeInteger(spec.maxTurns) || spec.maxTurns < 1) {
      throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: `Sub-loop "${spec.id}" requires a positive maxTurns` })
    }
    const runner = new SubLoopRunner(spec)
    const slot: RegisteredSubLoop = {
      id: spec.id,
      displayName: spec.displayName,
      description: spec.description,
      maxTurns: spec.maxTurns,
      run: (input, ctx) => runner.run(input, ctx),
    }
    this.slots.set(slot.id, slot)
    return () => {
      if (this.slots.get(slot.id) === slot) this.slots.delete(slot.id)
    }
  }

  get(id: SubLoopId): SubLoopSummary {
    const { run: _run, ...summary } = this.resolve(id)
    return summary
  }

  list(): SubLoopSummary[] {
    return [...this.slots.keys()].map(id => this.get(id))
  }

  async run<TOutput>(id: SubLoopId, input: unknown, ctx: SubLoopContext): Promise<SubLoopRunResult<TOutput>> {
    // 插槽闭包始终以注册时绑定的输出 Schema 校验，对调用侧以插槽 ID 约定输出类型。
    return await this.resolve(id).run(input, ctx) as SubLoopRunResult<TOutput>
  }

  private resolve(id: SubLoopId): RegisteredSubLoop {
    const slot = this.slots.get(id)
    if (!slot) throw new ZhizhiError({ code: 'NOT_FOUND', message: `Sub-loop "${id}" is not registered` })
    return slot
  }
}

export class SubLoopRunner<TInput, TOutput> {
  constructor(private readonly spec: SubLoopSpec<TInput, TOutput>) {}

  async run(rawInput: unknown, ctx: SubLoopContext): Promise<SubLoopRunResult<TOutput>> {
    const parsed = this.spec.inputSchema.safeParse(rawInput)
    if (!parsed.success) {
      throw new ZhizhiError({
        code: 'SCHEMA_INVALID',
        message: `Invalid input for sub-loop "${this.spec.id}"`,
        details: { issues: parsed.error.issues },
      })
    }

    const target = resolvePiModelTarget(ctx.fauxProvider ? FAUX_MODEL_ROUTE : ctx.modelRoute)
    for (let attempt = 0; ; attempt += 1) {
      ctx.signal?.throwIfAborted()
      if (target.isFaux) {
        const faux = ctx.fauxProvider ?? createDeterministicFauxProvider()
        const responses = ctx.fauxProvider ? undefined : this.spec.buildFauxResponses?.(parsed.data, ctx)
        if (responses !== undefined) faux.setResponses(responses)
        target.models.setProvider(faux.provider)
      }
      try {
        return await this.runAttempt(parsed.data, ctx, target)
      } catch (err) {
        ctx.signal?.throwIfAborted()
        if (!(err instanceof ZhizhiError && err.retryable) || attempt >= 1) throw err
      }
    }
  }

  private async runAttempt(
    input: TInput,
    ctx: SubLoopContext,
    target: ReturnType<typeof resolvePiModelTarget>,
  ): Promise<SubLoopRunResult<TOutput>> {
    const spec = this.spec
    let committed: { output: TOutput } | undefined
    const tools = spec.buildTools(input, ctx, (value, validate) => {
      const parsed = spec.outputSchema.safeParse(value)
      if (!parsed.success) {
        const issues = parsed.error.issues.map(issue => `${issue.path.map(String).join('.') || '$'}: ${issue.message}`)
        return correction(issues)
      }
      try {
        validate?.(parsed.data)
      } catch (err) {
        if (!(err instanceof ZhizhiError) || err.code !== 'SCHEMA_INVALID') throw err
        return correction([err.message])
      }
      committed ??= { output: parsed.data }
      return { content: [{ type: 'text', text: '结果已收录' }], details: {} }
    })

    let turnCount = 0
    const stream = createPiStreamFn(target)
    const agent = new Agent({
      streamFn: (model, context, options) => stream(model, context, {
        ...options,
        ...(ctx.maxTokens !== undefined ? { maxTokens: ctx.maxTokens } : {}),
        cacheRetention: 'none',
      }),
      initialState: {
        systemPrompt: `${spec.description}\n${spec.resultTemplate}`,
        model: target.model,
        thinkingLevel: 'off',
        messages: [],
        tools,
      },
      toolExecution: 'sequential',
      beforeToolCall() {
        return Promise.resolve(committed ? { block: true, reason: '结果已交付' } : undefined)
      },
      finishTurn() {
        turnCount += 1
        return { action: committed || turnCount >= spec.maxTurns ? 'end' : 'continue' }
      },
    })

    const unsubscribe = ctx.onEvent ? agent.subscribe(ctx.onEvent) : undefined
    const abort = () => agent.abort()
    ctx.signal?.addEventListener('abort', abort, { once: true })
    try {
      await agent.prompt(spec.buildPrompt(input, ctx))
      await agent.waitForIdle()
      ctx.signal?.throwIfAborted()
    } catch (cause) {
      ctx.signal?.throwIfAborted()
      throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: `Sub-loop "${spec.id}" failed`, retryable: true, cause })
    } finally {
      unsubscribe?.()
      ctx.signal?.removeEventListener('abort', abort)
    }

    const replies = agent.state.messages.filter((message): message is AssistantMessage => message.role === 'assistant')
    const lastReply = replies.at(-1)
    if (lastReply?.stopReason === 'error' || lastReply?.stopReason === 'aborted') {
      throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: `Sub-loop "${spec.id}" model failed`, retryable: true })
    }
    if (!committed) {
      throw new ZhizhiError({ code: 'SCHEMA_INVALID', message: `Sub-loop "${spec.id}" did not submit a valid result`, retryable: true })
    }
    return {
      output: committed.output,
      modelId: target.model.id,
      provider: target.model.provider,
      tokensUsed: replies.reduce((sum, reply) => sum + reply.usage.totalTokens, 0),
      isFaux: target.isFaux,
    }
  }
}

function correction(issues: string[]): AgentToolResult {
  return {
    content: [{ type: 'text', text: `请修正以下问题后重新提交：${issues.join('；')}` }],
    details: { code: 'SCHEMA_INVALID', issues },
    isError: true,
  }
}
