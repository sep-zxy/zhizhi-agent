import { GIT_SUMMARY_MAX_BODY_BYTES, GIT_SUMMARY_MAX_DIFF_CHARS } from '@zhizhi/contracts'
import { gitNull, isOid, nulRecords, previewError, textBlob, type GitRead } from './git.ts'
import { hasKnownBinaryExtension, includePath, isRegularMode } from './paths.ts'

const diffLimit = 'The filtered diff is too large; choose a smaller range.'
const blobScanLimit = 8 * 1024 * 1024
const pathspecBatchLimit = 8_000 // UTF-8 bytes, leaving room for Windows command-line quoting.

interface Change {
  path: string
  blobs: string[]
  deleted: boolean
}

function regularChanges(records: string[]): Change[] {
  const changes: Change[] = []
  for (let i = 0; i < records.length; i += 2) {
    const header = records[i]
    const path = records[i + 1]
    const fields = header?.match(/^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [ADMT]$/)
    const [, oldMode, newMode, oldOid, newOid] = fields ?? []
    if (!path || !oldMode || !newMode || !oldOid || !newOid || !isOid(oldOid) || !isOid(newOid)) {
      throw previewError('Git returned unexpected diff metadata.')
    }
    if (!includePath(path) || hasKnownBinaryExtension(path)) {
      continue
    }
    if ([oldMode, newMode].every(mode => mode === '000000' || isRegularMode(mode))) {
      changes.push({ path, blobs: [oldOid, newOid].filter(oid => !/^0+$/.test(oid)), deleted: newMode === '000000' })
    }
  }
  return changes
}

async function localTextBlobs(read: GitRead, changes: Change[]): Promise<Set<string>> {
  const oids = [...new Set(changes.flatMap(change => change.blobs))]
  const textOids = new Set<string>()
  if (oids.length === 0) {
    return textOids
  }
  const options = {
    failure: 'Could not inspect local diff blobs; all required objects must be present locally.',
    input: `${oids.join('\n')}\n`,
  }
  const info = await read(['cat-file', '--batch-check'], options)
  const lines = info.toString('utf8').split('\n')
  if (lines.pop() !== '' || lines.length !== oids.length) {
    throw previewError(options.failure)
  }
  let budget = 0
  const objects = lines.map((line, i) => {
    const [oid, kind, size] = line.split(' ')
    if (!oid || oid !== oids[i] || kind !== 'blob' || size === undefined || !/^\d+$/.test(size)) {
      throw previewError(options.failure)
    }
    budget += line.length + 2 + Number(size)
    if (budget > blobScanLimit) {
      throw previewError('The changed files exceed the local text scan limit; choose a smaller range.')
    }
    return { oid, header: `${line}\n`, size: Number(size) }
  })

  // Git's binary heuristic only samples the start of a blob; check the full content before any patch.
  const data = await read(['cat-file', '--batch'], { ...options, maxBuffer: budget })
  let offset = 0
  for (const object of objects) {
    const start = offset + object.header.length
    const end = start + object.size
    if (data.toString('utf8', offset, start) !== object.header || data[end] !== 10) {
      throw previewError(options.failure)
    }
    if (textBlob(data.subarray(start, end)) !== undefined) {
      textOids.add(object.oid)
    }
    offset = end + 1
  }
  if (offset !== data.length) {
    throw previewError(options.failure)
  }
  return textOids
}

function pathspecBatches(changes: Change[]): string[][] {
  const batches: string[][] = []
  // A literal file path can also select children across a file/directory transition. Exclude
  // descendants, and batch deletions separately so those exclusions never hide eligible changes.
  for (const deleted of [true, false]) {
    let paths: string[] = []
    let bytes = 0
    for (const change of changes) {
      if (change.deleted !== deleted) {
        continue
      }
      const size = 2 * Buffer.byteLength(change.path) + 48
      if (size > pathspecBatchLimit) {
        throw previewError('A changed path is too long to preview safely.')
      }
      if (bytes + size > pathspecBatchLimit) {
        batches.push(paths)
        paths = []
        bytes = 0
      }
      paths.push(change.path)
      bytes += size
    }
    if (paths.length > 0) {
      batches.push(paths)
    }
  }
  return batches
}

function exactPathspecs(paths: string[]): string[] {
  return paths.flatMap(path => [`:(top,literal)${path}`, `:(top,exclude,literal)${path}/`])
}

const treeDiff = [
  'diff-tree', '-r', '--no-commit-id', '--no-renames', '--no-relative',
  '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--submodule=short', `-O${gitNull}`,
]
const diffOptions = {
  failure: 'Could not compare the selected commits using local Git objects (Git 2.45 or later is recommended).',
  overflow: diffLimit,
}

async function gitTextPaths(read: GitRead, at: string, range: string[], paths: string[]): Promise<string[]> {
  // Honor binary diff attributes even for UTF-8 files and mode-only changes.
  const stats = await read([`--attr-source=${at}`, ...treeDiff, '--numstat', '-z', ...range, ...exactPathspecs(paths)], diffOptions)
  const remaining = new Set(paths)
  const textPaths: string[] = []
  for (const record of nulRecords(stats)) {
    const [, added, removed, path] = record.match(/^(\d+|-)\t(\d+|-)\t([\s\S]+)$/) ?? []
    if (!path || !remaining.delete(path)) {
      throw previewError('Git returned unexpected diff paths.')
    }
    if (added !== '-' && removed !== '-') {
      textPaths.push(path)
    }
  }
  if (remaining.size !== 0) {
    throw previewError('Git returned incomplete diff paths.')
  }
  return textPaths
}

export async function collectDiff(read: GitRead, from: string, to: string): Promise<string> {
  const range = [from, to, '--']
  const raw = await read([...treeDiff, '--raw', '-z', '--no-abbrev', ...range], diffOptions)
  const changes = regularChanges(nulRecords(raw))
  const textOids = await localTextBlobs(read, changes)
  const candidates = changes.filter(change => change.blobs.every(oid => textOids.has(oid)))

  let filteredDiff = ''
  let remainingBytes = GIT_SUMMARY_MAX_BODY_BYTES
  for (const batch of pathspecBatches(candidates)) {
    const baseText = await gitTextPaths(read, from, range, batch)
    const paths = baseText.length === 0 ? [] : await gitTextPaths(read, to, range, baseText)
    if (paths.length === 0) {
      continue
    }
    const patch = await read([
      `--attr-source=${to}`, ...treeDiff, '--patch', '--no-color', '--src-prefix=a/', '--dst-prefix=b/',
      '--diff-algorithm=myers', '--unified=3', '--inter-hunk-context=0', '--no-indent-heuristic',
      ...range, ...exactPathspecs(paths),
    ], { ...diffOptions, maxBuffer: remainingBytes })
    filteredDiff += patch.toString('utf8')
    remainingBytes -= patch.length
    if (remainingBytes <= 0 || filteredDiff.length > GIT_SUMMARY_MAX_DIFF_CHARS) {
      throw previewError(diffLimit)
    }
  }
  if (!filteredDiff) {
    throw previewError('No reviewable text changes remain after filtering.')
  }
  return filteredDiff
}
