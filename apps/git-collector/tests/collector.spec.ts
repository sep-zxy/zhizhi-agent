import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { onTestFinished, test } from 'vitest'
import {
  GIT_SUMMARY_MAX_BODY_BYTES,
  GIT_SUMMARY_MAX_COMMITS,
  GIT_SUMMARY_MAX_DIFF_CHARS,
  GIT_SUMMARY_MAX_MESSAGE_CHARS,
  GitSummaryIngestPayloadSchema,
} from '@zhizhi/contracts'
import { collectPreview } from '../src/collect.ts'

const fixtureEnv = {
  PATH: process.env.PATH,
  SystemRoot: process.env.SystemRoot,
  LC_ALL: 'C',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ATTR_NOSYSTEM: '1',
  GIT_NO_LAZY_FETCH: '1',
  GIT_ALLOW_PROTOCOL: '',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
}

function fixture(format = 'sha1') {
  const repo = mkdtempSync(join(tmpdir(), 'synthetic git collector '))
  onTestFinished(() => rmSync(repo, { recursive: true, force: true }))
  function git(args: string[], input?: string): string {
    return execFileSync('git', ['-C', repo, ...args], {
      env: fixtureEnv,
      input,
      shell: false,
      windowsHide: true,
      timeout: 5000,
      maxBuffer: 512 * 1024,
      encoding: 'utf8',
      stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    }).trim()
  }
  function put(name: string, content: string | Buffer): void {
    const path = join(repo, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  function commit(message: string): string {
    git(['add', '-A'])
    git(['commit', '--quiet', '--no-gpg-sign', '--allow-empty', '-m', message])
    return git(['rev-parse', 'HEAD'])
  }
  git(['init', '--quiet', '--template=', `--object-format=${format}`, '--initial-branch=main'])
  git(['config', 'user.name', 'Synthetic Author'])
  git(['config', 'user.email', 'fixture-author@example.invalid'])
  git(['config', 'core.autocrlf', 'false'])
  return { repo, git, put, commit }
}

function decodePreview(json: string) {
  const data: unknown = JSON.parse(json)
  return GitSummaryIngestPayloadSchema.parse(data)
}

test('matches the shared desktop migration fixture', async () => {
  const { repo, put, commit } = fixture()
  put('README.md', '# Fixture project\n\nFixture README body\n')
  put('src/main.txt', 'first line\n')
  const from = commit('base')
  put('src/main.txt', 'second line\n')
  put('dist/not-in-preview.txt', 'synthetic build\n')
  const to = commit('Set value\n\nA synthetic note.')
  const golden = readFileSync(new URL('../../collector-desktop/core/tests/fixtures/git-preview.json', import.meta.url), 'utf8')
  assert.deepEqual(decodePreview(await collectPreview({ repo, from, to, label: 'Fixture alias' })), decodePreview(golden))
})

test('previews only the filtered net diff and bounded metadata at the selected commits', async () => {
  const { repo, git, put, commit } = fixture()
  put('README.md', '# Synthetic project\n\nTHIS IS DOCUMENT BODY\n```sh\n# not a heading\n```\n## Architecture ###\n')
  put('package.json', JSON.stringify({
    scripts: { preview: 'SCRIPT BODY NOT FOR THE BRIEF' },
    dependencies: { '@fixture/dep': 'DEPENDENCY VALUE NOT FOR THE BRIEF' },
    devDependencies: { 'fixture-tool': '^1.0.0' },
  }))
  put('.gitattributes', 'attr.txt -diff\nmode-only.txt -diff\nsrc/** diff=fixture\nlate-binary.txt diff\n')
  put('src/app.ts', 'const value = "start"\n')
  put('attr.txt', 'excluded by attribute\n')
  put('mode-only.txt', '')
  put('swap [literal].txt', 'old regular file\n')
  put('delete-me.ts', 'plain file moved into a filtered path\n')
  const from = commit('base message not included')
  git(['tag', '-a', 'base', '-m', 'tag annotation not included'])
  put('src/app.ts', 'const value = "INTERMEDIATE ONLY"\n')
  commit('Intermediate commit\n\nSynthetic body')
  const bidi = String.fromCodePoint(0x202e)
  const escape = String.fromCodePoint(0x1b)
  put('src/app.ts', `const value = "<review>&${bidi}"\n`)
  put('app/.env.local', 'fake dotenv content\n')
  put('app/node_modules/vendor.ts', 'synthetic package\n')
  put('dist/bundle.js', 'synthetic build\n')
  put('pnpm-lock.yaml', 'synthetic lockfile\n')
  put('.npmrc', 'synthetic config\n')
  put('nested/service-account.json', 'synthetic sensitive filename\n')
  put('late-binary.txt', Buffer.concat([Buffer.alloc(9_000, 65), Buffer.from([0])]))
  put('other-binary', Buffer.from([0xff, 0xfe]))
  put('attr.txt', 'new text still excluded by base attribute\n')
  put('.gitattributes', 'mode-only.txt -diff\nsrc/** diff=fixture\nlate-binary.txt diff\n')
  rmSync(join(repo, 'swap [literal].txt'))
  put('swap [literal].txt/ok.ts', 'independent regular file\n')
  put('swap [literal].txt/id_rsa', 'must not leak through ancestor pathspec\n')
  rmSync(join(repo, 'delete-me.ts'))
  put('nested/.env', 'plain file moved into a filtered path\n')
  git(['add', '-A'])
  git(['update-index', '--chmod=+x', 'mode-only.txt'])
  const symlinkBlob = git(['hash-object', '-w', '--stdin'], 'synthetic-link-target\n')
  git(['update-index', '--add', '--cacheinfo', `120000,${symlinkBlob},fake-symlink`])
  git(['update-index', '--add', '--cacheinfo', `160000,${from},fake-submodule`])
  const title = `Final "quoted" ${escape}[31m `.padEnd(GIT_SUMMARY_MAX_MESSAGE_CHARS - 1, 'x')
  git(['commit', '--quiet', '--no-gpg-sign', '-m', title + String.fromCodePoint(0x1f600)])
  const to = git(['rev-parse', 'HEAD'])
  git(['config', 'diff.external', 'synthetic-helper-that-does-not-exist'])
  git(['config', 'diff.fixture.textconv', 'synthetic-helper-that-does-not-exist'])
  git(['config', 'diff.renames', 'true'])
  git(['config', 'log.showSignature', 'true'])
  git(['config', 'diff.orderFile', join(repo, 'synthetic no such file')])

  put('README.md', '# Uncommitted heading\n')
  put('package.json', '{"dependencies":{"local-only":"1"}}')
  put('src/app.ts', 'not an endpoint\n')
  const raw = await collectPreview({ repo, from: 'base', to: 'HEAD', label: 'Synthetic alias' })
  const payload = decodePreview(raw)
  assert.equal(payload.repoLabel, 'Synthetic alias')
  assert.equal(payload.commitRange, `${from}..${to}`)
  assert.equal(payload.commitMessages.length, 2)
  assert.equal(payload.commitMessages[1], 'Intermediate commit\n\nSynthetic body')
  assert.equal(payload.commitMessages[0], title)
  assert.ok(!raw.includes(escape) && !raw.includes(bidi) && !raw.includes('<review>'))
  assert.ok(raw.includes('\\u001b') && raw.includes('\\u202e') && raw.includes('\\u003creview\\u003e\\u0026'))
  assert.ok(!raw.includes(repo) && !raw.includes('fixture-author@example.invalid'))
  assert.ok(Buffer.byteLength(raw) <= GIT_SUMMARY_MAX_BODY_BYTES)
  assert.match(payload.filteredDiff, /diff --git a\/src\/app\.ts b\/src\/app\.ts/)
  assert.match(payload.filteredDiff, /\+const value = "<review>&/)
  assert.match(payload.filteredDiff, /-old regular file/)
  assert.match(payload.filteredDiff, /\+independent regular file/)
  assert.match(payload.filteredDiff, /-plain file moved into a filtered path/)
  for (const omitted of [
    '.env', 'node_modules', 'dist/', 'pnpm-lock', '.npmrc', 'service-account', 'binary', 'attr.txt',
    'mode-only.txt', 'id_rsa', 'fake-symlink', 'fake-submodule', 'INTERMEDIATE ONLY', 'not an endpoint', 'rename from',
  ]) {
    assert.ok(!payload.filteredDiff.includes(omitted), `Unexpected diff entry: ${omitted}`)
  }
  for (const expected of ['src/', 'Synthetic project', 'Architecture', '@fixture/dep', 'fixture-tool']) {
    assert.ok(payload.projectBrief.includes(expected), `Missing brief entry: ${expected}`)
  }
  assert.doesNotMatch(payload.projectBrief, /DOCUMENT BODY|not a heading|SCRIPT BODY|DEPENDENCY VALUE|Uncommitted|local-only/)
  assert.doesNotMatch(payload.projectBrief, /\.npmrc|pnpm-lock|fake-symlink|fake-submodule|dist\//)
})

test('rejects non-commit, ambiguous, equal, and non-ancestor revisions', async () => {
  const { repo, git, put, commit } = fixture()
  const base = commit('base')
  put('change.txt', 'main branch\n')
  const head = commit('main')
  const blob = git(['rev-parse', 'HEAD:change.txt'])
  git(['branch', 'ambiguous', head])
  git(['tag', 'ambiguous', base])
  git(['switch', '--quiet', '-c', 'side', base])
  put('side.txt', 'side branch\n')
  const side = commit('side')
  for (const from of [blob, 'ambiguous', 'missing', '--help', `${head}:change.txt`, `${base}..${head}`]) {
    await assert.rejects(collectPreview({ repo, from, to: head }), /single existing commit/)
  }
  await assert.rejects(collectPreview({ repo, from: base, to: base }), /two different commits/)
  await assert.rejects(collectPreview({ repo, from: head, to: side }), /ancestor/)
  await assert.rejects(collectPreview({ repo, from: head, to: base }), /ancestor/)
})

test('targets full SHA-256 IDs and preserves empty commit messages', async () => {
  const { repo, git, put, commit } = fixture('sha256')
  const from = commit('base')
  put('source.txt', 'change\n')
  git(['add', '-A'])
  git(['commit', '--quiet', '--no-gpg-sign', '--allow-empty-message', '-m', ''])
  const to = git(['rev-parse', 'HEAD'])
  const preview = decodePreview(await collectPreview({ repo, from: 'HEAD~1', to: to.slice(0, 12) }))
  assert.equal(preview.repoLabel, basename(repo))
  assert.match(preview.commitRange, /^[a-f0-9]{64}\.\.[a-f0-9]{64}$/)
  assert.equal(preview.commitRange, `${from}..${to}`)
  assert.deepEqual(preview.commitMessages, [''])
})

test('rejects shallow ranges and reports missing promised objects without changing the repository', async () => {
  const { repo, git, put, commit } = fixture()
  const from = commit('base')
  put('source.txt', 'only in the selected commit\n')
  const to = commit('target')
  const shallowFile = join(repo, '.git', 'shallow')
  writeFileSync(shallowFile, `${to}\n`)
  await assert.rejects(collectPreview({ repo, from, to }), /Shallow history/)
  rmSync(shallowFile)
  git(['config', 'remote.fixture.promisor', 'true'])
  git(['config', 'remote.fixture.url', join(repo, 'nonexistent-local-remote')])
  git(['config', 'remote.fixture.partialclonefilter', 'blob:none'])
  const blob = git(['rev-parse', 'HEAD:source.txt'])
  const loose = join(repo, '.git', 'objects', blob.slice(0, 2), blob.slice(2))
  rmSync(loose)
  await assert.rejects(collectPreview({ repo, from, to }), /local diff blobs/)
  assert.equal(existsSync(loose), false)
  assert.equal(existsSync(join(repo, '.git', 'FETCH_HEAD')), false)
})

test('accepts the commit limit and rejects an extra commit', { timeout: 30_000 }, async () => {
  const { repo, git, put, commit } = fixture()
  const from = commit('base')
  put('source.txt', 'one net change\n')
  const first = commit('first')
  const tree = git(['rev-parse', 'HEAD^{tree}'])
  let to = first
  for (let i = 1; i < GIT_SUMMARY_MAX_COMMITS; i++) {
    to = git(['commit-tree', tree, '-p', to, '-m', `synthetic commit ${i}`])
  }
  const payload = decodePreview(await collectPreview({ repo, from, to }))
  assert.equal(payload.commitMessages.length, GIT_SUMMARY_MAX_COMMITS)
  const excessive = git(['commit-tree', tree, '-p', to, '-m', 'overflow'])
  await assert.rejects(collectPreview({ repo, from, to: excessive }), /exceeds .* commits/)
})

test('rejects empty filtered patches, oversized diffs, and oversized serialized JSON', async () => {
  const { repo, put, commit } = fixture()
  const from = commit('base')
  put('.env', 'synthetic excluded content\n')
  const excluded = commit('excluded only')
  await assert.rejects(collectPreview({ repo, from, to: excluded }), /No reviewable text changes/)
  put('large.txt', `${'x'.repeat(GIT_SUMMARY_MAX_DIFF_CHARS)}\n`)
  const large = commit('large')
  await assert.rejects(collectPreview({ repo, from: excluded, to: large }), /filtered diff is too large/)
  put('expands-in-json.txt', `${'<'.repeat(50_000)}\n`)
  const escaped = commit('escaping adds bytes')
  await assert.rejects(collectPreview({ repo, from: large, to: escaped }), /JSON preview exceeds the byte limit/)
})

test('CLI writes only JSON on stdout and sends invalid option errors to stderr', () => {
  const { repo, put, commit } = fixture()
  const from = commit('base')
  put('source.txt', 'selected change\n')
  const to = commit('target')
  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
  function run(extra: string[]) {
    return spawnSync(process.execPath, [cli, '--repo', basename(repo), '--from', from, '--to', to, ...extra], {
      env: { ...fixtureEnv, INIT_CWD: dirname(repo), GIT_DIR: join(repo, 'not-the-repository') },
      shell: false,
      timeout: 10_000,
      maxBuffer: 512 * 1024,
      encoding: 'utf8',
    })
  }
  const success = run(['--label', 'Synthetic alias'])
  assert.equal(success.status, 0, success.stderr)
  assert.equal(success.stderr, '')
  assert.equal(decodePreview(success.stdout).repoLabel, 'Synthetic alias')
  for (const args of [['--server', 'not-a-server'], ['--to', from], ['--label', repo]]) {
    const failure = run(args)
    assert.equal(failure.status, 1)
    assert.equal(failure.stdout, '')
    assert.ok(failure.stderr && !failure.stderr.includes(repo))
  }
})
