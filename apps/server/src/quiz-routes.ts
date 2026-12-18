import { Hono, type HonoRequest } from 'hono'
import { z, type ZodType } from 'zod'
import {
  DrawCardQuizQuerySchema,
  GenerateCardQuizInputSchema,
  ListQuizAttemptsQuerySchema,
  ListWrongBookQuerySchema,
  QuizStatsQuerySchema,
  SubmitQuizAttemptInputSchema,
  UpdateQuizSettingsInputSchema,
  UpdateWrongBookInputSchema,
  WikiCardIdSchema,
  WrongBookIdSchema,
  type TenantContext,
} from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'
import type { ServerDependencies } from './app.ts'

const DrawQuery = DrawCardQuizQuerySchema.strict()
const GenerateBody = GenerateCardQuizInputSchema.strict()
const AttemptsQuery = ListQuizAttemptsQuerySchema.strict()
const AttemptBody = SubmitQuizAttemptInputSchema.strict()
const WrongBookQuery = ListWrongBookQuerySchema.strict()
const ArchiveBody = UpdateWrongBookInputSchema.strict()
const SettingsBody = UpdateQuizSettingsInputSchema.strict()

const StatsQuery = QuizStatsQuerySchema.strict().extend({
  cardIds: z.union([z.string(), z.string().array()])
    .transform(values => [values].flat().flatMap(value => value.split(',')))
    .pipe(QuizStatsQuerySchema.shape.cardIds.unwrap())
    .optional(),
})

function parseInput<T>(schema: ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input)
  if (!result.success) {
    throw new ZhizhiError({
      code: 'VALIDATION_FAILED',
      message: 'Invalid quiz request input',
      details: { issues: result.error.issues },
    })
  }
  return result.data
}

async function parseJson<T>(schema: ZodType<T>, request: HonoRequest): Promise<T> {
  let raw: unknown
  try {
    raw = await request.json()
  } catch (cause) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Invalid quiz JSON body', cause })
  }
  return parseInput(schema, raw)
}

function parseQuery<T>(schema: ZodType<T>, request: HonoRequest): T {
  const entries = Object.entries(request.queries()).map(([key, values]) => [key, values.length === 1 ? values[0] : values])
  return parseInput(schema, Object.fromEntries(entries))
}

export function createQuizRoutes({ quiz, quizStats }: Pick<ServerDependencies, 'quiz' | 'quizStats'>) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()

  routes.get('/settings', async c => c.json(await quiz.getSettings(c.get('tenant'))))

  routes.patch('/settings', async (c) => {
    const input = await parseJson(SettingsBody, c.req)
    return c.json(await quiz.updateSettings(c.get('tenant'), input))
  })

  routes.get('/cards/:cardId/questions', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('cardId'))
    return c.json({ questions: await quiz.listQuestionsForCard(c.get('tenant'), cardId) })
  })

  routes.post('/cards/:cardId/generate', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('cardId'))
    const input = c.req.raw.body === null ? parseInput(GenerateBody, {}) : await parseJson(GenerateBody, c.req)
    return c.json({ questions: await quiz.generateQuestionsForCard(c.get('tenant'), cardId, input) }, 201)
  })

  routes.get('/cards/:cardId/draw', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('cardId'))
    const query = parseQuery(DrawQuery, c.req)
    return c.json({ questions: await quiz.drawQuestionsForCard(c.get('tenant'), cardId, query) })
  })

  routes.post('/attempts', async (c) => {
    const input = await parseJson(AttemptBody, c.req)
    return c.json(await quiz.submitAttempt(c.get('tenant'), input), 201)
  })

  routes.get('/attempts', async (c) => {
    const query = parseQuery(AttemptsQuery, c.req)
    return c.json({ attempts: await quiz.listAttempts(c.get('tenant'), query) })
  })

  routes.get('/stats', async (c) => {
    const { cardIds } = parseQuery(StatsQuery, c.req)
    return c.json({ states: await quizStats.listCardLearningStates(c.get('tenant'), cardIds) })
  })

  return routes
}

export function createWrongBookRoutes({ wrongBook }: Pick<ServerDependencies, 'wrongBook'>) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()

  routes.get('/', async (c) => {
    const query = parseQuery(WrongBookQuery, c.req)
    return c.json({ entries: await wrongBook.list(c.get('tenant'), query) })
  })

  routes.post('/:id/variant', async (c) => {
    const id = parseInput(WrongBookIdSchema, c.req.param('id'))
    return c.json({ question: await wrongBook.generateVariantForWrongBook(c.get('tenant'), id) }, 201)
  })

  routes.patch('/:id', async (c) => {
    const id = parseInput(WrongBookIdSchema, c.req.param('id'))
    await parseJson(ArchiveBody, c.req)
    return c.json({ entry: await wrongBook.archive(c.get('tenant'), id) })
  })

  routes.delete('/:id', async (c) => {
    const id = parseInput(WrongBookIdSchema, c.req.param('id'))
    await wrongBook.remove(c.get('tenant'), id)
    return c.body(null, 204)
  })

  return routes
}
