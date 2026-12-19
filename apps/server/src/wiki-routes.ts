import { Hono, type HonoRequest } from 'hono'
import { z, type ZodType } from 'zod'
import {
  CheckDuplicateInputSchema,
  ConfirmSplitCardInputSchema,
  CreateWikiCardInputSchema,
  CreateWikiTopicInputSchema,
  ListWikiCardsQuerySchema,
  ListWikiLogsQuerySchema,
  MergePreviewInputSchema,
  MergeWikiCardsInputSchema,
  RollbackWikiCardInputSchema,
  SetCardTopicsInputSchema,
  SplitDraftCardSchema,
  SplitDraftEdgeSchema,
  SplitPreviewInputSchema,
  UpdateWikiCardInputSchema,
  UpdateWikiTopicInputSchema,
  WikiCardIdSchema,
  WikiIndexQuerySchema,
  WikiMergePreviewHeader,
  WikiMergePreviewRevisionSchema,
  WikiSearchQuerySchema,
  WikiSplitPreviewHeader,
  WikiSplitPreviewRevisionSchema,
  WikiTopicIdSchema,
  WikiTopicDecisionSchema,
  WikiTopicRunIdSchema,
  WikiTopicSuggestionIdSchema,
  type TenantContext,
} from '@zhizhi/contracts'
import { ZhizhiError } from '@zhizhi/errors'
import type { ServerDependencies } from './app.ts'

const SearchQuerySchema = WikiSearchQuerySchema.strict().extend({
  limit: z.unknown()
    .refine(value => typeof value === 'string' && /^\d+$/u.test(value), 'Expected a decimal integer')
    .pipe(WikiSearchQuerySchema.shape.limit)
    .optional(),
})
const IndexQuerySchema = WikiIndexQuerySchema.strict()
const LintQuerySchema = z.strictObject({})
const DuplicateBodySchema = CheckDuplicateInputSchema.strict()
const SplitPreviewBodySchema = SplitPreviewInputSchema.strict()
const SplitBodySchema = ConfirmSplitCardInputSchema.strict().extend({
  cards: z.array(SplitDraftCardSchema.strict()).min(2).max(4),
  edges: z.array(SplitDraftEdgeSchema.strict()).default([]),
})

function parseInput<T>(schema: ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw)
  if (!parsed.success) {
    throw new ZhizhiError({
      code: 'VALIDATION_FAILED',
      message: 'Invalid Wiki request input',
      details: { issues: parsed.error.issues },
    })
  }
  return parsed.data
}

async function parseJson<T>(schema: ZodType<T>, request: HonoRequest): Promise<T> {
  let raw: unknown
  try {
    raw = await request.json()
  } catch (cause) {
    throw new ZhizhiError({ code: 'VALIDATION_FAILED', message: 'Invalid Wiki JSON body', cause })
  }
  return parseInput(schema, raw)
}

function parseQuery<T>(schema: ZodType<T>, request: HonoRequest): T {
  const entries = Object.entries(request.queries()).map(([key, values]) => [key, values.length === 1 ? values[0] : values])
  return parseInput(schema, Object.fromEntries(entries))
}

