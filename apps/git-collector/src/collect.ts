import { lstat } from 'node:fs/promises'
import { basename, join, resolve, win32 } from 'node:path'
import {
  GIT_SUMMARY_MAX_BODY_BYTES,
  GIT_SUMMARY_MAX_COMMITS,
  GIT_SUMMARY_MAX_MESSAGE_CHARS,
  GitSummaryIngestPayloadSchema,
  type GitSummaryIngestPayload,
} from '@zhizhi/contracts'
import { collectBrief } from './brief.ts'
import { collectDiff } from './diff.ts'
import { clipText, gitReader, isOid, nulRecords, previewError, type GitRead } from './git.ts'

export interface CollectOptions {
  repo: string
  from: string
  to: string
  label?: string
}

const repoRootError = 'Use --repo to select a local repository root, worktree root, or bare repository.'

async function openRepository(path: string, cwd: string): Promise<{ repo: string; read: GitRead }> {
  if (!path.trim() || path.includes('\0') || /^(?:[/\\]{2}|[a-z][a-z0-9+.-]*:\/\/)/i.test(path)) {
    throw previewError(repoRootError)
  }
  const repo = resolve(cwd, path)
  if (process.platform === 'win32' && win32.parse(repo).root.startsWith('\\\\')) {
    throw previewError(repoRootError)
  }
  const gitEntry = await lstat(join(repo, '.git')).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return undefined
    }
    throw previewError(repoRootError)
  })
  if (gitEntry) {
    if (!gitEntry.isDirectory() && !gitEntry.isFile()) {
      throw previewError(repoRootError)
    }
  } else {
    const head = await lstat(join(repo, 'HEAD')).catch(() => {
      throw previewError(repoRootError)
    })
    if (!head.isFile()) {
      throw previewError(repoRootError)
    }
  }
  const read = gitReader(repo)
  const info = await read(['rev-parse', '--show-prefix', '--is-bare-repository', '--is-shallow-repository', '--show-object-format'], {
    failure: repoRootError,
  })
  const [prefix, bare, shallow, format] = info.toString('utf8').split('\n')
  if (prefix !== '' || bare !== (gitEntry ? 'false' : 'true') || (format !== 'sha1' && format !== 'sha256')) {
    throw previewError(repoRootError)
  }
  if (shallow !== 'false') {
    throw previewError('Shallow history cannot establish a complete range; use a local repository with complete history.')
  }
  return { repo, read }
}

async function resolveCommit(read: GitRead, name: 'from' | 'to', revision: string): Promise<string> {
  const failure = `--${name} must resolve unambiguously to a single existing commit.`
  // Reject index/tree paths, sets, and upstream or previous-branch lookups: this is a commit selector.
  if (!revision || revision.length > 1024 || revision.startsWith('-') || revision.includes('..')
    || /[:\p{Cc}]/u.test(revision) || /@\{(?:push|u|upstream|-[0-9]+)\}/i.test(revision)) {
    throw previewError(failure)
  }
  const oid = (await read(['rev-parse', '--verify', '--end-of-options', `${revision}^{commit}`], {
    failure,
    maxBuffer: 4096,
  })).toString('utf8').trim()
  if (!isOid(oid)) {
    throw previewError(failure)
  }
  return oid
}

async function collectMessages(read: GitRead, from: string, to: string): Promise<string[]> {
  // Resolve the set first to reject overflow and to keep malformed message bytes from affecting the count.
  const range = `${from}..${to}`
  const revisions = await read(['rev-list', '--topo-order', `--max-count=${GIT_SUMMARY_MAX_COMMITS + 1}`, range, '--'], {
    failure: 'Could not read complete local history for the selected range.',
  })
  const commits = revisions.toString('utf8').trim().split('\n')
  if (commits.length > GIT_SUMMARY_MAX_COMMITS) {
    throw previewError(`The range exceeds ${GIT_SUMMARY_MAX_COMMITS} commits; choose a smaller range.`)
  }
  if (!commits.every(isOid)) {
    throw previewError('Git returned an invalid or empty commit range.')
  }
  const output = await read([
    'log', '--no-walk=unsorted', '--no-show-signature', '--no-notes', '--no-decorate', '--no-patch',
    '--no-use-mailmap', '--no-follow', '--encoding=UTF-8', '-z', '--format=tformat:%B', ...commits, '--',
  ], {
    failure: 'Could not read the selected commit messages.',
  })
  const messages = nulRecords(output)
  if (messages.length !== commits.length) {
    throw previewError('Git returned incomplete commit messages.')
  }
  return messages.map(message => clipText(message.trim(), GIT_SUMMARY_MAX_MESSAGE_CHARS))
}

export async function collectPreview(options: CollectOptions, cwd = process.cwd()): Promise<string> {
  const { repo, read } = await openRepository(options.repo, cwd)
  const repoLabel = options.label?.trim() ?? basename(repo)
  if (!repoLabel || repoLabel.length > 120 || /[/\\:\p{Cc}\p{Cf}]/u.test(repoLabel)) {
    throw previewError('Use --label with a plain alias of 1 to 120 characters, not a path or URL.')
  }
  const from = await resolveCommit(read, 'from', options.from)
  const to = await resolveCommit(read, 'to', options.to)
  if (from === to || from.length !== to.length) {
    throw previewError('Use two different commits in the same repository for --from and --to.')
  }
  await read(['merge-base', '--is-ancestor', from, to], {
    failure: '--from must be an ancestor of --to in the available local history.',
  })
  const payload: GitSummaryIngestPayload = {
    repoLabel,
    commitRange: `${from}..${to}`,
    commitMessages: await collectMessages(read, from, to),
    filteredDiff: await collectDiff(read, from, to),
    projectBrief: await collectBrief(read, to),
  }
  const validated = GitSummaryIngestPayloadSchema.safeParse(payload)
  if (!validated.success) {
    throw previewError('The filtered preview does not satisfy the shared payload contract.')
  }
  // JSON.stringify already escapes ASCII C0 controls. Also escape terminal/Unicode format controls
  // and HTML delimiters so the serialized preview is safe to look at as plain text.
  const unsafeDisplay = /[<>&\x7f-\x9f\p{Cf}\p{Zl}\p{Zp}]/gu
  const json = JSON.stringify(validated.data, null, 2).replace(unsafeDisplay, (value) => {
    return value.split('').map(unit => `\\u${unit.charCodeAt(0).toString(16).padStart(4, '0')}`).join('')
  })
  const preview = `${json}\n`
  if (Buffer.byteLength(preview) > GIT_SUMMARY_MAX_BODY_BYTES) {
    throw previewError('The JSON preview exceeds the byte limit; choose a smaller range.')
  }
  return preview
}
