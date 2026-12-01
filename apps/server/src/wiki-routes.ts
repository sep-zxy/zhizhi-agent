import { Hono, type HonoRequest } from 'hono'
import type { ZodType } from 'zod'
import {
  CreateWikiCardInputSchema,
  CreateWikiTopicInputSchema,
  ListWikiCardsQuerySchema,
  ListWikiLogsQuerySchema,
  MergePreviewInputSchema,
  MergeWikiCardsInputSchema,
  RollbackWikiCardInputSchema,
  SetCardTopicsInputSchema,
  UpdateWikiCardInputSchema,
  UpdateWikiTopicInputSchema,
  WikiCardIdSchema,
  WikiMergePreviewHeader,
  WikiMergePreviewRevisionSchema,
  WikiTopicIdSchema,
  type TenantContext,
} from '@zhizhi/contracts'
import type { WikiService } from '@zhizhi/domain-wiki'
import { ZhizhiError } from '@zhizhi/errors'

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

export function createWikiRoutes(wiki: WikiService) {
  const routes = new Hono<{ Variables: { tenant: TenantContext } }>()

  routes.get('/cards', async (c) => {
    const query = parseInput(ListWikiCardsQuerySchema, c.req.query())
    const cards = await wiki.listCards(c.get('tenant'), query)
    return c.json({ cards })
  })

  routes.post('/cards', async (c) => {
    const input = await parseJson(CreateWikiCardInputSchema, c.req)
    const card = await wiki.createCard(c.get('tenant'), input)
    return c.json({ card }, 201)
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
