// 独立的本机交互演示。正式服务不导入此入口，也不使用这里的登录逻辑。
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { z } from 'zod'
import { FAUX_MODEL_ROUTE, ZhizhiToolRegistry } from '@zhizhi/agent-runtime'
import { createDatabase } from '@zhizhi/db'
import { pastedTextPlugin } from '@zhizhi/plugin-document'
import { SourcePluginRegistry } from '@zhizhi/plugin-sdk'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from './app.ts'
import { registerUser, signAccessToken } from './auth.ts'
import { seedDemo } from './demo-data.ts'
import { bootstrapWikiMarkdown } from './wiki-markdown-migration.ts'

const hostname = '127.0.0.1'
// 模型子循环直接读取进程变量，独立演示不能继承启动终端中的真实模型。
delete process.env['DEEPSEEK_API_KEY']
delete process.env['OPENAI_API_KEY']
const port = Number(process.env['ZHIZHI_DEMO_PORT'] ?? 15365)
const root = '.zhizhi/demo/web'
const index = resolve(root, 'index.html')
const dbHandle = await createDatabase({ databaseUrl: 'memory://' })
const storage = new LocalFsStorageProvider(resolve('.zhizhi/demo/storage'))
await bootstrapWikiMarkdown(dbHandle, storage)
const secret = randomBytes(32).toString('hex')
const deps = createDefaultDependencies(dbHandle, storage, secret, { NODE_ENV: 'test' })
const user = await registerUser(dbHandle, {
  displayName: '演示访客', email: 'demo@example.invalid', password: randomBytes(32).toString('hex'),
})
const tenant = { userId: user.userId, role: 'user' } as const
await seedDemo(deps, tenant)

// 仅将文字摘录暴露给导入路由；对话也不能通过工具绕过来源限制。
const plugins = new SourcePluginRegistry()
plugins.register(pastedTextPlugin)
const tools = new ZhizhiToolRegistry()
const localTools = new Set(['kb_search', 'kb_browse_index', 'kb_read_card', 'draft_wiki_card', 'quiz_generate_mcq'])
for (const spec of deps.tools.resolveActiveSpecs({
  skillGenCard: true, quizTools: { mcq: true, tf: false, blank: false, qa: false },
})) {
  if (localTools.has(spec.name)) tools.register(spec)
}
const api = createServerApp({
  ...deps, plugins, tools,
  runAgentTurn: options => deps.runAgentTurn({ ...options, modelRoute: FAUX_MODEL_ROUTE }),
})
const app = new Hono()
app.use('*', async (c, next) => {
  if (c.req.header('host') !== hostname + ':' + port) return c.text('Invalid demo host', 403)
  c.header('X-Frame-Options', 'SAMEORIGIN')
  c.header('Cache-Control', 'no-store')
  c.header('Content-Security-Policy', "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
    + "img-src 'self' blob: data:; font-src 'self' data:; frame-ancestors 'self'; form-action 'self'; object-src 'none'")
  await next()
})
const textOnly = z.object({
  sourceType: z.literal('chat_excerpt'), pluginId: z.literal('pasted-text').optional(), url: z.undefined(),
})
app.all('/api/*', async (c) => {
  const origin = c.req.header('origin')
  if (origin && origin !== 'http://' + hostname + ':' + port) return c.text('Invalid demo origin', 403)
  const route = c.req.path.slice('/api/v1/'.length)
  if ((route.startsWith('integrations/') && route !== 'integrations/bilibili/status')
    || (c.req.method !== 'GET' && /^(auth|settings|sources\/upload)\b/.test(route))) {
    return c.json({ error: { code: 'FORBIDDEN', message: '本机演示仅支持收集纯文字，不能上传文件、绑定账号或配置模型。' } }, 403)
  }
  if (route === 'sources/ingest' && c.req.method === 'POST') {
    const body: unknown = await c.req.raw.clone().json().catch((error: unknown) => {
      if (error instanceof SyntaxError) return null
      throw error
    })
    if (!textOnly.safeParse(body).success) {
      return c.json({ error: { code: 'VALIDATION_FAILED', message: '本机演示不访问外部链接，请改为粘贴正文。' } }, 400)
    }
  }
  return api.fetch(c.req.raw)
})
app.get('/mobile', async c => c.html(await readFile(new URL('./demo-mobile.html', import.meta.url), 'utf8')))
app.get('/design', async c => c.html(await readFile(new URL('../../../docs/specs/zhizhi-meadow.html', import.meta.url), 'utf8')))
for (const route of ['/assets/*', '/brand/*', '/icons/*', '/favicon.svg', '/manifest.webmanifest']) {
  app.get(route, serveStatic({ root }))
}
app.get('*', async (c) => {
  const session = JSON.stringify({ user, accessToken: await signAccessToken(tenant, secret) })
  const html = await readFile(index, 'utf8')
  return c.html(html.replace(/<title>.*?<\/title>/, `<title>知枝 · 独立演示</title>
    <meta name="zhizhi-demo" content="local">
    <script>localStorage.setItem("zhizhi_web_auth_session_v1", ${JSON.stringify(session)})</script>
    <style>.brand span::after { content:"演示"; font:500 11px system-ui; color:#336650;
      background:#dcece0; border-radius:5px; padding:2px 5px; margin-left:6px; vertical-align:middle }
      .meadow-mode > span { display:none }
      .meadow-message::before { display:block; content:"本机演示 · 只收纯文字，问答按关键词查卡，不调用真实模型。";
        font:12px/1.6 system-ui; color:#53695f; margin-bottom:6px }</style>`))
})

const stop = deps.jobs.startWorker({
  pollIntervalMs: 1000, onError: err => console.error('[demo-worker]', err),
})
const server = serve({ hostname, port, fetch: app.fetch }, () => {
  console.log(`知枝演示已就绪 http://${hostname}:${port}/sources`)
})
function shutdown() {
  stop()
  server.close()
  void dbHandle.close()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
