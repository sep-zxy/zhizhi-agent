import { execFile } from 'node:child_process'
import { ZhizhiError } from '@zhizhi/errors'

// Git understands this spelling on both POSIX and Git for Windows.
export const gitNull = '/dev/null'
const commandTimeoutMs = 10_000
const collectionTimeoutMs = 30_000
const metadataBytes = 1024 * 1024
const timeoutMessage = 'Git exceeded the time limit; choose a smaller range.'
// Do not inherit repository overrides, trace destinations, helpers, or credentials.
const gitEnv: NodeJS.ProcessEnv = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: gitNull,
  GIT_ATTR_NOSYSTEM: '1',
  GIT_GRAFT_FILE: gitNull,
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0',
}

interface ReadOptions {
  failure: string
  maxBuffer?: number
  overflow?: string
  input?: string
}

export type GitRead = (args: readonly string[], options: ReadOptions) => Promise<Buffer>

export function previewError(message: string): ZhizhiError {
  return new ZhizhiError({ code: 'VALIDATION_FAILED', message })
}

export function gitReader(repo: string): GitRead {
  const deadline = performance.now() + collectionTimeoutMs
  return (args, options) => new Promise<Buffer>((resolve, reject) => {
    const timeout = Math.floor(Math.min(commandTimeoutMs, deadline - performance.now()))
    if (timeout <= 0) {
      reject(previewError(timeoutMessage))
      return
    }
    const child = execFile('git', [
      '--no-pager', '--no-optional-locks', '--no-replace-objects',
      '-c', 'core.fsmonitor=false',
      '-c', 'core.commitGraph=false',
      '-c', 'core.quotePath=true',
      '-c', 'core.warnAmbiguousRefs=true',
      '-c', `core.attributesFile=${gitNull}`,
      '-c', 'advice.graftFileDeprecated=false',
      '-c', `diff.orderFile=${gitNull}`,
      '-c', 'diff.suppressBlankEmpty=false',
      '-C', repo,
      ...args,
    ], {
      env: gitEnv,
      shell: false,
      windowsHide: true,
      encoding: 'buffer',
      timeout,
      killSignal: 'SIGKILL',
      maxBuffer: options.maxBuffer ?? metadataBytes,
    }, (error, stdout, stderr) => {
      // Fail closed on warnings (for example, ambiguous refs or missing objects). Do not
      // forward errors, which can include command arguments, local paths, or config values.
      if (error?.code === 'ENOENT') {
        reject(previewError('Git must be installed and available on PATH.'))
      } else if (error?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
        reject(previewError(options.overflow ?? 'Git output exceeded the read limit; choose a smaller range.'))
      } else if (error?.killed) {
        reject(previewError(timeoutMessage))
      } else if (error || stderr.length > 0) {
        reject(previewError(options.failure))
      } else {
        resolve(stdout)
      }
    })
    child.stdin?.on('error', () => reject(previewError(options.failure)))
    child.stdin?.end(options.input)
  })
}

export function isOid(value: string): boolean {
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value)
}

export function nulRecords(output: Buffer): string[] {
  if (output.length === 0) {
    return []
  }
  if (output.at(-1) !== 0) {
    throw previewError('Git returned incomplete metadata.')
  }
  return output.subarray(0, -1).toString('utf8').split('\0')
}

// Limits are in UTF-16 code units to match the shared schema.
export function clipText(text: string, length: number): string {
  const clipped = text.slice(0, length)
  const last = clipped.charCodeAt(clipped.length - 1)
  return last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped
}

const utf8 = new TextDecoder('utf-8', { fatal: true })

export function textBlob(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) {
    return undefined
  }
  try {
    const text = utf8.decode(bytes)
    // Reject binary controls, but allow tabs, common line endings, and form feeds in text.
    return /[\u0001-\u0008\u000e-\u001f\u007f]/.test(text) ? undefined : text
  } catch (error) {
    if (!(error instanceof TypeError)) {
      throw error
    }
    return undefined
  }
}
