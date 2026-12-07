import assert from 'node:assert/strict'
import { z } from 'zod'

const result = Bun.spawnSync(['claude', 'plugin', 'validate', '--strict', '--json', './plugin'], {
  stdout: 'pipe', stderr: 'inherit',
})
assert.equal(result.exitCode, 0, result.stdout.toString())
const contract = z.object({ success: z.literal(true), provides: z.object({ skills: z.array(z.string()) }) })
const skills = contract.parse(JSON.parse(result.stdout.toString())).provides.skills
assert.deepEqual(skills.sort(), ['historian:build-guide', 'historian:decision-map', 'historian:obstacle-review', 'historian:process-retrospective', 'historian:record-history', 'historian:retrospective', 'historian:timeline'])
console.log('Claude Code discovers the Historian artifact, recording, and process review skills')
