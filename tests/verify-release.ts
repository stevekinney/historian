import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

assert(process.env.ANTHROPIC_API_KEY, 'Run the release verification with the Anthropic API credential wrapper.')
const directory = mkdtempSync(join(tmpdir(), 'historian-release-'))
const receipt = join(directory, 'release.json')
const environment = {
  platform: process.platform + '/' + process.arch,
  bun: Bun.version,
  claude: Bun.spawnSync(['claude', '--version']).stdout.toString().trim(),
}
const steps: { command: string[]; exitCode: number | null; tookMs: number }[] = []
let artifactRevision: string | undefined
let candidateChecksums: string[] | undefined
function record() {
  writeFileSync(receipt, JSON.stringify({
    ...environment, artifactRevision, candidateChecksums, installScopes: ['project', 'user', 'local'],
    fixture: 'disposable local marketplace and synthetic capture corpus', steps,
  }, null, 2) + '\n')
}

const gates = [
  ['bun', 'run', 'typecheck'],
  ['bun', 'run', 'lint'],
  ['bun', 'run', 'build'],
  ['bun', 'run', 'build:release'],
  ['bun', 'run', 'verify:clean-install'],
  ['bun', 'run', 'build:native-release'],
  ['bun', 'run', 'verify:clean-native-install'],
  ['bun', 'test'],
  ['bun', 'run', 'verify:concurrency'],
  ...(process.platform === 'darwin' ? [['bun', 'run', 'verify:disk-capacity']] : []),
  ['bun', 'run', 'verify:capture-overhead'],
  ['claude', 'plugin', 'validate', '--strict', './plugin'],
  ['claude', 'plugin', 'test', './plugin'],
  ['bun', 'run', 'verify:skills'],
  ['bun', 'run', 'verify:browser-handoff'],
  ['bun', 'run', 'verify:offline-reader'],
  ['bun', 'run', 'evaluate:history'],
  ['bun', 'run', 'verify:process-retrospective'],
  ['bun', 'run', 'tests/verify-host-contract.ts'],
]
console.log('Release receipt: ' + receipt)
for (const command of gates) {
  const start = Date.now()
  const result = Bun.spawnSync(command, { stdout: 'inherit', stderr: 'inherit' })
  if (command.at(-1) === 'build' && result.exitCode === 0) {
    const hash = createHash('sha256')
    const files = [...new Bun.Glob('plugin/**/*').scanSync({ dot: true })].sort()
    for (const file of files) hash.update(file).update('\0').update(readFileSync(file))
    artifactRevision = hash.digest('hex')
  }
  if (command.at(-1) === 'build:release' && result.exitCode === 0) {
    candidateChecksums = readFileSync('release/node/SHA256SUMS', 'utf8').trim().split('\n')
  }
  if (command.at(-1) === 'build:native-release' && result.exitCode === 0) {
    candidateChecksums?.push(...readFileSync('release/SHA256SUMS', 'utf8').trim().split('\n'))
  }
  steps.push({ command, exitCode: result.exitCode, tookMs: Date.now() - start })
  record()
  assert.equal(result.exitCode, 0, command.join(' ') + ' failed. Receipt: ' + receipt)
}
console.log('Packaged release gates passed. Receipt: ' + receipt)
