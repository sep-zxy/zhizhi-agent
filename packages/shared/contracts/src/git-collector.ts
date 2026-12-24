import { asBrand, type PatId, type SourceId } from '@zhizhi/brand'
import { z } from 'zod'
import { LOCAL_FILE_INGEST_SCOPE } from './local-file.ts'

export const GIT_SUMMARY_INGEST_PATH = '/api/v1/ingest/git-summary'
export const GIT_COLLECTOR_PATS_PATH = '/api/v1/pats'
export const COLLECTOR_PAT_LOGOUT_PATH = '/api/v1/collector/logout'
export const COLLECTOR_PAT_SCOPE = 'collector:ingest'
export const GIT_COLLECTOR_PAT_SCOPE = 'git:ingest'
export const CollectorPatScopeSchema = z.enum([
  COLLECTOR_PAT_SCOPE,
  GIT_COLLECTOR_PAT_SCOPE,
  LOCAL_FILE_INGEST_SCOPE,
])
export type CollectorPatScope = z.infer<typeof CollectorPatScopeSchema>
export const GIT_SUMMARY_MAX_BODY_BYTES = 256 * 1024
export const GIT_SUMMARY_MAX_COMMITS = 60
export const GIT_SUMMARY_MAX_MESSAGE_CHARS = 300
export const GIT_SUMMARY_MAX_DIFF_CHARS = 96_000
export const GIT_SUMMARY_MAX_BRIEF_CHARS = 4_000

const credentialPattern = /zzpat_[A-Za-z0-9_-]{43}|-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/
const isSafeCollectorText = (value: string): boolean => !value.includes('\0') && !credentialPattern.test(value)
const RepoLabelSchema = z.string().trim().min(1).max(120)
  .refine(value => !/[/\\:\p{Cc}\p{Cf}]/u.test(value))
  .refine(isSafeCollectorText)
const CommitRangeSchema = z.string()
  .regex(/^(?:[0-9a-f]{40}\.\.[0-9a-f]{40}|[0-9a-f]{64}\.\.[0-9a-f]{64})$/)
  .refine((range) => {
    const [base, head] = range.split('..')
    return head !== undefined && head.trim() === head && base !== head
  })

/** The reviewed raw payload is transient; it must not enter a durable queue. */
export const GitSummaryIngestPayloadSchema = z.strictObject({
  repoLabel: RepoLabelSchema,
  commitRange: CommitRangeSchema,
  commitMessages: z.array(z.string().max(GIT_SUMMARY_MAX_MESSAGE_CHARS).refine(isSafeCollectorText)).min(1).max(GIT_SUMMARY_MAX_COMMITS),
  filteredDiff: z.string().min(1).max(GIT_SUMMARY_MAX_DIFF_CHARS).refine(value => isSafeCollectorText(value) && value.trim().length > 0),
  projectBrief: z.string().max(GIT_SUMMARY_MAX_BRIEF_CHARS).refine(isSafeCollectorText),
})
export type GitSummaryIngestPayload = z.infer<typeof GitSummaryIngestPayloadSchema>

export const GitSummaryIngestResultSchema = z.object({
  sourceId: z.string().min(1).transform(asBrand<SourceId>),
})

export const GitCollectorPatTokenSchema = z.string().length(49).regex(/^zzpat_[A-Za-z0-9_-]{43}$/)
export const GitCollectorPatIdSchema = z.string().length(23).regex(/^pat_[a-z0-9]{19}$/).transform(asBrand<PatId>)

export const CreateGitCollectorPatInputSchema = z.strictObject({
  name: z.string().trim().min(1).max(60)
    .refine(value => !/[\p{Cc}\p{Cf}]/u.test(value))
    .refine(isSafeCollectorText),
  expiresInDays: z.number().int().min(1).max(90).default(30),
  scope: CollectorPatScopeSchema.optional(),
})
export type CreateGitCollectorPatInput = z.infer<typeof CreateGitCollectorPatInputSchema>

export const GitCollectorPatSummarySchema = z.object({
  id: GitCollectorPatIdSchema,
  name: z.string(),
  scope: CollectorPatScopeSchema,
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
  revokedAt: z.iso.datetime().nullable(),
})
export type GitCollectorPatSummary = z.infer<typeof GitCollectorPatSummarySchema>

export const CreateGitCollectorPatResultSchema = z.object({
  pat: GitCollectorPatSummarySchema,
  token: GitCollectorPatTokenSchema,
})

export const ListGitCollectorPatsResultSchema = z.object({ pats: z.array(GitCollectorPatSummarySchema) })

export const DESKTOP_AUTH_AUTHORIZE_PATH = '/api/v1/collector/desktop-auth/authorize'
export const DESKTOP_AUTH_TOKEN_PATH = '/api/v1/collector/desktop-auth/token'
export const DESKTOP_AUTH_CODE_TTL_SECONDS = 120

const DesktopAuthSecretSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/)

/**
 * The desktop collector keeps the verifier on the local machine and only sends
 * its SHA-256 challenge through the browser. The one-time code returned to the
 * loopback callback is useless without that verifier, so a forged or borrowed
 * authorization link cannot mint a token for another client.
 */
export const DesktopAuthAuthorizeInputSchema = z.strictObject({
  challenge: DesktopAuthSecretSchema,
  deviceName: z.string().trim().min(1).max(60)
    .refine(value => !/[\p{Cc}\p{Cf}]/u.test(value))
    .refine(isSafeCollectorText),
})
export type DesktopAuthAuthorizeInput = z.infer<typeof DesktopAuthAuthorizeInputSchema>

export const DesktopAuthAuthorizeResultSchema = z.object({
  code: DesktopAuthSecretSchema,
  expiresAt: z.iso.datetime(),
})
export type DesktopAuthAuthorizeResult = z.infer<typeof DesktopAuthAuthorizeResultSchema>

export const DesktopAuthTokenInputSchema = z.strictObject({
  code: DesktopAuthSecretSchema,
  verifier: DesktopAuthSecretSchema,
})
export type DesktopAuthTokenInput = z.infer<typeof DesktopAuthTokenInputSchema>

export const DesktopAuthTokenResultSchema = z.object({
  token: GitCollectorPatTokenSchema,
  accountLabel: z.string().max(60),
})
export type DesktopAuthTokenResult = z.infer<typeof DesktopAuthTokenResultSchema>
