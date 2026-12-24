import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, gt, inArray, isNull, lt, sql } from 'drizzle-orm'
import { asBrand, mintId, mintPatId, type PatId, type UserId } from '@zhizhi/brand'
import {
  COLLECTOR_PAT_SCOPE,
  DESKTOP_AUTH_CODE_TTL_SECONDS,
  CollectorPatScopeSchema,
  GIT_COLLECTOR_PAT_SCOPE,
  GitCollectorPatTokenSchema,
  LOCAL_FILE_INGEST_SCOPE,
  type CollectorPatScope,
  type DesktopAuthAuthorizeInput,
  type DesktopAuthAuthorizeResult,
  type DesktopAuthTokenInput,
  type DesktopAuthTokenResult,
  type CreateGitCollectorPatInput,
  type GitCollectorPatSummary,
  type TenantContext,
} from '@zhizhi/contracts'
import { desktopAuthCodes, gitCollectorPats, users, withTenant, type DatabaseHandle } from '@zhizhi/db'
import { ZhizhiError } from '@zhizhi/errors'

const PAT_METADATA_COLUMNS = {
  id: gitCollectorPats.id,
  name: gitCollectorPats.name,
  scope: gitCollectorPats.scope,
  createdAt: gitCollectorPats.createdAt,
  expiresAt: gitCollectorPats.expiresAt,
  revokedAt: gitCollectorPats.revokedAt,
}

function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

function normalizeScope(scope: string): CollectorPatScope {
  switch (scope) {
    case COLLECTOR_PAT_SCOPE:
      return COLLECTOR_PAT_SCOPE
    case GIT_COLLECTOR_PAT_SCOPE:
      return GIT_COLLECTOR_PAT_SCOPE
    case LOCAL_FILE_INGEST_SCOPE:
      return LOCAL_FILE_INGEST_SCOPE
    default:
      throw new ZhizhiError({ code: 'INTERNAL_ERROR', message: 'Unknown collector token scope' })
  }
}

function toSummary(row: Pick<typeof gitCollectorPats.$inferSelect, keyof typeof PAT_METADATA_COLUMNS>): GitCollectorPatSummary {
  return {
    id: asBrand<PatId>(row.id),
    name: row.name,
    scope: normalizeScope(row.scope),
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
  }
}

export async function createGitCollectorPat(
  dbHandle: DatabaseHandle,
  tenant: TenantContext,
  input: CreateGitCollectorPatInput,
): Promise<{ pat: GitCollectorPatSummary; token: string }> {
  const token = `zzpat_${randomBytes(32).toString('base64url')}`
  const createdAt = new Date()
  const expiresAt = new Date(createdAt.getTime() + input.expiresInDays * 86_400_000)
  const id = mintPatId()
  const scope = CollectorPatScopeSchema.parse(input.scope ?? COLLECTOR_PAT_SCOPE)
  await withTenant(dbHandle, tenant, async (db) => {
    await db.insert(gitCollectorPats).values({
      id,
      userId: tenant.userId,
      name: input.name,
      tokenHash: hashToken(token),
      scope,
      createdAt,
      expiresAt,
    })
  })
  return { pat: toSummary({ id, name: input.name, scope, createdAt, expiresAt, revokedAt: null }), token }
}

export function listGitCollectorPats(dbHandle: DatabaseHandle, tenant: TenantContext): Promise<GitCollectorPatSummary[]> {
  return withTenant(dbHandle, tenant, async (db) => {
    const rows = await db.select(PAT_METADATA_COLUMNS).from(gitCollectorPats)
      .where(eq(gitCollectorPats.userId, tenant.userId))
      .orderBy(desc(gitCollectorPats.createdAt), desc(gitCollectorPats.id))
    return rows.map(toSummary)
  })
}

export async function revokeGitCollectorPat(dbHandle: DatabaseHandle, tenant: TenantContext, id: PatId): Promise<void> {
  await withTenant(dbHandle, tenant, async (db) => {
    const [revoked] = await db.update(gitCollectorPats)
      .set({ revokedAt: sql`coalesce(${gitCollectorPats.revokedAt}, now())` })
      .where(and(
        eq(gitCollectorPats.userId, tenant.userId),
        eq(gitCollectorPats.id, id),
      ))
      .returning()
    if (!revoked) throw new ZhizhiError({ code: 'NOT_FOUND', message: 'Collector token not found' })
  })
}

export async function authenticateCollectorPat(
  dbHandle: DatabaseHandle,
  authorization: string | undefined,
  scope: CollectorPatScope,
): Promise<TenantContext> {
  const token = GitCollectorPatTokenSchema.safeParse(authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : undefined)
  if (!token.success) throw invalidToken()

  // Authentication is the pre-tenant lookup; the unique hash selects exactly one token owner.
  const allowedScopes = scope === COLLECTOR_PAT_SCOPE ? [COLLECTOR_PAT_SCOPE] : [COLLECTOR_PAT_SCOPE, scope]
  const [row] = await dbHandle.db.select({ userId: gitCollectorPats.userId }).from(gitCollectorPats)
    .where(and(
      eq(gitCollectorPats.tokenHash, hashToken(token.data)),
      inArray(gitCollectorPats.scope, allowedScopes),
      isNull(gitCollectorPats.revokedAt),
      gt(gitCollectorPats.expiresAt, new Date()),
    )).limit(1)
  if (!row) throw invalidToken()
  return { userId: asBrand<UserId>(row.userId), role: 'user' }
}

