import { GIT_SUMMARY_MAX_BRIEF_CHARS } from '@zhizhi/contracts'
import { clipText, isOid, nulRecords, previewError, textBlob, type GitRead } from './git.ts'
import { hasKnownBinaryExtension, includePath, isRegularMode } from './paths.ts'

const blobBytes = 64 * 1024
const topLevelLimit = 24
const headingLimit = 8
const dependencyLimit = 24
const plainName = /^[\p{L}\p{N}._ @+()-]{1,100}$/u
const npmName = /^(?:@[a-zA-Z0-9._-]+\/)?[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/

interface TreeEntry {
  mode: string
  oid: string
  name: string
}

function treeEntry(record: string): TreeEntry {
  const [, mode, oid, name] = record.match(/^(\d{6}) (?:blob|tree|commit) ([0-9a-f]+)\t([\s\S]+)$/) ?? []
  if (!mode || !oid || !name || !isOid(oid) || name.includes('/')) {
    throw previewError('Git returned unexpected project metadata.')
  }
  return { mode, oid, name }
}

async function smallText(read: GitRead, entry: TreeEntry): Promise<string | undefined> {
  const options = { failure: 'Could not read a project brief file from local Git objects.' }
  const size = (await read(['cat-file', '-s', entry.oid], options)).toString('utf8').trim()
  if (!/^\d+$/.test(size)) {
    throw previewError('Git returned an invalid project file size.')
  }
  if (Number(size) > blobBytes) {
    return undefined
  }
  return textBlob(await read(['cat-file', 'blob', entry.oid], { ...options, maxBuffer: blobBytes }))
}

function readmeHeadings(markdown: string): string[] {
  const headings: string[] = []
  let fence = ''
  for (const line of markdown.split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})(.*)$/)
    const opening = marker?.[1]
    if (opening) {
      if (!fence) {
        fence = opening
      } else if (opening.startsWith(fence) && !marker[2]?.trim()) {
        fence = ''
      }
      continue
    }
    if (fence) {
      continue
    }
    const title = line.match(/^ {0,3}#{1,6}[ \t]+(.+)$/)?.[1]?.replace(/[ \t]+#+[ \t]*$/, '').trim()
    if (title) {
      headings.push(clipText(title, 120))
      if (headings.length === headingLimit) {
        break
      }
    }
  }
  return headings
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function dependencyNames(json: string): string[] {
  let manifest: unknown
  try {
    manifest = JSON.parse(json)
  } catch (error) {
    if (error instanceof SyntaxError) {
      return [] // An invalid optional manifest contributes no names.
    }
    throw error
  }
  const names = new Set<string>()
  if (isObject(manifest)) {
    for (const field of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']) {
      const group = manifest[field]
      if (isObject(group)) {
        for (const name of Object.keys(group)) {
          if (name.length <= 100 && npmName.test(name)) {
            names.add(name)
          }
        }
      }
    }
  }
  return [...names].sort().slice(0, dependencyLimit)
}

export async function collectBrief(read: GitRead, to: string): Promise<string> {
  const tree = await read(['ls-tree', '-z', '--full-tree', to, '--'], {
    failure: 'Could not read the target project tree from local Git objects.',
  })
  const entries = nulRecords(tree).map(treeEntry).filter(entry => includePath(entry.name))
  const topLevel = entries
    .filter(({ name, mode }) => plainName.test(name) && (mode === '040000' || (isRegularMode(mode) && !hasKnownBinaryExtension(name))))
    .slice(0, topLevelLimit)
    .map(({ name, mode }) => mode === '040000' ? `${name}/` : name)
  const lines = topLevel.length > 0 ? [`Top level: ${topLevel.join(', ')}`] : []
  const readme = entries.find(entry => isRegularMode(entry.mode) && /^readme\.(?:md|markdown)$/i.test(entry.name))
  if (readme) {
    const headings = readmeHeadings((await smallText(read, readme)) ?? '')
    if (headings.length > 0) {
      lines.push('README headings:', ...headings.map(title => `- ${title}`))
    }
  }
  const manifest = entries.find(entry => isRegularMode(entry.mode) && entry.name === 'package.json')
  if (manifest) {
    const names = dependencyNames((await smallText(read, manifest)) ?? '')
    if (names.length > 0) {
      lines.push(`Dependency names: ${names.join(', ')}`)
    }
  }
  return clipText(lines.join('\n'), GIT_SUMMARY_MAX_BRIEF_CHARS)
}
