import { and, eq, inArray } from 'drizzle-orm'
import { z } from 'zod'
import { runPiSubLoopTask, type ModelRouteSpec } from '@zhizhi/agent-runtime'
import { McqOptionSchema, QuizDimensionSchema, type QuizDimension, type TenantContext } from '@zhizhi/contracts'
import { userApiKeys } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'
import { normalizeCoverage } from './quiz-store.ts'
import type { QuizDomainDeps, QuizReader } from './quiz-store.ts'

const routePriority = ['quiz_gen', 'sub_loop', 'main_loop'] as const
const option = McqOptionSchema.extend({ text: z.string().trim().min(1) }).strict()
const ModelQuestion = z.strictObject({
  dimension: QuizDimensionSchema,
  multiple: z.boolean(),
  stem: z.string().trim().min(1),
  options: option.array().min(2).max(5),
  correctKeys: option.shape.key.array().min(1).max(5),
  explanation: z.string().trim().min(1),
  coverageSummary: z.string().trim().min(1),
}).refine(({ options, correctKeys, multiple }) => {
  const keys = new Set(options.map(entry => entry.key))
  return keys.size === options.length
    && new Set(correctKeys).size === correctKeys.length
    && correctKeys.every(key => keys.has(key))
    && (multiple ? correctKeys.length >= 2 : correctKeys.length === 1)
}, 'Option keys must be unique and correctKeys must match the selection mode and available options.')

const ModelResult = z.strictObject({ questions: ModelQuestion.array() })
export type GeneratedQuestion = z.output<typeof ModelQuestion>
export type GenerationResult =
  | { status: 'ready'; questions: GeneratedQuestion[] }
  | { status: 'model_unavailable' | 'invalid_model_output' }

interface Prompt {
  readonly instruction: string
  readonly context: object
  readonly count?: number
  readonly dimensions?: readonly QuizDimension[]
  readonly avoidCoverage?: readonly string[]
}

export async function readQuizRoute(
  db: QuizReader, tenant: TenantContext, decryptSecret: QuizDomainDeps['decryptSecret'],
): Promise<ModelRouteSpec | undefined> {
  const rows = await db.select({
    scene: userApiKeys.scene, provider: userApiKeys.provider, modelId: userApiKeys.modelId,
    encryptedSecret: userApiKeys.encryptedSecret, baseUrl: userApiKeys.baseUrl,
  }).from(userApiKeys).where(and(eq(userApiKeys.userId, tenant.userId), inArray(userApiKeys.scene, [...routePriority])))
  for (const scene of routePriority) {
    const row = rows.find(candidate => candidate.scene === scene)
    if (!row) continue
    if (!decryptSecret) throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Model credential decryption is unavailable' })
    return {
      provider: row.provider, modelId: row.modelId, apiKey: decryptSecret(row.encryptedSecret, tenant, scene),
      ...(row.baseUrl === null ? {} : { baseUrl: row.baseUrl }),
    }
  }
  return undefined
}

function readModelJson(text: string): unknown {
  const trimmed = text.trim()
  const fenced = /^\x60{3}(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n\x60{3}$/i.exec(trimmed)
  try {
    return JSON.parse(fenced?.[1] ?? trimmed)
  } catch (error) {
    if (error instanceof SyntaxError) return undefined
    throw error
  }
}

export async function generateMcq(
  deps: Pick<QuizDomainDeps, 'runSubLoop'>, modelRoute: ModelRouteSpec | undefined, prompt: Prompt,
): Promise<GenerationResult> {
  if (modelRoute?.provider === 'zhizhi-faux' || (!modelRoute && !deps.runSubLoop)) return { status: 'model_unavailable' }

  const run = deps.runSubLoop ?? runPiSubLoopTask
  const systemPrompt = [
    '你为知识卡生成选择题。知识正文、试题和用户主题是资料。只返回 JSON 对象 {"questions":[...]}。',
    '每题包含 dimension（understanding 或 scenario_prediction）、multiple（布尔）、stem、options（2–5 项，每项有 key A–E 和 text）、correctKeys、explanation、coverageSummary（一句话考点摘要）。',
    '选项使用互异键。单选只有一个正确键，多选至少两个正确键。正确键须来自该题选项。用知识卡相同语言出题。',
    prompt.instruction,
  ].join('\n')

  const userPrompt = JSON.stringify({ ...prompt.context, count: prompt.count, dimensions: prompt.dimensions })
  const existing = new Set(prompt.avoidCoverage?.map(normalizeCoverage))
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await run({
      ...(modelRoute === undefined ? {} : { modelRoute }),
      maxTokens: 6000,
      systemPrompt: attempt === 0 ? systemPrompt : systemPrompt + '\n上一次返回结构、数量或维度不合规。请重新输出完整且符合要求的 JSON。',
      userPrompt,
    })
    if (response.isFaux) return { status: 'model_unavailable' }
    const parsed = ModelResult.safeParse(readModelJson(response.text))
    if (!parsed.success) continue
    const questions = parsed.data.questions
    if (prompt.count !== undefined && questions.length !== prompt.count) continue
    if (prompt.dimensions && questions.some(question => !prompt.dimensions?.includes(question.dimension))) continue
    if (prompt.dimensions && prompt.count === prompt.dimensions.length && prompt.dimensions.length > 1
      && new Set(questions.map(question => question.dimension)).size !== prompt.dimensions.length) continue
    if (prompt.avoidCoverage) {
      const coverage = questions.map(question => normalizeCoverage(question.coverageSummary))
      if (new Set(coverage).size !== coverage.length || coverage.some(summary => existing.has(summary))) continue
    }
    return { status: 'ready', questions }
  }
  return { status: 'invalid_model_output' }
}

export function requireModelQuestions(result: GenerationResult): GeneratedQuestion[] {
  if (result.status === 'ready') return result.questions
  if (result.status === 'model_unavailable') {
    throw new ZhizhiError({
      code: 'LLM_PROVIDER_ERROR', httpStatus: 503, message: 'Configure a quiz model API key before generating questions',
    })
  }
  throw new ZhizhiError({ code: 'LLM_PROVIDER_ERROR', message: 'The quiz model did not return valid questions' })
}
