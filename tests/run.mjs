import {spawnSync} from 'node:child_process'
import {mkdtempSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'

const dir = mkdtempSync(join(process.env.SWARM_TEST_DIR || tmpdir(), 'swarm-'))
console.log('Isolated test files:', dir)
const suites = process.argv.includes('--ui')
  ? ['panel.cjs', 'scale.cjs']
  : ['plugin.mjs', 'edges.mjs', 'recovery.mjs', 'unattended.mjs', 'regressions.mjs', 'files.mjs']
for (const file of suites) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, file)], {
    stdio: 'inherit', env: {...process.env, SWARM_TEST_DIR: dir, SWARM_TEST_OWNER:String(process.pid)}
  })
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
}
