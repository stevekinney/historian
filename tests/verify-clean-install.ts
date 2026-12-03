import { ownerTool } from './owner-tool.ts'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { z } from 'zod'
import { codexImageBytes, codexImagePath, codexNoteText, verifyInstalledNodeHosts, verifyInstalledTimeline, verifyRejectedCodexWrites } from './verify-installed-node-hosts'

const mode = process.argv[2]
const nodeArchive = mode !== '--native'
const releaseDirectory = resolve((mode === '--native' || mode === '--node' ? process.argv[3] : mode) ?? 'release')
const output = nodeArchive && existsSync(join(releaseDirectory, 'node', 'SHA256SUMS')) ? join(releaseDirectory, 'node') : releaseDirectory
const fixture = realpathSync(mkdtempSync(join(tmpdir(), 'historian clean install ')))
const project = join(fixture, 'project')
const cliDirectory = join(fixture, 'host-tools')
const claudeConfiguration = join(fixture, 'claude')
const codexConfiguration = join(fixture, 'codex')
const data = join(fixture, 'archive')
const marketRoot = join(fixture, 'marketplaces')
const installer = resolve(process.env.HISTORIAN_TEST_INSTALLER ?? join(releaseDirectory, 'install-historian'))
const upgradeBaseline = process.env.HISTORIAN_UPGRADE_BASELINE
const upgradeBaselineVersion = process.env.HISTORIAN_UPGRADE_BASELINE_VERSION
const platform = { platform: process.platform, architecture: process.arch }
const target = nodeArchive ? 'node' : platform.platform + '-' + platform.architecture
const marketplaceName = 'stevekinney'
const pluginId = 'historian@' + marketplaceName
const installerArguments = ['/bin/sh', installer, ...(nodeArchive ? [] : ['--native'])]
if (process.env.EXPECTED_HISTORIAN_PLATFORM) {
  assert.equal(platform.platform + '-' + platform.architecture, process.env.EXPECTED_HISTORIAN_PLATFORM)
}
for (const directory of [project, cliDirectory, claudeConfiguration, codexConfiguration]) mkdirSync(directory)

function findTool(name: string) {
  const tool = Bun.which(name)
  assert(tool, name + ' is required for the clean-install driver')
  return tool
}

