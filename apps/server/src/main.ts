import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { createDatabase } from '@zhizhi/db'
import { LocalFsStorageProvider } from '@zhizhi/storage'
import { createDefaultDependencies, createServerApp } from './app.ts'
import { bootstrapWikiMarkdown } from './wiki-markdown-migration.ts'

function loadLocalEnvFiles(): void {
  const serverDir = path.dirname(fileURLToPath(import.meta.url))
  const candidates = [
    path.resolve(serverDir, '../../../.env'),
    path.resolve(serverDir, '../../../.env.local'),
    path.resolve(serverDir, '../.env'),
    path.resolve(serverDir, '../.env.local'),
  ]
  for (const filePath of candidates) {
    if (!fs.existsSync(filePath)) continue
    try {
      process.loadEnvFile(filePath)
    } catch (_err) {
      // Ignore unreadable local env file; explicit process.env still takes precedence.
    }
  }
}

async function main(): Promise<void> {
  const live = process.argv.includes('--live-preview')
  const preview = live || process.argv.includes('--preview')
  if (!preview || live) loadLocalEnvFiles()
  const port = live ? 15356 : preview ? 15346 : Number(process.env['PORT'] ?? '3080')
  const host = preview ? '127.0.0.1' : process.env['HOST'] ?? '127.0.0.1'
  const dataDir = live ? '.zhizhi/live' : preview ? '.zhizhi/preview' : process.env['ZHIZHI_DATA_DIR'] ?? '.zhizhi'
  const jwtSecret = process.env['ZHIZHI_JWT_SECRET'] ?? 'dev-only-change-me-in-production-32bytes'
  const databaseUrl = preview ? undefined : process.env['DATABASE_URL']

  const dbHandle = await createDatabase({
    ...(databaseUrl !== undefined ? { databaseUrl } : {}),
    dataDir,
  })
  const storage = new LocalFsStorageProvider(path.resolve(dataDir, 'storage'))
  await bootstrapWikiMarkdown(dbHandle, storage)
  const deps = createDefaultDependencies(dbHandle, storage, jwtSecret)
  const app = createServerApp(deps)

  const jobPollMs = Number(process.env['ZHIZHI_JOB_POLL_MS'] ?? '1000')
  const stopWorker = deps.jobs.startWorker({
    pollIntervalMs: Number.isFinite(jobPollMs) && jobPollMs >= 50 ? jobPollMs : 1_000,
    onError(err) {
      console.error('[zhizhi-worker] background job error:', err)
    },
  })

  const server = serve({ fetch: app.fetch, port, hostname: host }, (info) => {
    console.log(
      `[zhizhi-server] listening on http://${info.address}:${info.port} `
      + `(db=${dbHandle.driver}, storage=${storage.driver}, worker=enabled)`,
    )
  })

  const shutdown = (): void => {
    stopWorker()
    server.close()
    void dbHandle.close()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
}

void main()
