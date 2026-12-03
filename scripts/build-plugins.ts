import assert from 'node:assert/strict'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { z } from 'zod'

const targets = ['darwin-arm64', 'darwin-x64', 'linux-arm64', 'linux-x64'] as const
const hostTarget = process.platform + '-' + process.arch
const mode = process.argv[2]
const nodeArchive = mode === '--release'
const release = nodeArchive || mode === '--native'
assert((release && process.argv.length === 3) || process.argv.length === 2, 'Usage: bun scripts/build-plugins.ts [--release|--native]')
const bunVersion = '1.4.4'
assert.equal(Bun.version, bunVersion, 'Use the Bun version pinned in package.json.')
const plugins = [
  { host: 'claude', source: 'plugin', manifest: '.claude-plugin/plugin.json' },
  { host: 'codex', source: 'codex-plugin', manifest: '.codex-plugin/plugin.json' },
] as const
const versionSchema = z.object({ version: z.string().regex(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/) })
const versions = await Promise.all(plugins.map(async plugin =>
  versionSchema.parse(await Bun.file(join(plugin.source, plugin.manifest)).json()).version))
const [version] = versions
assert(versions.every(item => item === version), 'Historian plugin versions must agree.')

function run(command: string[], cwd = process.cwd()) {
  const result = Bun.spawnSync(command, { cwd, stdout: 'inherit', stderr: 'inherit' })
  assert.equal(result.exitCode, 0, command.join(' '))
}

function writeJson(path: string, value: unknown) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n')
}

function writeMarketplace(directory: string, host: typeof plugins[number]['host'], pluginPath: string) {
  if (host === 'claude') {
    writeJson(join(directory, '.claude-plugin/marketplace.json'), {
      name: 'lostgradient',
      description: 'Lost Gradient plugins for local project history.',
      owner: { name: 'Lost Gradient' },
      plugins: [{ name: 'historian', source: pluginPath, description: 'Browse local project history and decision evidence.' }],
    })
  } else {
    writeJson(join(directory, '.agents/plugins/marketplace.json'), {
      name: 'lostgradient',
      plugins: [{
        name: 'historian', source: { source: 'local', path: pluginPath },
        policy: { installation: 'AVAILABLE', authentication: 'ON_INSTALL' },
        interface: { displayName: 'Historian' }, category: 'Developer Tools',
      }],
    })
  }
}

function bundleNode(directory: string) {
  const metafile = join(staging, 'node-metafile.json')
  run([process.execPath, 'build', 'source/host.ts', '--target=node', '--format=esm',
    '--define', 'process.versions.bun=undefined', '--minify-syntax', '--metafile=' + metafile,
    '--outfile=' + join(directory, 'historian.mjs')])
  writeBundleNotices(metafile, join(directory, 'dependency-licenses.txt'))
}

function bundleTimeline(directory: string) {
  const metafile = join(staging, 'timeline-metafile.json')
  const bundle = join(staging, 'timeline.js')
  run([process.execPath, 'build', 'source/codex-timeline-view.ts', '--target=browser', '--format=esm',
    '--minify', '--metafile=' + metafile, '--outfile=' + bundle])
  const script = readFileSync(bundle, 'utf8').replaceAll(/<\/script/gi, '<\\/script')
  const template = readFileSync('codex-plugin/timeline.html', 'utf8')
  writeFileSync(join(directory, 'timeline.html'), template.replace('<!-- app-script -->', () => '<script type="module">' + script + '</script>'))
  writeBundleNotices(metafile, join(directory, 'timeline-licenses.txt'))
}