const environment = {
  PATH: [cliDirectory, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(delimiter),
  HOME: fixture, CLAUDE_CONFIG_DIR: claudeConfiguration, CODEX_HOME: codexConfiguration,
  CLAUDE_PROJECT_DIR: project, HISTORIAN_DATA_DIRECTORY: data, HISTORIAN_INSTALL_DIRECTORY: marketRoot, GIT_CONFIG_COUNT: '0',
  CI: '1', DISABLE_TELEMETRY: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
}

function run(command: string[], input?: unknown, extra?: Record<string, string>) {
  const result = Bun.spawnSync(command, {
    cwd: project, env: { ...environment, ...extra },
    stdin: input === undefined ? 'ignore' : Buffer.from(JSON.stringify(input) + '\n'),
  })
  assert.equal(result.exitCode, 0, command.join(' ') + '\n' + result.stderr.toString() + result.stdout.toString())
  return result.stdout.toString()
}

async function verifyBinary(path: string, target: string) {
  accessSync(path, constants.X_OK)
  const header = new DataView(await Bun.file(path).slice(0, 20).arrayBuffer())
  const arm64 = target.endsWith('-arm64')
  if (target.startsWith('darwin-')) {
    assert.equal(header.getUint32(0, true), 0xfeedfacf, target + ' requires 64-bit Mach-O')
    assert.equal(header.getUint32(4, true), arm64 ? 0x0100000c : 0x01000007, target + ' CPU')
  } else {
    assert.equal(header.getUint32(0, true), 0x464c457f, target + ' requires ELF')
    assert.equal(header.getUint8(4), 2, target + ' requires 64-bit ELF')
    assert.equal(header.getUint8(5), 1, target + ' requires little-endian ELF')
    assert.equal(header.getUint16(18, true), arm64 ? 183 : 62, target + ' CPU')
  }
}

try {
  // npm distributions of the host CLIs use Node to launch their own executable.
  const node = process.env.HISTORIAN_TEST_NODE ?? Bun.which('node')
  if (nodeArchive) assert(node, 'Install Node.js 24 or later to verify the Node archives.')
  if (node) {
    const resolved = Bun.spawnSync([node, '--print', 'process.execPath'])
    assert.equal(resolved.exitCode, 0, resolved.stderr.toString())
    symlinkSync(realpathSync(resolved.stdout.toString().trim()), join(cliDirectory, 'node'))
  }
  run(['/bin/sh', '-c', '! command -v bun >/dev/null 2>&1 && ! command -v bunx >/dev/null 2>&1'])
  if (!nodeArchive || upgradeBaseline) run(['git', 'init', '-q'])
  writeFileSync(join(project, '.env'), 'HISTORIAN_CAPTURE_MODE=manual\n')
  const claude = findTool('claude')
  const codex = findTool('codex')
  symlinkSync(claude, join(cliDirectory, 'claude'))
  symlinkSync(codex, join(cliDirectory, 'codex'))
  // Keep the runner's configured Git available without inheriting its Bun path.
  symlinkSync(findTool('git'), join(cliDirectory, 'git'))
  const sums = readFileSync(join(output, 'SHA256SUMS'), 'utf8').trim().split('\n')
  const expectedArchives = nodeArchive ? 2 : 8
  const archiveTarget = nodeArchive ? 'node' : '(?:darwin|linux)-(?:arm64|x64)'
  const checksumEntry = new RegExp('^([a-f0-9]{64})  (historian-(claude|codex)-([\\w.-]+)-(' + archiveTarget + ')\\.zip)$')
  assert.equal(sums.length, expectedArchives)
  const entries = sums.map(line => {
    const entry = checksumEntry.exec(line)
    assert(entry, 'Invalid release checksum entry')
    const [, checksum, filename, host, version, platform] = entry
    return { checksum, filename, host, version, platform }
  })
  assert.equal(new Set(entries.map(entry => entry.host + '/' + entry.platform)).size, expectedArchives)
  const installations = new Map<string, string>()
  let observationsBeforeInstall = 0
  let baselinePluginId: string | undefined
  let baselineSessions: Awaited<ReturnType<typeof verifyInstalledNodeHosts>> | undefined
  const codexUserConfig = join(codexConfiguration, 'config.toml')
  const codexProjectConfig = join(project, '.codex', 'config.toml')
  const activation = (id: string) => '[plugins."' + id + '"]\nenabled = true\n'
  const projectActivation = activation(pluginId)
  if (nodeArchive) {
    const oldRuntime = join(fixture, 'old-node')
    mkdirSync(oldRuntime)
    writeFileSync(join(oldRuntime, 'node'), '#!/bin/sh\nprintf "%s\\n" false\n', { mode: 0o755 })
    const outdated = Bun.spawnSync([...installerArguments, 'claude', entries[0].version, releaseDirectory], {
      cwd: project, env: { ...environment, PATH: oldRuntime + delimiter + environment.PATH },
    })
    assert.equal(outdated.exitCode, 1)
    assert.match(outdated.stderr.toString(), /Node\.js 24.*--native/)
    assert(!existsSync(marketRoot), 'The runtime check must precede marketplace registration.')
  }
  assert.equal(Boolean(upgradeBaseline), Boolean(upgradeBaselineVersion), 'Set both the baseline directory and version.')
  if (upgradeBaseline && upgradeBaselineVersion) {
    assert(nodeArchive, 'The published upgrade baseline uses the Node packages.')
    assert(entries.every(entry => entry.version !== upgradeBaselineVersion), 'An upgrade must change the installed version.')
    const baseline = resolve(upgradeBaseline)
    for (const host of ['claude', 'codex']) {
      run(['/bin/sh', join(baseline, 'install-historian'), host, upgradeBaselineVersion, baseline])
    }
    const baselineMarketplace = z.object({ name: z.string() }).parse(JSON.parse(run([
      'unzip', '-p', join(baseline, 'historian-codex-' + upgradeBaselineVersion + '-node.zip'), '.agents/plugins/marketplace.json',
    ]))).name
    baselinePluginId = 'historian@' + baselineMarketplace
    const codexInstall = join(codexConfiguration, 'plugins/cache', baselineMarketplace, 'historian', upgradeBaselineVersion)
    baselineSessions = await verifyInstalledNodeHosts({ claude, codex, codexInstall, project, environment })
    observationsBeforeInstall = JSON.parse(run([join(codexInstall, 'dist/historian'), 'manage', 'status'])).observations
    assert(observationsBeforeInstall > 0)
    rmSync(join(project, codexImagePath))
    const configuration = readFileSync(codexUserConfig, 'utf8')
    const baselineActivation = activation(baselinePluginId)
    assert(configuration.includes(baselineActivation))
    writeFileSync(codexUserConfig, configuration.replace(baselineActivation, baselineActivation.replace('true', 'false')) +
      '\n[projects.' + JSON.stringify(project) + ']\ntrust_level = "trusted"\n')
    mkdirSync(join(project, '.codex'))
    writeFileSync(codexProjectConfig, baselineActivation)
  }
  for (const host of ['claude', 'codex'] as const) {
    const matching = entries.filter(entry => entry.host === host && entry.platform === target)
    assert.equal(matching.length, 1)
    const { checksum: expected, filename, version } = matching[0]
    const marketplace = join(marketRoot, host, target, version)
    const badRelease = join(fixture, 'altered ' + host)
    mkdirSync(badRelease)
    writeFileSync(join(badRelease, filename), 'tampered instead of ZIP')
    writeFileSync(join(badRelease, 'SHA256SUMS'), expected + '  ' + filename + '\n')
    const altered = Bun.spawnSync([...installerArguments, host, version, badRelease], { cwd: project, env: environment })
    assert.notEqual(altered.exitCode, 0)
    assert.match(altered.stderr.toString(), /SHA-256 checksum mismatch/)
    assert(!existsSync(marketplace), 'Checksum rejection must precede marketplace registration.')

    const cli = host === 'claude' ? claude : codex
    console.log(run([cli, '--version']).trim())
    run([...installerArguments, host, version, releaseDirectory])
    assert.equal(readFileSync(join(marketplace, '.historian-checksum'), 'utf8').trim(), expected)

    // A marketplace rename creates a new installed ID. Move the test project's old activation before starting either host.
    if (baselinePluginId && baselinePluginId !== pluginId) {
      if (host === 'claude') {
        run([claude, 'plugin', 'uninstall', baselinePluginId, '--scope', 'project'])
      } else {
        const configuration = readFileSync(codexUserConfig, 'utf8')
        assert(configuration.includes(projectActivation))
        writeFileSync(codexUserConfig, configuration.replace(projectActivation, projectActivation.replace('true', 'false')))
        writeFileSync(codexProjectConfig, projectActivation)
        run([codex, 'plugin', 'remove', baselinePluginId])
      }
    }

    let installPath
    if (host === 'claude') {
      const listed = z.array(z.looseObject({ id: z.string() }))
        .parse(JSON.parse(run([claude, 'plugin', 'list', '--json'])))
      const installed = listed.find(item => item.id === pluginId)
      assert.equal(installed?.version, version)
      assert.equal(installed?.scope, 'project')
      installPath = z.object({ installPath: z.string() }).parse(installed).installPath
    } else {
      installPath = join(codexConfiguration, 'plugins/cache', marketplaceName, 'historian', version)
      if (upgradeBaseline) {
        const userInventory = Bun.spawnSync([codex, 'plugin', 'list', '--json', '--marketplace', marketplaceName], { cwd: fixture, env: environment })
        assert.equal(userInventory.exitCode, 0, userInventory.stderr.toString())
        const [{ enabled }] = JSON.parse(userInventory.stdout.toString()).installed
        assert.equal(enabled, false, 'An upgrade must preserve disabled user activation.')
        assert.equal(readFileSync(codexProjectConfig, 'utf8'), projectActivation)
        const [{ enabled: projectEnabled, version: installedVersion }] = JSON.parse(run([codex, 'plugin', 'list', '--json', '--marketplace', marketplaceName])).installed
        assert.equal(projectEnabled, true)
        assert.equal(installedVersion, version)
      }
    }
    assert(installPath, host + ' plugin install path missing')
    assert(realpathSync(installPath).startsWith(fixture + '/'), host + ' must install inside the clean configuration')
    installations.set(host, installPath)

    const launcher = join(installPath, 'dist/historian')
    const platforms = readdirSync(join(installPath, 'dist'), { withFileTypes: true })
      .filter(entry => entry.isDirectory()).map(entry => entry.name)
    if (nodeArchive) {
      const expectedFiles = ['dependency-licenses.txt', 'historian', 'historian.mjs']
      if (host === 'codex') expectedFiles.push('timeline-licenses.txt', 'timeline.html')
      assert.deepEqual(readdirSync(join(installPath, 'dist')).sort(), expectedFiles)
      assert(!existsSync(join(installPath, 'node_modules')))
      assert(!readFileSync(join(installPath, 'dist/historian.mjs'), 'utf8').includes('bun:sqlite'))
      const generated = JSON.parse(run([launcher, 'manage', 'hooks', host]))
      assert.match(generated.hooks.SessionStart[0].hooks[0].command, /historian\.mjs' 'capture' 'hook'/)
      const missing = Bun.spawnSync([launcher, 'runtime'], { env: { ...environment, PATH: fixture } })
      assert.equal(missing.exitCode, 1)
      assert.match(missing.stderr.toString(), /requires Node\.js/)
    } else {
      assert.deepEqual(platforms, [target], 'An install must contain only the selected platform.')
      await verifyBinary(join(installPath, 'dist', target, 'historian'), target)
      assert(existsSync(join(installPath, 'dist/bun-LICENSE.md')))
    }
    assert.deepEqual(JSON.parse(run([launcher, 'runtime'])), platform)
    const status = JSON.parse(run([launcher, 'manage', 'status']))
    assert.equal(status.observations, observationsBeforeInstall)
    if (host === 'claude') {
      const config = z.object({ historian: z.object({ command: z.string(), args: z.array(z.string()) }) })
        .parse(await Bun.file(join(installPath, '.mcp.json')).json()).historian
      const executable = config.command.replace('${CLAUDE_PLUGIN_ROOT}', installPath)
      const response = JSON.parse(run([executable, ...config.args], {
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'clean-install', version: '1.0.0' } },
      }))
      assert.equal(response.result.serverInfo.name, 'historian')
      if (nodeArchive) assert.equal(response.result.serverInfo.version, version)
    } else if (!nodeArchive) {
      const hooks = z.object({ hooks: z.object({ SessionStart: z.array(z.object({
        hooks: z.array(z.object({ command: z.string() })),
      })) }) }).parse(await Bun.file(join(installPath, 'hooks.json')).json())
      const command = hooks.hooks.SessionStart[0].hooks[0].command
      run(['/bin/sh', '-c', command], {
        cwd: project, session_id: 'clean-install', hook_event_name: 'SessionStart',
      }, { PLUGIN_ROOT: installPath })
      const history = JSON.parse(run([launcher, 'manage', 'history']))
      assert.equal(history.length, 1)
      assert.equal(history[0].receipt.sessionId, 'codex:clean-install')
    }
    console.log(`${host} ${process.platform}/${process.arch} installed and ran without Bun on PATH (${expected})`)
  }

  if (nodeArchive) {
    const claudeInstall = installations.get('claude')
    const codexInstall = installations.get('codex')
    assert(claudeInstall && codexInstall)
    assert(readFileSync(join(claudeInstall, 'dist/historian.mjs')).equals(readFileSync(join(codexInstall, 'dist/historian.mjs'))))
    const openingRequest = { text: 'Opening evidence before Git.', retryKey: 'opening-evidence' }
    const openingReceipt = z.object({ id: z.uuid(), archiveId: z.string(), commit: z.null() })
    let opening: z.infer<typeof openingReceipt> | undefined
    if (!baselineSessions) {
      opening = openingReceipt.parse(await ownerTool([join(claudeInstall, 'dist/historian')], project, environment, 'record_note', openingRequest))
      run(['git', 'init', '-q'])
      run(['git', '-c', 'user.name=Historian', '-c', 'user.email=historian@example.invalid',
        'commit', '--allow-empty', '-m', 'Initialize install fixture'])
      const retry = await ownerTool([join(codexInstall, 'dist/historian')], project, environment, 'record_note', openingRequest)
      assert.deepEqual(openingReceipt.parse(retry), opening)
      observationsBeforeInstall++
    }
    await verifyRejectedCodexWrites(codexInstall, project, environment)
    const status = JSON.parse(run([join(codexInstall, 'dist/historian'), 'manage', 'status']))
    assert.equal(status.observations, observationsBeforeInstall, 'Rejected MCP calls must leave the archive untouched.')
    const sessions = await verifyInstalledNodeHosts({ claude, codex, codexInstall, project, environment })
    assert.notEqual(sessions.claude, sessions.codex.session, 'The hosts must use separate sessions.')
    rmSync(join(project, codexImagePath))
    const history = z.array(z.object({
      receipt: z.object({
        id: z.string(), archiveId: z.string(), sessionId: z.string(), kind: z.string().optional(), operation: z.string().optional(),
        projectRoot: z.string(), turnId: z.string().nullish(), toolUseId: z.string().optional(),
        image: z.object({ sha256: z.string(), originalSha256: z.string() }).optional(),
      }),
      note: z.string().nullable(),
    })).parse(JSON.parse(run([join(claudeInstall, 'dist/historian'), 'manage', 'history'])))
    const claudeNote = history.find(row =>
      row.receipt.sessionId === sessions.claude && row.note === 'Installed Node plugin wrote this note.')
    const codexStart = history.find(row =>
      row.receipt.sessionId === 'codex:' + sessions.codex.session && row.receipt.kind === 'session.start')
    assert(claudeNote, 'The archive must contain the installed Claude MCP note under its live session.')
    assert(codexStart, 'The archive must contain the installed Codex hook event under its live thread.')
    const archives = join(data, 'projects')
    assert.deepEqual(readdirSync(archives), [claudeNote.receipt.archiveId])
    assert.equal(claudeNote.receipt.archiveId, codexStart.receipt.archiveId)
    if (opening) {
      assert.equal(claudeNote.receipt.archiveId, opening.archiveId)
      assert.equal(history.filter(row => row.receipt.id === opening.id && row.note === openingRequest.text).length, 1)
      console.log('Both installed hosts wrote to the pre-Git archive after git init. The opening receipt survived the retry exactly once.')
    }
    if (baselineSessions) {
      assert(history.some(row => row.receipt.sessionId === baselineSessions.claude && row.receipt.archiveId === claudeNote.receipt.archiveId))
      assert(history.some(row => row.receipt.sessionId === 'codex:' + baselineSessions.codex.session && row.receipt.archiveId === claudeNote.receipt.archiveId))
      console.log(`Both installed hosts upgraded from ${upgradeBaselineVersion} and retained their previous records in the shared archive.`)
    }
    const codexWrites = history.filter(({ receipt }) =>
      receipt.sessionId === codexStart.receipt.sessionId && receipt.operation)
    assert.equal(codexWrites.length, 2)
    for (const { receipt } of codexWrites) {
      assert.equal(receipt.archiveId, claudeNote.receipt.archiveId)
      assert.equal(receipt.projectRoot, project)
      assert.equal(receipt.turnId, sessions.codex.turn)
      assert.equal(receipt.toolUseId, sessions.codex.calls.get(receipt.operation ?? ''))
    }
    assert.equal(codexWrites.find(row => row.receipt.operation === 'record_note')?.note, codexNoteText)
    const image = codexWrites.find(row => row.receipt.operation === 'save_image')?.receipt.image
    assert(image)
    assert.equal(image.originalSha256, createHash('sha256').update(codexImageBytes).digest('hex'))
    const storedDigest = run(['node', '--input-type=module', '-e', `
      import { createHash } from 'node:crypto';
      import { DatabaseSync } from 'node:sqlite';
      const database = new DatabaseSync(process.argv[1], { readOnly: true });
      const { bytes } = database.prepare('SELECT bytes FROM images WHERE sha256 = ?').get(process.argv[2]);
      console.log(createHash('sha256').update(bytes).digest('hex'));
      database.close();
    `, join(archives, claudeNote.receipt.archiveId, 'history.sqlite'), image.sha256]).trim()
    assert.equal(storedDigest, image.sha256)
    const decision = z.object({ id: z.string() }).parse(await ownerTool([join(codexInstall, 'dist/historian')], project, environment, 'record_note', {
      text: 'Keep the timeline in the shared archive.', kind: 'decision', evidenceIds: [claudeNote.receipt.id],
    }))
    await verifyInstalledTimeline(codexInstall, project, environment, decision.id, claudeNote.receipt.id)
    const reportInput = { from: 0, to: Date.now() + 1 }
    const claudeUsage = await ownerTool([join(claudeInstall, 'dist/historian')], project, environment, 'get_usage',
      { ...reportInput, session: sessions.claude })
    const codexUsage = await ownerTool([join(codexInstall, 'dist/historian')], project, environment, 'get_usage',
      { ...reportInput, session: codexStart.receipt.sessionId })
    assert.equal(claudeUsage.archiveId, claudeNote.receipt.archiveId)
    assert.equal(codexUsage.archiveId, claudeNote.receipt.archiveId)
    const counts = z.object({ input: z.number().positive(), cacheRead: z.number().nonnegative(), output: z.number().positive() })
    counts.parse(claudeUsage.totals)
    assert.deepEqual(counts.parse(codexUsage.totals), { input: 27, cacheRead: 6, output: 9 })
    const openedPath = join(fixture, 'opened-export')
    const opener = process.platform === 'darwin' ? 'open' : 'xdg-open'
    writeFileSync(join(cliDirectory, opener), '#!/bin/sh\nprintf "%s\\n" "$1" > "$HISTORIAN_TEST_OPENED_EXPORT"\n', { mode: 0o755 })
    const artifact = await ownerTool([join(codexInstall, 'dist/historian')], project,
      { ...environment, HISTORIAN_TEST_OPENED_EXPORT: openedPath }, 'generate_artifact', { open: true })
    assert.equal(artifact.opened, true)
    assert.equal(readFileSync(openedPath, 'utf8').trim(), join(String(artifact.path), 'index.html'))
    assert.equal(String(artifact.path).startsWith(join(data, 'projects', claudeNote.receipt.archiveId, 'exports') + '/'), true)
    assert(!existsSync(join(project, 'historian-exports')))
    const reopened = await ownerTool([join(claudeInstall, 'dist/historian')], project, environment, 'generate_artifact',
      { snapshot: artifact.manifestId })
    assert.equal(reopened.path, artifact.path)
    console.log('Fresh owner stdio read both installed hosts after exit and reopened an archive-owned export.')

    const verificationCall = {
      cwd: project, session_id: 'installed-verification', hook_event_name: 'PostToolUse',
      tool_name: 'Bash', tool_use_id: 'verification-call', tool_response: { exit_code: 0 },
    }
    const launcher = join(codexInstall, 'dist/historian')
    run([launcher, 'capture', 'hook', 'codex'], {
      ...verificationCall, tool_input: { command: 'cd . && npm run check:drafts -- planning/setup' },
    })
    run([launcher, 'capture', 'hook', 'codex'], {
      ...verificationCall, tool_use_id: 'compound-call',
      tool_input: { command: 'cd . && npm run check && printf "fixture marker"' },
    })
    const verification = JSON.parse(run([launcher, 'manage', 'history'])).filter((row: { receipt: { sessionId: string } }) =>
      row.receipt.sessionId === 'codex:installed-verification')
    assert.deepEqual(verification.map((row: { receipt: { tool: string; outcome: string; exitCode?: number; text?: string } }) =>
      [row.receipt.tool, row.receipt.outcome, row.receipt.exitCode, row.receipt.text]),
      [['test', 'success', 0, undefined], ['test', 'unknown', undefined, undefined]])
    console.log('Codex record_note and save_image matched their host calls. Rejected calls left no observations.')
    console.log(`Shared archive ${claudeNote.receipt.archiveId}, Claude session ${sessions.claude}, Codex session ${codexStart.receipt.sessionId}.`)
  } else {
    const versions = readdirSync(join(marketRoot, 'codex', target))
    assert.equal(versions.length, 1)
    const extracted = join(marketRoot, 'codex', target, versions[0], 'historian/dist/historian')
    rmSync(join(extracted, '..', process.platform + '-' + process.arch, 'historian'))
    const missing = Bun.spawnSync([extracted, 'runtime'], { env: environment })
    assert.equal(missing.exitCode, 1)
    assert.match(missing.stderr.toString(), /Historian is missing its .+ executable/)
    const uname = join(cliDirectory, 'uname')
    writeFileSync(uname, '#!/bin/sh\nprintf "%s\\n" Unsupported\n', { mode: 0o755 })
    const unsupported = Bun.spawnSync([extracted, 'runtime'], { env: environment })
    assert.equal(unsupported.exitCode, 1)
    assert.match(unsupported.stderr.toString(), /Historian has no build/)
  }
} finally {
  rmSync(fixture, { recursive: true, force: true })
}
