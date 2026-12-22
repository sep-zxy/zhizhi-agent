import { isZhizhiError } from '@zhizhi/errors'
import { collectPreview, type CollectOptions } from './collect.ts'
import { previewError } from './git.ts'

const usage = 'Usage: pnpm --silent --filter @zhizhi/git-collector run collect --repo <path> --from <rev> --to <rev> [--label <alias>]'

function parseArgs(args: string[]): CollectOptions {
  const values = new Map<string, string>()
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i]
    const value = args[i + 1]
    if (flag !== '--repo' && flag !== '--from' && flag !== '--to' && flag !== '--label') {
      throw previewError(usage)
    }
    if (!value?.trim() || value.startsWith('--') || values.has(flag)) {
      throw previewError(usage)
    }
    values.set(flag, value)
  }
  const repo = values.get('--repo')
  const from = values.get('--from')
  const to = values.get('--to')
  const label = values.get('--label')
  if (!repo || !from || !to) {
    throw previewError(usage)
  }
  return label === undefined ? { repo, from, to } : { repo, from, to, label }
}

try {
  const options = parseArgs(process.argv.slice(2))
  // pnpm launches the script from the package directory, not the caller's directory.
  const preview = await collectPreview(options, process.env.INIT_CWD || process.cwd())
  process.stdout.write(preview)
} catch (error) {
  process.stderr.write(`${isZhizhiError(error) ? error.message : 'Could not generate the local Git preview.'}\n`)
  process.exitCode = 1
}