export function createWikiRoutes({ wiki, wikiSearch, wikiIndex, wikiLint, wikiTopics }: Pick<
  ServerDependencies, 'wiki' | 'wikiSearch' | 'wikiIndex' | 'wikiLint' | 'wikiTopics'
>) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()

  routes.post('/topic-runs', async (c) => {
    await parseJson(z.strictObject({}), c.req)
    return c.json(await wikiTopics.start(c.get('tenant')))
  })

  routes.get('/topic-runs/:id', async (c) => {
    const id = c.req.param('id')
    return c.json(await wikiTopics.get(c.get('tenant'), id === 'latest' ? undefined : parseInput(WikiTopicRunIdSchema, id)))
  })

  routes.post('/topic-suggestions/:id/decision', async (c) => {
    const id = parseInput(WikiTopicSuggestionIdSchema, c.req.param('id'))
    return c.json(await wikiTopics.decide(c.get('tenant'), id, await parseJson(WikiTopicDecisionSchema.strict(), c.req)))
  })

  routes.get('/search', async (c) => {
    const input = parseQuery(SearchQuerySchema, c.req)
    return c.json(await wikiSearch.search(c.get('tenant'), input))
  })

  routes.get('/index', async (c) => {
    const input = parseQuery(IndexQuerySchema, c.req)
    return c.json(await wikiIndex.browseIndex(c.get('tenant'), input))
  })

  routes.get('/lint', async (c) => {
    parseQuery(LintQuerySchema, c.req)
    return c.json(await wikiLint.lint(c.get('tenant')))
  })

  routes.get('/cards', async (c) => {
    const query = parseQuery(ListWikiCardsQuerySchema, c.req)
    const cards = await wiki.listCards(c.get('tenant'), query)
    return c.json({ cards })
  })

  routes.post('/cards', async (c) => {
    const input = await parseJson(CreateWikiCardInputSchema, c.req)
    const card = await wiki.createCard(c.get('tenant'), input)
    return c.json({ card }, 201)
  })

  routes.post('/cards/check-duplicate', async (c) => {
    const input = await parseJson(DuplicateBodySchema, c.req)
    return c.json(await wikiSearch.checkDuplicate(c.get('tenant'), input))
  })

  routes.post('/cards/merge-preview', async (c) => {
    const input = await parseJson(MergePreviewInputSchema, c.req)
    const { revision, ...preview } = await wiki.previewMerge(c.get('tenant'), input)
    c.header(WikiMergePreviewHeader, revision)
    return c.json(preview)
  })

  routes.post('/cards/merge', async (c) => {
    const input = await parseJson(MergeWikiCardsInputSchema, c.req)
    const revision = parseInput(WikiMergePreviewRevisionSchema, c.req.header(WikiMergePreviewHeader))
    return c.json(await wiki.mergeCards(c.get('tenant'), input, revision))
  })

  routes.post('/cards/:id/split-preview', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    const input = await parseJson(SplitPreviewBodySchema, c.req)
    const { revision, ...preview } = await wiki.previewSplit(c.get('tenant'), cardId, input)
    c.header(WikiSplitPreviewHeader, revision)
    return c.json(preview)
  })

  routes.post('/cards/:id/split', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    const revision = parseInput(WikiSplitPreviewRevisionSchema, c.req.header(WikiSplitPreviewHeader))
    const input = await parseJson(SplitBodySchema, c.req)
    return c.json(await wiki.splitCard(c.get('tenant'), cardId, input, revision))
  })

  routes.get('/cards/:id', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    const card = await wiki.getCard(c.get('tenant'), cardId)
    return c.json({ card })
  })

  routes.patch('/cards/:id', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    const input = await parseJson(UpdateWikiCardInputSchema, c.req)
    const card = await wiki.updateCard(c.get('tenant'), cardId, input)
    return c.json({ card })
  })

  routes.get('/cards/:id/versions', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    const versions = await wiki.listVersions(c.get('tenant'), cardId)
    return c.json({ versions })
  })

  routes.post('/cards/:id/rollback', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    const input = await parseJson(RollbackWikiCardInputSchema, c.req)
    const card = await wiki.rollbackCard(c.get('tenant'), cardId, input)
    return c.json({ card })
  })

  routes.get('/cards/:id/delete-impact', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    return c.json(await wiki.getDeleteImpact(c.get('tenant'), cardId))
  })

  routes.delete('/cards/:id', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    await wiki.deleteCard(c.get('tenant'), cardId)
    return c.body(null, 204)
  })

  routes.put('/cards/:id/topics', async (c) => {
    const cardId = parseInput(WikiCardIdSchema, c.req.param('id'))
    const input = await parseJson(SetCardTopicsInputSchema, c.req)
    const card = await wiki.setCardTopics(c.get('tenant'), cardId, input)
    return c.json({ card })
  })

  routes.get('/topics', async (c) => {
    const topics = await wiki.listTopics(c.get('tenant'))
    return c.json({ topics })
  })

  routes.post('/topics', async (c) => {
    const input = await parseJson(CreateWikiTopicInputSchema, c.req)
    const topic = await wiki.createTopic(c.get('tenant'), input)
    return c.json({ topic }, 201)
  })

  routes.patch('/topics/:id', async (c) => {
    const topicId = parseInput(WikiTopicIdSchema, c.req.param('id'))
    const input = await parseJson(UpdateWikiTopicInputSchema, c.req)
    const topic = await wiki.updateTopic(c.get('tenant'), topicId, input)
    return c.json({ topic })
  })

  routes.delete('/topics/:id', async (c) => {
    const topicId = parseInput(WikiTopicIdSchema, c.req.param('id'))
    await wiki.deleteTopic(c.get('tenant'), topicId)
    return c.body(null, 204)
  })

  routes.get('/logs', async (c) => {
    const query = parseInput(ListWikiLogsQuerySchema, c.req.query())
    const logs = await wiki.listLogs(c.get('tenant'), query)
    return c.json({ logs })
  })

  return routes
}
