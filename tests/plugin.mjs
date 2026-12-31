import assert from 'node:assert/strict'
import {readFileSync, mkdtempSync} from 'node:fs'
import {join} from 'node:path'
import {spawnSync} from 'node:child_process'

const root = join(import.meta.dirname, '..')
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const [entry] = json(join(root, '.agents/plugins/marketplace.json')).plugins
const plugin = join(root, entry.source.path)
const manifest = json(join(plugin, '.codex-plugin/plugin.json'))
assert.equal(manifest.name, entry.name)
assert.equal(manifest.version, json(join(root, 'package.json')).version)
assert.match(readFileSync(join(plugin, manifest.skills, 'swarm/SKILL.md'), 'utf8'), /^name: swarm$/m)
const server = json(join(plugin, manifest.mcpServers)).mcpServers['swarm-local']
assert.equal(server.command, 'node')
const args = server.args.map(arg => arg.replace('${PLUGIN_ROOT}', () => plugin))
const cwd = mkdtempSync(join(process.env.SWARM_TEST_DIR, 'plugin-'))
const requests = ['initialize', 'tools/list', 'resources/read'].map((method, id) =>
  JSON.stringify({jsonrpc:'2.0', id, method, params:{uri:'ui://swarm/panel.html'}}))
const result = spawnSync(process.execPath, args, {
  input: requests.join('\n') + '\n', encoding:'utf8', cwd, timeout:10000,
  env:{...process.env, SWARM_TEST_DIR:cwd}
})
assert.equal(result.status, 0, result.stderr)
const [init, tools, ui] = result.stdout.trim().split('\n').map(line => JSON.parse(line).result)
assert.equal(init.serverInfo.version, manifest.version)
assert.ok(tools.tools.some(tool => tool.name === 'swarm_panel'))
assert.ok(ui.contents[0].text.includes('{"panel":true}'))
console.log('PASS marketplace, bundled skill, MCP launch from unrelated cwd, panel resource')
