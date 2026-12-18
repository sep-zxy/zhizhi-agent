// 独立的本机交互演示。正式服务不导入此入口，也不使用这里的登录逻辑。
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { serve } from '@hono/node-server'
import { serveStatic } from '@hono/node-server/serve-static'
import { Hono } from 'hono'
import { createDatabase } from '@zhizhi/db'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from './app.ts'
import { registerUser, signAccessToken } from './auth.ts'
import { seedDemo } from './demo-data.ts'
import { bootstrapWikiMarkdown } from './wiki-markdown-migration.ts'

const hostname = '127.0.0.1'
const port = 15365
const root = '.zhizhi/demo/web'
const html = await readFile(resolve(root, 'index.html'), 'utf8')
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

const api = createServerApp(deps)
const app = new Hono()
app.use('*', async (c, next) => {
  if (c.req.header('host') !== hostname + ':' + port) return c.text('Invalid demo host', 403)
  c.header('X-Frame-Options', 'SAMEORIGIN')
  c.header('Cache-Control', 'no-store')
  await next()
})
app.all('/api/*', (c) => {
  const origin = c.req.header('origin')
  if (origin && origin !== 'http://' + hostname + ':' + port) return c.text('Invalid demo origin', 403)
  const route = c.req.path.slice('/api/v1/'.length)
  if (route.startsWith('integrations/') || (c.req.method !== 'GET'
    && /^(auth|settings|chat|sources\/(ingest|upload))\b/.test(route))) {
    return c.json({ code: 'FORBIDDEN', message: '本地演示仅供体验资料、卡片和练习，未连接外部服务。' }, 403)
  }
  return api.fetch(c.req.raw)
})
app.get('/mobile', async c => c.html(await readFile(new URL('./demo-mobile.html', import.meta.url), 'utf8')))
for (const route of ['/assets/*', '/brand/*', '/icons/*', '/favicon.svg', '/manifest.webmanifest']) {
  app.get(route, serveStatic({ root }))
}
app.get('*', async (c) => {
  const session = JSON.stringify({ user, accessToken: await signAccessToken(tenant, secret) })
  return c.html(html.replace(/<title>.*?<\/title>/, `<title>知枝 · 独立演示</title>
    <script>localStorage.setItem("zhizhi_web_auth_session_v1", ${JSON.stringify(session)})</script>
    <style>.brand span::after { content:"演示"; font:500 11px system-ui; color:#336650;
      background:#dcece0; border-radius:5px; padding:2px 5px; margin-left:6px; vertical-align:middle }</style>`))
})

const stop = deps.jobs.startWorker({
  pollIntervalMs: 1000, onError: err => console.error('[demo-worker]', err),
})
const server = serve({ hostname, port, fetch: app.fetch }, () => {
  console.log('知枝演示已就绪 http://127.0.0.1:15365/sources')
})
function shutdown() {
  stop()
  server.close()
  void dbHandle.close()
}
process.once('SIGINT', shutdown)
process.once('SIGTERM', shutdown)
