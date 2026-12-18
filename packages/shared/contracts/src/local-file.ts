import { asBrand, type SourceId } from '@zhizhi/brand'
import { z } from 'zod'

export const LOCAL_FILE_INGEST_PATH = '/api/v1/ingest/local-file'
export const LOCAL_FILE_INGEST_SCOPE = 'text:ingest'
export const LOCAL_FILE_MAX_BYTES = 10 * 1024 * 1024
export const LOCAL_FILE_MAX_TITLE_CHARS = 200
export const LOCAL_FILE_MIME_TYPES = [
  'text/plain',
  'text/markdown',
  'image/png',
  'image/jpeg',
  'image/webp',
] as const

export const LocalFileMimeTypeSchema = z.enum(LOCAL_FILE_MIME_TYPES)
export type LocalFileMimeType = z.infer<typeof LocalFileMimeTypeSchema>

export const LocalFileIngestResultSchema = z.object({
  sourceId: z.string().min(1).transform(asBrand<SourceId>),
})
export type LocalFileIngestResult = z.infer<typeof LocalFileIngestResultSchema>
