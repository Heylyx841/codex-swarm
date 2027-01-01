import assert from 'node:assert/strict'
import {readFileSync, mkdtempSync, cpSync} from 'node:fs'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'

const root = join(import.meta.dirname, '..')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const marketplace = json(join(root, '.agents/plugins/marketplace.json'))
const [entry] = marketplace.plugins
const plugin = join(root, entry.source.path)
const manifest = json(join(plugin, '.codex-plugin/plugin.json'))
assert.equal(manifest.name, entry.name)
assert.equal(manifest.version, json(join(root, 'package.json')).version)
assert.match(readFileSync(join(plugin, manifest.skills, 'swarm/SKILL.md'), 'utf8'), /^name: swarm$/m)
const server = json(join(plugin, manifest.mcpServers)).mcpServers['swarm-local']
assert.equal(server.command, 'node')
const cwd = mkdtempSync(join(process.env.SWARM_TEST_DIR, 'plugin-'))
const requests = ['initialize', 'tools/list', 'resources/read'].map((method, id) =>
  JSON.stringify({jsonrpc:'2.0', id, method, params:{uri:'ui://swarm/panel.html'}}))
// Some hosts pass the variable literally. Exercise the installed cache layout too.
const home = join(cwd, 'custom home')
cpSync(plugin, join(home, 'plugins', 'cache', marketplace.name, entry.name, manifest.version), {recursive:true})
for (const args of [server.args, server.args.map(arg => arg.replace('${PLUGIN_ROOT}', () => plugin))]) {
  const result = spawnSync(process.execPath, args, {
    input: requests.join('\n') + '\n', encoding:'utf8', cwd, timeout:10000,
    env:{...process.env, CODEX_HOME:home, SWARM_TEST_DIR:cwd}
  })
  assert.equal(result.status, 0, result.stderr)
  const [init, tools, ui] = result.stdout.trim().split('\n').map(line => JSON.parse(line).result)
  assert.equal(init.serverInfo.version, manifest.version)
  assert.ok(tools.tools.some(tool => tool.name === 'swarm_panel'))
  const boot=JSON.parse(ui.contents[0].text.match(/const boot=(\{.*\})/)[1])
  assert.deepEqual(boot,{panel:true,version:manifest.version,skill:'$swarm-panel:swarm'})
}
console.log('PASS marketplace, bundled skill, MCP launch from unrelated cwd, panel resource')
