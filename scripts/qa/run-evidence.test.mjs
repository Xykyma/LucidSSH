import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL, URL } from 'node:url'
import {
  checkSshDirectory, credentialPresence, removalDisposition, removeSshContainers, removeSshNetworks,
  sshContainerPlan, sshNetworkPlan, withSshRunLock
} from './run-evidence.mjs'
import { ensureImage } from './ssh/stand.mjs'

const script = fileURLToPath(new URL('./run-evidence.mjs', import.meta.url))
const sha = '0123456789abcdef0123456789abcdef01234567'
const owner = 'synthetic-owner'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'LucidSSH QA '))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const root = join(dir, 'qa')
  const protectedRoot = join(dir, 'protected')
  mkdirSync(root)
  mkdirSync(protectedRoot)
  const run = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, 'init', root, owner, sha, protectedRoot], {
    encoding: 'utf8'
  }).trim()
  return { run, root, protectedRoot }
}

function command(operation, run, ...args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, operation, run, owner, ...args], {
    encoding: 'utf8'
  })
}

test('only an opt-in unpacked run gets a Chromium log inside its volatile directory', (t) => {
  for (const [mode, option, logExpected] of [
    ['unpacked', undefined, false],
    ['unpacked', 'chromium-log', true],
    ['dev', 'chromium-log', null],
    ['unpacked', 'chromium-log=outside-the-run', null]
  ]) {
    const { run } = fixture(t)
    const work = join(run, 'volatile', 'work')
    const git = (...args) => execFileSync('git', ['-C', work, ...args], { stdio: 'pipe' })
    mkdirSync(work, { recursive: true })
    git('init')
    const artifact = join(work, process.platform === 'win32' ? 'LucidSSH.exe' : 'lucidssh')
    const asar = join(work, 'resources', 'app.asar')
    mkdirSync(join(work, 'resources'))
    writeFileSync(artifact, 'synthetic executable')
    writeFileSync(asar, 'synthetic archive')
    const hash = (file) => createHash('sha256').update(readFileSync(file)).digest('hex')
    git('add', '.')
    git('-c', 'user.name=QA', '-c', 'user.email=qa@example.invalid', 'commit', '--no-gpg-sign', '-m', 'artifact')
    const resourcesPath = join(run, 'resources.json')
    const resources = JSON.parse(readFileSync(resourcesPath))
    resources.sha = git('rev-parse', 'HEAD').toString().trim()
    writeFileSync(resourcesPath, JSON.stringify(resources))

    const args = [mode, artifact, hash(artifact), hash(asar), Buffer.from('{}').toString('base64')]
    if (option) args.push(option)
    const result = command('prepare', run, ...args)
    if (logExpected === null) {
      assert.equal(result.status, 1)
      assert.match(result.stderr, /invalid-chromium-log-option/)
      assert.equal(existsSync(join(run, 'launch.active')), false)
      continue
    }
    assert.equal(result.status, 0, result.stderr)
    const launch = JSON.parse(result.stdout)
    assert.equal(launch.chromiumLog, logExpected ? join(run, 'volatile', 'tmp', 'chromium.log') : null)
    assert.equal(existsSync(join(run, 'evidence', 'chromium.log')), false)
  }
})

test('cleanup and competing SSH operations cannot run while an SSH start owns the run', async (t) => {
  const { run } = fixture(t)
  await withSshRunLock(run, async () => {
    const cleanup = command('dry-run', run)
    assert.equal(cleanup.status, 1)
    assert.match(cleanup.stderr, /ssh-run-busy/)
    await assert.rejects(withSshRunLock(run, () => assert.fail('must-not-enter-run')), /ssh-run-busy/)
  })
  assert.equal(command('dry-run', run).status, 0)
})

test('Electron process proof and SSH resource records respect the same evidence lock', async (t) => {
  const { run } = fixture(t)
  await withSshRunLock(join(run, 'resources.json'), () => {
    assert.match(command('process', run).stderr, /ssh-run-busy/)
    assert.match(command('ssh-record', run, 'e30=').stderr, /ssh-run-busy/)
  })
  assert.doesNotMatch(command('process', run).stderr, /ssh-run-busy/)
  assert.match(command('ssh-record', run, 'e30=').stderr, /invalid-ssh-record/)
})