export async function revokeCurrentCollectorPat(
  dbHandle: DatabaseHandle,
  authorization: string | undefined,
): Promise<void> {
  const token = GitCollectorPatTokenSchema.safeParse(authorization?.startsWith('Bearer ') ? authorization.slice(7).trim() : undefined)
  if (!token.success) throw invalidToken()
  const hash = hashToken(token.data)
  const [row] = await dbHandle.db.select({ id: gitCollectorPats.id, userId: gitCollectorPats.userId })
    .from(gitCollectorPats)
    .where(and(
      eq(gitCollectorPats.tokenHash, hash),
      isNull(gitCollectorPats.revokedAt),
      gt(gitCollectorPats.expiresAt, new Date()),
    ))
    .limit(1)
  if (!row) throw invalidToken()
  const tenant: TenantContext = { userId: asBrand<UserId>(row.userId), role: 'user' }
  await revokeGitCollectorPat(dbHandle, tenant, asBrand<PatId>(row.id))
}

export function authenticateGitCollectorPat(dbHandle: DatabaseHandle, authorization: string | undefined): Promise<TenantContext> {
  return authenticateCollectorPat(dbHandle, authorization, GIT_COLLECTOR_PAT_SCOPE)
}

function invalidToken(): ZhizhiError {
  return new ZhizhiError({ code: 'UNAUTHORIZED', message: 'Missing, invalid, expired or revoked collector token' })
}

function invalidDesktopAuthCode(): ZhizhiError {
  return new ZhizhiError({ code: 'UNAUTHORIZED', message: 'Missing, invalid, expired or already used desktop authorization code' })
}

/**
 * Issue a one-time code bound to the desktop session that produced the
 * challenge. The code alone cannot mint a token: exchange also requires the
 * verifier, which never leaves the desktop collector.
 */
export async function createDesktopAuthCode(
  dbHandle: DatabaseHandle,
  tenant: TenantContext,
  input: DesktopAuthAuthorizeInput,
): Promise<DesktopAuthAuthorizeResult> {
  const code = randomBytes(32).toString('base64url')
  const createdAt = new Date()
  const expiresAt = new Date(createdAt.getTime() + DESKTOP_AUTH_CODE_TTL_SECONDS * 1_000)
  await withTenant(dbHandle, tenant, async (db) => {
    await db.delete(desktopAuthCodes).where(and(
      eq(desktopAuthCodes.userId, tenant.userId),
      lt(desktopAuthCodes.expiresAt, createdAt),
    ))
    await db.insert(desktopAuthCodes).values({
      id: mintId('dac'),
      userId: tenant.userId,
      codeHash: hashToken(code),
      challenge: input.challenge,
      deviceName: input.deviceName,
      createdAt,
      expiresAt,
    })
  })
  return { code, expiresAt: expiresAt.toISOString() }
}

export async function exchangeDesktopAuthCode(
  dbHandle: DatabaseHandle,
  input: DesktopAuthTokenInput,
): Promise<DesktopAuthTokenResult> {
  const challenge = createHash('sha256').update(input.verifier).digest('base64url')
  // Pre-tenant lookup, like PAT authentication: the unique code hash selects
  // exactly one pending authorization, and the verifier proves the caller is
  // the desktop session that started it.
  const [row] = await dbHandle.db.select({
    id: desktopAuthCodes.id,
    userId: desktopAuthCodes.userId,
    challenge: desktopAuthCodes.challenge,
    deviceName: desktopAuthCodes.deviceName,
  }).from(desktopAuthCodes)
    .where(and(
      eq(desktopAuthCodes.codeHash, hashToken(input.code)),
      isNull(desktopAuthCodes.consumedAt),
      gt(desktopAuthCodes.expiresAt, new Date()),
    )).limit(1)
  if (!row) throw invalidDesktopAuthCode()
  const expected = Buffer.from(row.challenge)
  const actual = Buffer.from(challenge)
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    throw invalidDesktopAuthCode()
  }
  const tenant: TenantContext = { userId: asBrand<UserId>(row.userId), role: 'user' }
  const consumed = await withTenant(dbHandle, tenant, async (db) => {
    const updated = await db.update(desktopAuthCodes)
      .set({ consumedAt: new Date() })
      .where(and(
        eq(desktopAuthCodes.id, row.id),
        eq(desktopAuthCodes.userId, tenant.userId),
        isNull(desktopAuthCodes.consumedAt),
        gt(desktopAuthCodes.expiresAt, new Date()),
      ))
      .returning()
    return updated.length === 1
  })
  if (!consumed) throw invalidDesktopAuthCode()
  const [owner] = await dbHandle.db.select({ displayName: users.displayName }).from(users)
    .where(eq(users.id, tenant.userId)).limit(1)
  const { token } = await createGitCollectorPat(dbHandle, tenant, {
    name: `桌面采集器（${row.deviceName}）`.slice(0, 60),
    scope: COLLECTOR_PAT_SCOPE,
    expiresInDays: 90,
  })
  return { token, accountLabel: (owner?.displayName ?? '').slice(0, 60) }
}