function writeBundleNotices(metafile: string, output: string) {
  const { inputs } = z.object({ inputs: z.record(z.string(), z.unknown()) }).parse(JSON.parse(readFileSync(metafile, 'utf8')))
  const packages = new Set(Object.keys(inputs).flatMap(input => {
    const root = /^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//.exec(input)?.[1]
    return root ? [root] : []
  }))
  assert(packages.size > 0, 'Expected bundled dependency license notices.')
  const notices = [...packages].sort().map(root => {
    const { name, version } = z.object({ name: z.string(), version: z.string() }).parse(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')))
    const license = readdirSync(root).find(name => /^licen[cs]e(?:\.(?:md|txt))?$/i.test(name))
    assert(license, 'Missing bundled license for ' + name)
    return name + '@' + version + '\n\n' + readFileSync(join(root, license), 'utf8').trimEnd()
  })
  writeFileSync(output, notices.join('\n\n') + '\n')
}

const output = resolve('release', nodeArchive ? 'node' : '')
const marketplaceOutput = resolve('release/marketplace')
if (nodeArchive) {
  assert(!existsSync(join(marketplaceOutput, '.git')), 'Copy the generated marketplace into a separate Git checkout.')
}
if (release) mkdirSync(output, { recursive: true })
const staging = mkdtempSync(join(release ? output : resolve('plugin'), '.historian-build-'))
try {
  const distribution = join(staging, 'dist')
  mkdirSync(distribution)
  const timeline = join(staging, 'timeline')
  mkdirSync(timeline)
  bundleTimeline(timeline)
  cpSync(nodeArchive ? 'scripts/historian-node' : 'scripts/historian', join(distribution, 'historian'))
  chmodSync(join(distribution, 'historian'), 0o755)
  if (nodeArchive) bundleNode(distribution)
  else cpSync('node_modules/jpeg-js/LICENSE', join(distribution, 'jpeg-js-LICENSE'))
  if (release && !nodeArchive) {
    const response = await fetch(`https://raw.githubusercontent.com/oven-sh/bun/bun-v${bunVersion}/LICENSE.md`)
    assert(response.ok, 'Bun runtime notices download failed: ' + response.status)
    const notices = await response.bytes()
    const digest = new Bun.CryptoHasher('sha256').update(notices).digest('hex')
    assert.equal(digest, '362fe32c954ec829240bd7429c53d705eef08c6bfa45ffc2d02005f857cba4dd')
    writeFileSync(join(distribution, 'bun-LICENSE.md'), notices)
  }
  for (const target of nodeArchive ? [] : release ? targets : [z.enum(targets).parse(hostTarget)]) {
    const folder = join(distribution, target)
    mkdirSync(folder)
    const binary = join(folder, 'historian')
    const runtime = process.env.HISTORIAN_BUN_RUNTIME_DIRECTORY
    run([process.execPath, 'build', '--compile', '--target=bun-' + target,
      ...(runtime ? ['--compile-executable-path=' + resolve(runtime, target, 'bun')] : []), '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig', 'source/host.ts', '--outfile', binary])
    if (process.platform === 'darwin' && target.startsWith('darwin-')) {
      run(['codesign', '--force', '--sign', '-', binary])
      run(['codesign', '--verify', binary])
    }
  }

  if (!release) {
    for (const { source } of plugins) {
      const destination = join(source, 'dist')
      mkdirSync(destination, { recursive: true })
      cpSync(distribution, destination, { recursive: true, force: true })
      if (source === 'codex-plugin') cpSync(timeline, destination, { recursive: true, force: true })
    }
  } else {
    const artifacts: { filename: string; checksum: string }[] = []
    const marketplaceTree = join(staging, 'marketplace')
    const releaseDocuments = ['README.md', 'CHANGELOG.md', 'PRIVACY.md', 'LICENSE']
    for (const { host, source } of plugins) {
      const marketplace = join(staging, host)
      const pluginRoot = join(marketplace, 'historian')
      mkdirSync(pluginRoot, { recursive: true })
      const components = host === 'claude' ? ['.claude-plugin', '.mcp.json', 'hooks', 'skills'] : ['.codex-plugin', '.mcp.json', 'hooks.json']
      for (const file of [...components, 'assets']) cpSync(join(source, file), join(pluginRoot, file), {
        recursive: true,
        filter: path => !path.endsWith('.test.ts') && !path.endsWith('/.claude-plugin/types'),
      })
      for (const file of releaseDocuments) cpSync(file, join(pluginRoot, file))
      const dist = join(pluginRoot, 'dist')
      mkdirSync(dist)
      const runtimeFiles = nodeArchive ? ['historian.mjs', 'dependency-licenses.txt'] : ['jpeg-js-LICENSE', 'bun-LICENSE.md']
      for (const file of ['historian', ...runtimeFiles]) {
        cpSync(join(distribution, file), join(dist, file))
      }
      if (host === 'codex') cpSync(timeline, dist, { recursive: true })
      writeMarketplace(marketplace, host, './historian')
      if (nodeArchive) {
        const destination = join(marketplaceTree, host)
        mkdirSync(destination, { recursive: true })
        cpSync(pluginRoot, join(destination, 'historian'), { recursive: true })
        writeMarketplace(marketplaceTree, host, './' + host + '/historian')
      }
      for (const target of nodeArchive ? ['node'] : targets) {
        const payload = join(dist, target)
        if (!nodeArchive) cpSync(join(distribution, target), payload, { recursive: true })
        const filename = `historian-${host}-${version}-${target}.zip`
        const archive = join(staging, filename)
        run(['zip', '-q', '-X', '-r', archive, ...readdirSync(marketplace).sort()], marketplace)
        const hash = new Bun.CryptoHasher('sha256')
        for await (const chunk of Bun.file(archive).stream()) hash.update(chunk)
        artifacts.push({ filename, checksum: hash.digest('hex') })
        if (!nodeArchive) rmSync(payload, { recursive: true })
      }
    }
    cpSync('scripts/install-historian', join(staging, 'install-historian'))
    chmodSync(join(staging, 'install-historian'), 0o755)
    writeFileSync(join(staging, 'SHA256SUMS'),
      artifacts.map(({ filename, checksum }) => checksum + '  ' + filename).join('\n') + '\n')
    for (const filename of [...artifacts.map(item => item.filename), 'install-historian', 'SHA256SUMS']) {
      renameSync(join(staging, filename), join(output, filename))
    }
    if (nodeArchive) {
      for (const file of releaseDocuments) cpSync(file, join(marketplaceTree, file))
      if (existsSync(marketplaceOutput)) rmSync(marketplaceOutput, { recursive: true })
      renameSync(marketplaceTree, marketplaceOutput)
      cpSync(join(output, 'install-historian'), join(dirname(output), 'install-historian'))
    }
    console.log(output)
  }
} finally {
  rmSync(staging, { recursive: true, force: true })
}