test('the run can be recovered after the process holding the SSH lock is interrupted', { timeout: 5000 }, async (t) => {
  const { run } = fixture(t)
  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { withSshRunLock } from ${JSON.stringify(pathToFileURL(script).href)}
    await withSshRunLock(process.argv[1], () => {
      process.stdout.write('locked\\n')
      return new Promise(() => {})
    })
  `, run], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  t.after(() => holder.kill())
  const [ready] = await once(holder.stdout, 'data')
  assert.equal(ready.toString().trim(), 'locked')
  const ended = once(holder, 'exit')
  holder.kill()
  await ended
  assert.equal(command('dry-run', run).status, 0)
  assert.equal(existsSync(join(run, 'launch.active')), false)
})

test('a change in a synthetic protected profile blocks the run and preserves hashes only', (t) => {
  const { run, protectedRoot } = fixture(t)
  const config = join(protectedRoot, 'config.json')
  writeFileSync(config, 'synthetic original')
  assert.equal(command('snapshot', run, 'before').status, 0)
  writeFileSync(config, 'synthetic replacement')
  const ready = command('snapshot', run, 'ready')
  assert.equal(ready.status, 1)
  const saved = readFileSync(join(run, 'evidence', 'protected-ready.json'), 'utf8')
  assert.match(saved, /"status": "BLOCKED"/)
  assert.match(saved, /"config.json"/)
  assert.doesNotMatch(saved, /synthetic (original|replacement)/)
})

test('protected snapshots include migration sidecars and Chromium state', (t) => {
  const { run, protectedRoot } = fixture(t)
  const sidecar = join(protectedRoot, 'history.db.backup-v4')
  writeFileSync(sidecar, 'old database')
  writeFileSync(join(protectedRoot, 'Local State'), 'synthetic Chromium state')
  assert.equal(command('snapshot', run, 'before').status, 0)
  writeFileSync(sidecar, 'different database')
  assert.equal(command('snapshot', run, 'ready').status, 1)
  const saved = readFileSync(join(run, 'evidence', 'protected-ready.json'), 'utf8')
  assert.match(saved, /"path": "history.db.backup-v4"/)
  assert.match(saved, /"path": "Local State"/)
})

test('cleanup requires the unchanged dry-run plan and can repeat a completed cleanup', (t) => {
  const { run, root, protectedRoot } = fixture(t)
  const cache = join(root, 'toolchain')
  mkdirSync(cache)
  writeFileSync(join(cache, 'node.zip'), 'cached data')
  const unknown = join(protectedRoot, 'unknown.txt')
  writeFileSync(unknown, 'unrelated')
  const owned = join(run, 'volatile', 'ssh', 'qa-fixture')
  writeFileSync(owned, 'first version')
  linkSync(owned, `${owned}-second-name`)

  assert.equal(command('apply', run).status, 1)
  const first = JSON.parse(command('dry-run', run).stdout)
  writeFileSync(owned, 'changed version')
  assert.equal(command('apply', run, first.sha256).status, 1)
  assert.equal(readFileSync(owned, 'utf8'), 'changed version')

  const second = JSON.parse(command('dry-run', run).stdout)
  const saved = JSON.parse(readFileSync(second.plan, 'utf8'))
  saved.entries = []
  writeFileSync(second.plan, JSON.stringify(saved))
  assert.equal(command('apply', run, second.sha256).status, 1)
  assert.equal(readFileSync(owned, 'utf8'), 'changed version')
  assert.equal(command('dry-run', run).status, 0)
  assert.equal(command('apply', run, second.sha256).status, 0)
  assert.equal(command('apply', run, second.sha256).status, 0)
  assert.equal(readFileSync(unknown, 'utf8'), 'unrelated')
  assert.equal(readFileSync(join(cache, 'node.zip'), 'utf8'), 'cached data')
  assert.doesNotThrow(() => readFileSync(join(run, 'resources.json')))
  assert.doesNotThrow(() => readFileSync(join(run, 'evidence', 'QA-report.md')))
  assert.throws(() => readFileSync(owned), { code: 'ENOENT' })
})

test('a redirected volatile directory cannot become a cleanup candidate', (t) => {
  const { run, protectedRoot } = fixture(t)
  const unrelated = join(protectedRoot, 'control.txt')
  writeFileSync(unrelated, 'keep')
  const volatile = join(run, 'volatile')
  rmSync(volatile, { recursive: true })
  symlinkSync(protectedRoot, volatile, process.platform === 'win32' ? 'junction' : 'dir')
  const dryRun = command('dry-run', run)
  assert.equal(dryRun.status, 1)
  assert.match(dryRun.stderr, /path-missing-or-redirected/)
  assert.equal(readFileSync(unrelated, 'utf8'), 'keep')
})

test('approved cleanup removes a leftover Unix socket without following it', {
  skip: process.platform !== 'linux'
}, async (t) => {
  const { run, root } = fixture(t)
  const socket = join(root, 'sock')
  const leftover = join(run, 'volatile', 'leftover')
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(socket, resolve))
  renameSync(socket, leftover)
  await new Promise((resolve) => server.close(resolve))
  const plan = JSON.parse(command('dry-run', run).stdout)
  assert.ok(JSON.parse(readFileSync(plan.plan, 'utf8')).entries.some(({ type }) => type === 'socket'))
  assert.equal(command('apply', run, plan.sha256).status, 0)
})

test('only unambiguous exact-target Credential Manager metadata can prove absence', () => {
  const target = 'LucidSSH/231f1890-5520-4d8d-86b1-a781d22593b5/71885257-4f83-45a7-b71b-336c569f8e3f'
  const header = `Currently stored credentials for ${target}:`
  assert.equal(credentialPresence(target, `${header}\r\n\r\n* NONE *\r\n`), false)
  assert.equal(credentialPresence(target, `${header}\r\n\r\n    Target: LegacyGeneric:target=${target}\r\n`), true)
  assert.equal(credentialPresence(target, `${header}\r\n\r\n    Target: ${target}\r\n    Type: Generic\r\n`), true)
  assert.throws(() => credentialPresence(target, `${header}\n    Target: ${target}\n    Type: Domain Password\n`),
    /credential-metadata-ambiguous/)
  for (const ambiguous of ['* NONE *', 'Target:', 'Type:']) {
    assert.throws(() => credentialPresence(target, `${header}\n${ambiguous}\nTarget: ${target}\nType: Generic\n`),
      /credential-metadata-ambiguous/)
  }
  assert.throws(() => credentialPresence(target, `${header}\n    Target: LegacyGeneric:target=LucidSSH/1\n`),
    /credential-metadata-ambiguous/)
  assert.throws(() => credentialPresence(target, 'unexpected failure'), /credential-metadata-ambiguous/)
})

test('interrupted Portable save requires witnessed attribution before authorizing removal', () => {
  assert.throws(() => removalDisposition('prepare', true, false), /interrupted-credential-ownership-unconfirmed/)
  assert.equal(removalDisposition('prepare', true, true), 'interrupted-save')
  assert.equal(removalDisposition('prepare', false, false), 'absent')
  assert.throws(() => removalDisposition('prepare', false, true), /credential-presence-mismatch/)
  assert.throws(() => removalDisposition('created', true, true), /credential-presence-mismatch/)
  assert.equal(removalDisposition('created', true, false), 'created')
})

test('interrupted authorization refuses a different plan, target or startup before checking the store', {
  skip: process.platform !== 'win32'
}, (t) => {
  const { run } = fixture(t)
  const evidence = join(run, 'evidence')
  const portable = join(run, 'volatile', 'portable')
  const resourcesPath = join(run, 'resources.json')
  const resources = JSON.parse(readFileSync(resourcesPath, 'utf8'))
  const profileId = randomUUID()
  const credentialId = randomUUID()
  const started = '2026-01-01T10:00:00Z'
  writeFileSync(resourcesPath, JSON.stringify({ ...resources, launch: { portableProfileId: profileId, started } }))
  writeFileSync(join(portable, 'profile.id'), profileId)
  writeFileSync(join(evidence, 'launch.json'), JSON.stringify({ mode: 'portable', appDir: portable }))
  writeFileSync(join(evidence, 'protected-stopped.json'), JSON.stringify({ status: 'PASS' }))
  const db = new DatabaseSync(join(portable, 'hosts.db'))
  db.exec('CREATE TABLE hosts(id INTEGER, credential_id TEXT)')
  db.prepare('INSERT INTO hosts VALUES(1, ?)').run(credentialId)
  db.close()
  const authorize = (sha) => command('credential', run, 'authorize-removal', '1', sha, 'confirmed-interrupted-save')
  const receiptPath = join(run, 'owned-credential.json')
  const receipt = {
    hostId: '1', state: 'prepare', target: `LucidSSH/${profileId}/${randomUUID()}`,
    absentAt: '2026-01-01T10:01:00Z', portableStarted: '2026-01-01T09:00:00Z'
  }
  writeFileSync(receiptPath, JSON.stringify(receipt))
  const plan = JSON.parse(command('dry-run', run).stdout)
  assert.match(authorize('0'.repeat(64)).stderr, /cleanup-plan-changed/)
  assert.match(authorize(plan.sha256).stderr, /credential-receipt-mismatch/)
  writeFileSync(receiptPath, JSON.stringify({ ...receipt, target: `LucidSSH/${profileId}/${credentialId}` }))
  const exact = JSON.parse(command('dry-run', run).stdout)
  assert.match(authorize(exact.sha256).stderr, /interrupted-credential-absence-not-recorded/)
  assert.throws(() => readFileSync(join(evidence, 'credential-removal-approved.json')), { code: 'ENOENT' })
})

test('cleanup does not adopt a run created under the old credential protocol', (t) => {
  const { run } = fixture(t)
  const path = join(run, 'resources.json')
  const resources = JSON.parse(readFileSync(path, 'utf8'))
  writeFileSync(path, JSON.stringify({ ...resources, schema: 1 }))
  const result = command('dry-run', run)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /run-identity-mismatch/)
})

test('SSH stand accounting rejects foreign records and never stores secrets', (t) => {
  const { run } = fixture(t)
  const runId = basename(run)
  const base = {
    containerId: 'a'.repeat(64), containerName: `lucidssh-qa-${runId}`,
    dockerContext: 'desktop-linux', dockerEndpoint: 'npipe:////./pipe/dockerDesktopLinuxEngine',
    daemonId: '01234567-abcd-4567-abcd-0123456789ab',
    labels: { project: 'lucidssh-qa', runId },
    imageId: `sha256:${'b'.repeat(64)}`,
    recipeSha256: 'd'.repeat(64), endpoint: { host: '127.0.0.1', port: 23456 }
  }
  const record = (payload) => command('ssh-record', run, Buffer.from(JSON.stringify(payload)).toString('base64'))
  const created = record({ state: 'created', ...base })
  assert.equal(created.status, 0, created.stderr)
  assert.equal(JSON.parse(command('ssh-get', run).stdout).state, 'created')
  assert.match(record({ state: 'created', ...base }).stderr, /ssh-record-exists/)

  const ready = {
    state: 'ready', fingerprint: `SHA256:${'A'.repeat(43)}`, verifiedAt: '2026-12-15T10:00:00.000Z',
    clientKeyPath: 'volatile/ssh/client_ed25519', passwordFile: 'volatile/ssh/synthetic-password',
    unprivilegedUid: 10001, username: 'qa', verifiedAuth: ['password', 'key']
  }
  assert.match(record(ready).stderr, /ssh-stand-file-missing/)
  writeFileSync(join(run, 'volatile', 'ssh', 'client_ed25519'), 'synthetic key')
  writeFileSync(join(run, 'volatile', 'ssh', 'synthetic-password'), 'synthetic password')
  assert.match(record({ ...ready, secret: 'must-not-be-written' }).stderr, /invalid-ssh-record/)
  assert.doesNotMatch(readFileSync(join(run, 'resources.json'), 'utf8'), /must-not-be-written/)
  assert.equal(record(ready).status, 0)
  const plan = JSON.parse(command('dry-run', run).stdout)
  const saved = JSON.parse(readFileSync(plan.plan, 'utf8'))
  assert.equal(saved.containers.length, 1)
  assert.equal(saved.containers[0].id, base.containerId)
  assert.equal(saved.containers[0].context, base.dockerContext)
  assert.deepEqual(saved.containers[0].labels, base.labels)
  assert.equal(saved.containers[0].fingerprint, ready.fingerprint)
  assert.equal(record({ state: 'removed' }).status, 0)
  const after = JSON.parse(command('dry-run', run).stdout)
  assert.deepEqual(JSON.parse(readFileSync(after.plan, 'utf8')).containers, [])
})

test('SSH provisioning records intent before a container ID is available', (t) => {
  const { run } = fixture(t)
  const runId = basename(run)
  const intent = {
    state: 'allocating', containerId: null, containerName: `lucidssh-qa-${runId}`,
    dockerContext: 'desktop-linux', dockerEndpoint: 'npipe:////./pipe/dockerDesktopLinuxEngine',
    daemonId: '01234567-abcd-4567-abcd-0123456789ab',
    labels: { project: 'lucidssh-qa', runId },
    imageId: `sha256:${'b'.repeat(64)}`,
    recipeSha256: 'd'.repeat(64), endpoint: { host: '127.0.0.1', port: 23456 }
  }
  const recorded = command('ssh-record', run, Buffer.from(JSON.stringify(intent)).toString('base64'))
  assert.equal(recorded.status, 0, recorded.stderr)
  assert.equal(JSON.parse(command('ssh-get', run).stdout).state, 'allocating')
  const resourcesPath = join(run, 'resources.json')
  const context = {
    run, resourcesPath, evidence: join(run, 'evidence'), resources: JSON.parse(readFileSync(resourcesPath, 'utf8'))
  }
  const id = 'a'.repeat(64)
  const created = {
    Id: id, Name: `/${intent.containerName}`, Image: intent.imageId,
    Config: { Labels: intent.labels },
    HostConfig: { Privileged: false, NetworkMode: 'bridge',
      PortBindings: { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: '23456' }] } },
    State: { Running: false }
  }
  let present = true
  const api = {
    identify: () => ({ endpoint: intent.dockerEndpoint, daemonId: intent.daemonId }),
    inspect: (_endpoint, handle) => present && [intent.containerName, id].includes(handle) ? created : null,
    remove: (_endpoint, handle) => { assert.equal(handle, id); present = false }
  }
  assert.throws(() => sshContainerPlan(context, {
    ...api, inspect: () => ({ ...created, Config: { Labels: { ...intent.labels, runId: 'foreign' } } })
  }), /ssh-container-mismatch/)
  const plan = sshContainerPlan(context, api)
  assert.equal(plan[0].id, id)
  assert.equal(plan[0].state, 'allocating')
  removeSshContainers(context, plan, api)
  assert.equal(context.resources.ssh.state, 'removed')
  assert.equal(context.resources.ssh.containerId, id)
})

test('SSH provisioning refuses an identically spelled path on a different mount', (t) => {
  const { run } = fixture(t)
  const sshDirectory = join(run, 'volatile', 'ssh')
  assert.equal(checkSshDirectory(run, owner, []), sshDirectory)
  assert.throws(() => checkSshDirectory(run, owner, [sshDirectory]), /mounted-path/)
})

test('SSH cleanup recovers a network created before its ID was recorded and refuses foreign endpoints', (t) => {
  const { run } = fixture(t)
  const runId = basename(run)
  const name = `lucidssh-qa-${runId}`
  const daemon = { endpoint: 'unix:///var/run/docker.sock', daemonId: '01234567-abcd-4567-abcd-0123456789ab' }
  const labels = { project: 'lucidssh-qa', runId }
  const metadata = {
    state: 'allocating', containerName: name, containerId: null, networkId: null, networkGateway: null,
    dockerContext: 'default', dockerEndpoint: daemon.endpoint, daemonId: daemon.daemonId, labels,
    imageId: `sha256:${'b'.repeat(64)}`, recipeSha256: 'd'.repeat(64), endpoint: { host: '127.0.0.1', port: 23456 }
  }
  assert.equal(command('ssh-record', run, Buffer.from(JSON.stringify(metadata)).toString('base64')).status, 0)
  const resourcesPath = join(run, 'resources.json')
  const context = {
    run, resourcesPath, evidence: join(run, 'evidence'), resources: JSON.parse(readFileSync(resourcesPath, 'utf8'))
  }
  const id = 'a'.repeat(64)
  let present = true
  const network = {
    Id: id, Name: name, Labels: labels, Driver: 'bridge', Scope: 'local', Internal: false, EnableIPv6: false,
    IPAM: { Config: [{ Gateway: '172.22.0.1' }] },
    Options: {
      'com.docker.network.bridge.enable_icc': 'false',
      'com.docker.network.bridge.gateway_mode_ipv4': 'nat',
      'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1'
    }
  }
  const api = {
    identify: () => daemon,
    inspectNetwork: (_endpoint, handle) => present && [name, id].includes(handle) ? network : null,
    removeNetwork: (_endpoint, handle) => { assert.equal(handle, id); present = false }
  }
  const plan = sshNetworkPlan(context, null, api)
  assert.equal(plan[0].id, id)
  const inFlight = {
    ...context, resources: {
      ...context.resources, ssh: { ...metadata, networkId: id, networkGateway: '172.22.0.1', containerRequested: true }
    }
  }
  assert.deepEqual(sshNetworkPlan(inFlight, null, api), [])
  assert.equal(present, true)
  const advance = (payload) => command('ssh-record', run, Buffer.from(JSON.stringify(payload)).toString('base64'))
  assert.equal(advance({ state: 'network-created', networkId: id, networkGateway: '172.22.0.1' }).status, 0)
  assert.equal(advance({ state: 'container-refused' }).status, 1)
  assert.equal(advance({ state: 'container-requested' }).status, 0)
  assert.equal(advance({ state: 'container-refused' }).status, 0)
  inFlight.resources = JSON.parse(readFileSync(resourcesPath, 'utf8'))
  assert.equal(sshNetworkPlan(inFlight, null, api)[0].id, id)
  // Restore the pre-acknowledgment view to exercise recovery of the original network intent.
  assert.throws(() => removeSshNetworks(context, plan, {
    ...api, inspectNetwork: () => ({ ...network, Containers: { foreign: {} } })
  }), /ssh-network-mismatch/)
  assert.equal(present, true)
  assert.throws(() => removeSshNetworks(context, plan, {
    ...api, removeNetwork(endpoint, handle) {
      api.removeNetwork(endpoint, handle)
      throw new Error('interrupted after delete')
    }
  }), /interrupted after delete/)
  assert.equal(JSON.parse(readFileSync(resourcesPath, 'utf8')).ssh.networkId, id)
  removeSshNetworks(context, sshNetworkPlan(context, null, api), api)
  assert.equal(context.resources.ssh.state, 'removed')
  assert.equal(context.resources.ssh.networkId, id)
})

test('SSH image reuse only inspects the image ID returned by a local build', async (t) => {
  const { run } = fixture(t)
  const daemon = { endpoint: 'unix:///var/run/docker.sock', daemonId: '01234567-abcd-4567-abcd-0123456789ab' }
  const image = {
    Id: `sha256:${'b'.repeat(64)}`, Os: 'linux', Architecture: 'amd64',
    Config: { Entrypoint: ['/usr/local/bin/lucidssh-entrypoint'], Cmd: ['serve'] }
  }
  let builds = 0
  const api = {
    docker: (_endpoint, args) => {
      assert.equal(args[0], 'build')
      assert.equal(args.includes('-t'), false)
      builds++
      return { status: 0, stdout: image.Id }
    },
    inspect: (_endpoint, kind, id) => {
      assert.equal(kind, 'image')
      assert.equal(id, image.Id)
      return image
    }
  }
  const first = await ensureImage(run, owner, daemon, api)
  const second = await ensureImage(run, owner, daemon, api)
  assert.equal(first.id, image.Id)
  assert.equal(second.id, image.Id)
  assert.equal(builds, 1)
  await assert.rejects(ensureImage(run, owner, daemon, {
    ...api, inspect: () => ({ ...image, Id: `sha256:${'c'.repeat(64)}` })
  }), /image-identity-mismatch/)
})

test('SSH stand accounting refuses mismatched labels and paths', (t) => {
  const { run } = fixture(t)
  const runId = basename(run)
  const base = {
    state: 'created', containerId: 'a'.repeat(64), containerName: `lucidssh-qa-${runId}`,
    dockerContext: 'desktop-linux', dockerEndpoint: 'unix:///var/run/docker.sock',
    daemonId: '01234567-abcd-4567-abcd-0123456789ab',
    labels: { project: 'lucidssh-qa', runId },
    imageId: `sha256:${'b'.repeat(64)}`,
    recipeSha256: 'd'.repeat(64), endpoint: { host: '127.0.0.1', port: 23456 }
  }
  const record = (payload) => command('ssh-record', run, Buffer.from(JSON.stringify(payload)).toString('base64'))
  assert.match(record({ ...base, labels: { project: 'lucidssh-qa', runId: 'other' } }).stderr, /invalid-ssh-record/)
  assert.match(record({ ...base, dockerEndpoint: 'tcp://127.0.0.1:2375' }).stderr, /invalid-ssh-record/)
  assert.match(record({ ...base, dockerEndpoint: 'unix://host/socket' }).stderr, /invalid-ssh-record/)
  assert.match(record({ ...base, endpoint: { host: '0.0.0.0', port: 23456 } }).stderr, /invalid-ssh-record/)
  assert.match(record({ ...base, labels: { project: 'lucidssh-qa', runId, extra: 'x' } }).stderr, /invalid-ssh-record/)
  assert.equal(command('ssh-get', run).stdout.trim(), 'null')
})

test('SSH cleanup removes only the exact owned container and refuses a changed one', (t) => {
  const setup = () => {
    const { run } = fixture(t)
    const runId = basename(run)
    const base = {
      state: 'created', containerId: 'a'.repeat(64), containerName: `lucidssh-qa-${runId}`,
      dockerContext: 'desktop-linux', dockerEndpoint: 'npipe:////./pipe/dockerDesktopLinuxEngine',
      daemonId: '01234567-abcd-4567-abcd-0123456789ab',
      labels: { project: 'lucidssh-qa', runId },
      imageId: `sha256:${'b'.repeat(64)}`,
      recipeSha256: 'd'.repeat(64), endpoint: { host: '127.0.0.1', port: 23456 }
    }
    const encoded = Buffer.from(JSON.stringify(base)).toString('base64')
    assert.equal(command('ssh-record', run, encoded).status, 0)
    const resourcesPath = join(run, 'resources.json')
    const context = {
      run, resourcesPath, evidence: join(run, 'evidence'),
      resources: JSON.parse(readFileSync(resourcesPath, 'utf8'))
    }
    const item = {
      id: base.containerId, name: base.containerName, context: base.dockerContext,
      dockerEndpoint: base.dockerEndpoint, daemonId: base.daemonId, labels: base.labels, imageId: base.imageId,
      endpoint: base.endpoint, fingerprint: null, state: 'created'
    }
    const inspect = {
      Id: base.containerId, Name: `/${base.containerName}`, Image: base.imageId,
      Config: { Labels: base.labels, ExposedPorts: { '22/tcp': {} } },
      HostConfig: {
        PortBindings: { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: String(base.endpoint.port) }] },
        Privileged: false, NetworkMode: 'bridge', PublishAllPorts: false, Binds: []
      },
      Mounts: [], NetworkSettings: { Ports: {} }, State: { Running: false }
    }
    return { base, context, item, inspect }
  }

  const owned = setup()
  assert.throws(() => removeSshContainers(owned.context, [owned.item], {
    identify: () => ({ endpoint: 'npipe:////./pipe/other' }),
    inspect: () => { throw new Error('must-not-inspect-unidentified-daemon') },
    remove: () => { throw new Error('must-not-remove') }
  }), /docker-daemon-changed/)
  assert.throws(() => removeSshContainers(owned.context, [owned.item], {
    identify: () => ({ endpoint: owned.base.dockerEndpoint, daemonId: 'new-daemon-with-same-socket' }),
    inspect: () => { throw new Error('must-not-inspect-unidentified-daemon') }
  }), /docker-daemon-changed/)
  assert.equal(JSON.parse(readFileSync(owned.context.resourcesPath, 'utf8')).ssh.state, 'created')
  const removed = []
  let present = true
  removeSshContainers(owned.context, [owned.item], {
    identify: () => ({ endpoint: owned.base.dockerEndpoint, daemonId: owned.base.daemonId }),
    inspect: () => present ? owned.inspect : null,
    remove: (contextName, id) => { removed.push([contextName, id]); present = false }
  })
  assert.deepEqual(removed, [[owned.base.dockerEndpoint, owned.base.containerId]])
  assert.equal(JSON.parse(readFileSync(owned.context.resourcesPath, 'utf8')).ssh.state, 'removed')

  const foreign = setup()
  const foreignRemoved = []
  const foreignInspect = globalThis.structuredClone(foreign.inspect)
  foreignInspect.HostConfig.PortBindings['22/tcp'][0].HostIp = '0.0.0.0'
  assert.throws(() => removeSshContainers(foreign.context, [foreign.item], {
    identify: () => ({ endpoint: foreign.base.dockerEndpoint, daemonId: foreign.base.daemonId }),
    inspect: () => foreignInspect,
    remove: () => foreignRemoved.push('must-not-remove')
  }), /ssh-container-mismatch/)
  assert.deepEqual(foreignRemoved, [])
  assert.equal(JSON.parse(readFileSync(foreign.context.resourcesPath, 'utf8')).ssh.state, 'created')
  removeSshContainers(foreign.context, [foreign.item], {
    identify: () => ({ endpoint: foreign.base.dockerEndpoint, daemonId: foreign.base.daemonId }),
    inspect: () => null,
    remove: () => foreignRemoved.push('must-not-remove')
  })
  assert.deepEqual(foreignRemoved, [])
  assert.equal(JSON.parse(readFileSync(foreign.context.resourcesPath, 'utf8')).ssh.state, 'removed')
})

test('main process proof requires an empty host database', (t) => {
  const { run } = fixture(t)
  const evidence = join(run, 'evidence')
  const profile = join(run, 'volatile', 'profiles', 'Chromium profile')
  const executable = join(run, 'volatile', 'work', 'synthetic-executable')
  mkdirSync(profile)
  mkdirSync(join(run, 'launch.active'))
  writeFileSync(join(run, 'launch.active', 'smoke'), '')
  writeFileSync(executable, 'synthetic binary')
  const artifactHash = command('hash', executable).stdout.trim()
  assert.match(artifactHash, /^[a-f0-9]{64}$/)
  writeFileSync(join(evidence, 'launch.json'), JSON.stringify({
    mode: 'dev', executable, artifactHash, profile, appDir: profile, flag: `--user-data-dir=${profile}`
  }))
  writeFileSync(join(profile, 'Local State'), '{}')
  const dbPath = join(profile, 'hosts.db')
  const args = ['1', 'synthetic-start', executable, 'synthetic-scope', 'main', '2']
  writeFileSync(dbPath, '')
  assert.match(command('process', run, ...args).stderr, /invalid-hosts-db/)

  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE hosts(id INTEGER, credential_id TEXT); INSERT INTO hosts(id) VALUES (1)')
  db.close()

  const result = command('process', run, ...args)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /qa-profile-must-start-without-hosts/)
  assert.throws(() => readFileSync(join(evidence, 'electron.json')), { code: 'ENOENT' })
  const empty = new DatabaseSync(dbPath)
  empty.exec('DELETE FROM hosts')
  empty.close()
  assert.equal(command('process', run, ...args).status, 0)
})
