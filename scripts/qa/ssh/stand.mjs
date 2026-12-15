// Disposable OpenSSH stand for one QA run: image reuse, loopback-only container, proofs.
import { Buffer } from 'node:buffer'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer, connect as netConnect } from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { clearTimeout, setTimeout } from 'node:timers'
import { fileURLToPath } from 'node:url'
import {
  dockerAt as docker, identifyDocker, inspectDocker, isLocalDockerEndpoint, sshNetworkOptions,
  validateInspect, validateSshNetwork, withoutDockerProxies
} from './docker.mjs'
import { checkSshDirectory, useSshImage, withSshRunLock } from '../run-evidence.mjs'

export { isLocalDockerEndpoint as isLoopbackEndpoint, validateInspect }

const recipeDir = dirname(fileURLToPath(import.meta.url))
const evidenceScript = resolve(recipeDir, '..', 'run-evidence.mjs')
const sshUser = 'qa'
const recipeSha256 = createHash('sha256')
  .update(readFileSync(join(recipeDir, 'Dockerfile')))
  .update(readFileSync(join(recipeDir, 'entrypoint.sh')))
  .digest('hex')

function fail(reason) {
  throw Object.assign(new Error(reason), { code: reason })
}

export function parseEngineVersion(value) {
  const match = typeof value === 'string' && /^(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?$/.exec(value.trim())
  return match ? match.slice(1, 4).map(Number) : null
}

export function isSupportedEngineVersion(value) {
  const version = parseEngineVersion(value)
  return !!version && (version[0] > 28 || version[0] === 28)
}

export function fingerprintFromRawKey(key) {
  return `SHA256:${createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`
}

export function fingerprintFromOpenSshPublicKey(line) {
  const parts = typeof line === 'string' ? line.trim().split(/\s+/) : []
  if (parts.length < 2 || parts[0] !== 'ssh-ed25519') fail('invalid-host-public-key')
  const raw = Buffer.from(parts[1], 'base64')
  if (!raw.length || !/^[A-Za-z0-9+/]+={0,2}$/.test(parts[1]) ||
      raw.toString('base64').replace(/=+$/, '') !== parts[1].replace(/=+$/, '')) {
    fail('invalid-host-public-key')
  }
  return fingerprintFromRawKey(raw)
}

function evidence(...args) {
  const result = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', evidenceScript, ...args], {
    encoding: 'utf8', windowsHide: true, timeout: 30000
  })
  if (result.status !== 0) {
    let reason = 'ssh-evidence-failed'
    try { reason = JSON.parse(result.stderr).reason || reason } catch { /* sanitized fallback */ }
    fail(/^[a-z0-9-]+$/i.test(reason) ? reason : 'ssh-evidence-failed')
  }
  return result.stdout.trim()
}

function resolveDocker() {
  const daemon = identifyDocker()
  const versionInfo = docker(daemon.endpoint, ['version', '--format', '{{json .Server}}'], { allowFailure: true })
  if (versionInfo.status !== 0) fail('docker-daemon-unavailable')
  let server
  try { server = JSON.parse(versionInfo.stdout) } catch { fail('docker-daemon-unavailable') }
  if (!parseEngineVersion(server?.Version)) fail('docker-version-unknown')
  if (!isSupportedEngineVersion(server.Version)) fail('docker-engine-too-old')
  if (server.Os !== 'linux' || !['amd64', 'x86_64'].includes(server.Arch)) fail('docker-platform-unsupported')
  return { ...daemon, serverVersion: server.Version }
}

function validateImage(image) {
  const entrypoint = image?.Config?.Entrypoint
  const cmd = image?.Config?.Cmd
  if (!/^sha256:[a-f0-9]{64}$/.test(image?.Id ?? '') || image?.Os !== 'linux' ||
      !['amd64', 'x86_64'].includes(image?.Architecture) ||
      !Array.isArray(entrypoint) || entrypoint.length !== 1 ||
      entrypoint[0] !== '/usr/local/bin/lucidssh-entrypoint' ||
      !Array.isArray(cmd) || cmd.length !== 1 || cmd[0] !== 'serve') {
    fail('image-identity-mismatch')
  }
}

export async function ensureImage(run, owner, { endpoint, daemonId }, api = { docker, inspect: inspectDocker }) {
  const id = await useSshImage(run, owner, daemonId, recipeSha256, (savedId) => {
    let id = savedId
    let image = id && api.inspect(endpoint, 'image', id)
    if (!image) {
      const build = api.docker(endpoint, ['build', '--quiet', '--pull=false',
        ...withoutDockerProxies('--build-arg'), recipeDir], {
        allowFailure: true, timeout: 600000
      })
      if (build.status !== 0) fail('image-build-failed')
      id = build.stdout.trim()
      if (!/^sha256:[a-f0-9]{64}$/.test(id)) fail('image-build-id-invalid')
      image = api.inspect(endpoint, 'image', id)
    }
    if (image?.Id !== id) fail('image-identity-mismatch')
    validateImage(image)
    return id
  })
  return { id, recipeSha256 }
}

function sshKeygenPath() {
  if (process.platform === 'win32') {
    const system = 'C:\\Windows\\System32\\OpenSSH\\ssh-keygen.exe'
    try { lstatSync(system); return system } catch { /* fall back to PATH */ }
  }
  return 'ssh-keygen'
}

function allocatePort() {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', () => reject(Object.assign(new Error('loopback-port-allocation-failed'), {
      code: 'loopback-port-allocation-failed'
    })))
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port
      server.close((error) => error ? reject(error) : resolvePort(port))
    })
  })
}

function sleep(ms) {
  return new Promise((resolveSleep) => setTimeout(resolveSleep, ms))
}

function canConnect(host, port) {
  return new Promise((resolveConnect) => {
    const socket = netConnect({ host, port })
    const done = (value) => {
      socket.removeAllListeners()
      socket.destroy()
      resolveConnect(value)
    }
    socket.setTimeout(1000)
    socket.once('connect', () => done(true))
    socket.once('timeout', () => done(false))
    socket.once('error', () => done(false))
  })
}

async function waitForPort(host, port, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await canConnect(host, port)) return
    await sleep(150)
  }
  fail('loopback-unreachable')
}

export async function sshProbe({ host, port, fingerprint, password, privateKey }, Client, timeoutMs = 15000) {
  Client ??= (await import('ssh2')).Client
  return await new Promise((resolveProbe, reject) => {
    const client = new Client()
    let hostVerified = false
    let settled = false
    const finish = (error, value) => {
      if (settled) return
      settled = true
      clearTimeout(deadline)
      try { client.end() } catch { /* already closed */ }
      if (error) reject(error)
      else resolveProbe(value)
    }
    const deadline = setTimeout(() => finish(new Error('ssh-probe-timeout')), timeoutMs)
    client.on('ready', () => {
      if (!hostVerified) return finish(Object.assign(new Error('host-key-verification-failed'), {
        code: 'host-key-verification-failed'
      }))
      client.exec('id -u; id -un', (error, stream) => {
        if (error) return finish(Object.assign(new Error('ssh-exec-failed'), { code: 'ssh-exec-failed' }))
        let output = ''
        stream.on('data', (chunk) => { output += chunk.toString() })
        stream.stderr.on('data', () => {})
        stream.on('error', () => finish(Object.assign(new Error('ssh-exec-failed'), { code: 'ssh-exec-failed' })))
        stream.on('close', () => {
          const lines = output.trim().split(/\r?\n/)
          if (lines.length !== 2 || !/^\d+$/.test(lines[0]) || lines[1] !== sshUser) {
            return finish(Object.assign(new Error('ssh-account-proof-failed'), { code: 'ssh-account-proof-failed' }))
          }
          finish(null, { uid: Number(lines[0]), username: lines[1] })
        })
      })
    })
    client.on('error', () => {
      if (!hostVerified) finish(Object.assign(new Error('host-key-verification-failed'), {
        code: 'host-key-verification-failed'
      }))
      else finish(Object.assign(new Error(password !== undefined ? 'ssh-password-auth-failed' : 'ssh-key-auth-failed'), {
        code: password !== undefined ? 'ssh-password-auth-failed' : 'ssh-key-auth-failed'
      }))
    })
    client.on('close', () => {
      if (!settled) finish(Object.assign(new Error('ssh-auth-failed'), { code: 'ssh-auth-failed' }))
    })
    try {
      client.connect({
        host, port, username: sshUser,
        ...(password !== undefined ? { password } : { privateKey }),
        algorithms: { serverHostKey: ['ssh-ed25519'] },
        hostVerifier: (key) => {
          hostVerified = fingerprintFromRawKey(key) === fingerprint
          return hostVerified
        },
        readyTimeout: 12000,
        tryKeyboard: false
      })
    } catch {
      finish(Object.assign(new Error('ssh-connect-failed'), { code: 'ssh-connect-failed' }))
    }
  })
}

export async function probeHostKey(host, port, fingerprint, Client) {
  Client ??= (await import('ssh2')).Client
  await new Promise((resolveProbe, reject) => {
    const client = new Client()
    let verified = false
    let settled = false
    const finish = (error) => {
      if (settled) return
      settled = true
      try { client.end() } catch { /* already closed */ }
      if (error) reject(error)
      else resolveProbe()
    }
    const failed = () => finish(new Error('host-key-verification-failed'))
    client.once('handshake', () => verified ? finish(null) : failed())
    client.on('error', failed)
    client.once('close', failed)
    try {
      client.connect({
        host, port, username: sshUser, authHandler: () => false,
        algorithms: { serverHostKey: ['ssh-ed25519'] },
        hostVerifier: (key) => {
          verified = fingerprintFromRawKey(key) === fingerprint
          return verified
        },
        readyTimeout: 8000,
        tryKeyboard: false
      })
    } catch {
      failed()
    }
  })
}

function record(run, owner, payload) {
  const encoded = Buffer.from(JSON.stringify(payload)).toString('base64')
  return JSON.parse(evidence('ssh-record', run, owner, encoded))
}

function confirmIsolation(dockerInfo, { networkId, networkName, runId, id, gateway }) {
  const inspect = inspectDocker(dockerInfo.endpoint, 'network', networkId)
  const actualGateway = validateSshNetwork(inspect, { name: networkName, id: networkId, runId, containerId: id })
  if (actualGateway !== gateway || !inspect.Containers?.[id]) fail('ssh-network-mismatch')
  const checked = docker(dockerInfo.endpoint, [
    'exec', id, '/usr/local/bin/lucidssh-entrypoint', 'check-isolation'
  ], { allowFailure: true, timeout: 10000 })
  if (checked.status !== 0) fail('ssh-network-filter-unverified')
}

async function start(run, owner) {
  const existing = JSON.parse(evidence('ssh-get', run, owner))
  if (existing) fail('ssh-record-exists')
  const sshDir = checkSshDirectory(run, owner)
  const dockerInfo = resolveDocker()
  const image = await ensureImage(run, owner, dockerInfo)
  const runId = run.split(/[\\/]/).pop()
  const name = `lucidssh-qa-${runId}`
  const clientKeyPath = join(sshDir, 'client_ed25519')
  const clientPublicPath = `${clientKeyPath}.pub`
  const passwordPath = join(sshDir, 'synthetic-password')
  for (const file of [clientKeyPath, clientPublicPath, passwordPath]) {
    try { lstatSync(file); fail('ssh-secret-file-exists') } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  let password = randomBytes(24).toString('base64url')
  let expected
  try {
    writeFileSync(passwordPath, password, { flag: 'wx', mode: 0o600 })
    const keygen = spawnSync(sshKeygenPath(), ['-q', '-t', 'ed25519', '-N', '', '-C', 'lucidssh-qa', '-f', clientKeyPath], {
      encoding: 'utf8', windowsHide: true, timeout: 15000
    })
    if (keygen.error || keygen.status !== 0) fail('client-key-generation-failed')
    let clientPublicKey
    try {
      clientPublicKey = readFileSync(clientPublicPath, 'utf8').trim()
      fingerprintFromOpenSshPublicKey(clientPublicKey)
    } catch {
      fail('client-key-generation-failed')
    }
    const port = await allocatePort()
    if (inspectDocker(dockerInfo.endpoint, 'container', name) ||
        inspectDocker(dockerInfo.endpoint, 'network', name)) fail('ssh-resource-name-exists')
    record(run, owner, {
      state: 'allocating', containerId: null, containerName: name,
      networkId: null, networkGateway: null,
      dockerContext: dockerInfo.contextName, dockerEndpoint: dockerInfo.endpoint, daemonId: dockerInfo.daemonId,
      labels: { project: 'lucidssh-qa', runId },
      imageId: image.id, recipeSha256: image.recipeSha256,
      endpoint: { host: '127.0.0.1', port }
    })
    const network = docker(dockerInfo.endpoint, [
      'network', 'create', '--driver', 'bridge', '--ipv6=false',
      ...Object.entries(sshNetworkOptions).flatMap(([key, value]) => ['--opt', `${key}=${value}`]),
      '--label', 'project=lucidssh-qa', '--label', `runId=${runId}`, name
    ])
    const networkId = network.stdout.trim()
    if (!/^[a-f0-9]{64}$/.test(networkId)) fail('network-id-invalid')
    const gateway = validateSshNetwork(inspectDocker(dockerInfo.endpoint, 'network', networkId), {
      name, id: networkId, runId
    })
    record(run, owner, { state: 'network-created', networkId, networkGateway: gateway })
    record(run, owner, { state: 'container-requested' })
    const created = docker(dockerInfo.endpoint, [
      'create', '--name', name,
      '--label', 'project=lucidssh-qa', '--label', `runId=${runId}`,
      '--network', networkId, '--tmpfs', '/run:rw,mode=755',
      '--cap-add', 'NET_ADMIN', '--cap-drop', 'NET_RAW', '--security-opt', 'no-new-privileges',
      ...withoutDockerProxies('--env'),
      '-p', `127.0.0.1:${port}:22`, image.id, 'serve', gateway
    ], { allowFailure: true })
    if (created.status !== 0) {
      // Transport failures have no definitive reply; leave the intent pending in that case.
      if (/^(?:docker: )?Error response from daemon:/im.test(created.stderr) &&
          !inspectDocker(dockerInfo.endpoint, 'container', name)) {
        record(run, owner, { state: 'container-refused' })
      }
      fail(/conflict|already in use/i.test(`${created.stdout}\n${created.stderr}`)
        ? 'container-name-exists' : 'container-create-failed')
    }
    const containerId = created.stdout.trim()
    if (!/^[a-f0-9]{64}$/.test(containerId)) fail('container-id-invalid')
    expected = { id: containerId, name, imageId: image.id, runId, port, networkId, networkName: name, gateway }
    const createdInspect = inspectDocker(dockerInfo.endpoint, 'container', containerId)
    if (!createdInspect) fail('container-missing')
    validateInspect(createdInspect, expected)
    record(run, owner, { state: 'created', containerId })
    const started = docker(dockerInfo.endpoint, ['start', containerId], { allowFailure: true, timeout: 30000 })
    if (started.status !== 0) fail('container-start-failed')
    const deadline = Date.now() + 20000
    let ready = false
    while (Date.now() < deadline) {
      const check = docker(dockerInfo.endpoint, [
        'exec', containerId, 'test', '-f', '/run/lucidssh-qa/host-key.ready'
      ], { allowFailure: true, timeout: 5000 })
      if (check.status === 0) { ready = true; break }
      await sleep(150)
    }
    if (!ready) fail('container-not-ready')
    confirmIsolation(dockerInfo, expected)
    const publicKeyResult = docker(dockerInfo.endpoint, [
      'exec', containerId, 'cat', '/run/lucidssh-qa/host/ssh_host_ed25519_key.pub'
    ], { allowFailure: true, timeout: 10000 })
    if (publicKeyResult.status !== 0) fail('host-key-read-failed')
    const fingerprint = fingerprintFromOpenSshPublicKey(publicKeyResult.stdout.trim())
    const passwordResult = docker(dockerInfo.endpoint, [
      'exec', '-i', containerId, '/usr/local/bin/lucidssh-entrypoint', 'set-password'
    ], { input: `${password}\n`, allowFailure: true, timeout: 15000 })
    if (passwordResult.status !== 0) fail('password-setup-failed')
    const keyResult = docker(dockerInfo.endpoint, [
      'exec', '-i', containerId, '/usr/local/bin/lucidssh-entrypoint', 'install-key'
    ], { input: `${clientPublicKey}\n`, allowFailure: true, timeout: 15000 })
    if (keyResult.status !== 0) fail('key-setup-failed')
    await waitForPort('127.0.0.1', port)
    const runningInspect = inspectDocker(dockerInfo.endpoint, 'container', containerId)
    validateInspect(runningInspect, { ...expected, requireRunning: true })
    const passwordProof = await sshProbe({
      host: '127.0.0.1', port, fingerprint, password
    })
    password = ''
    const keyProof = await sshProbe({
      host: '127.0.0.1', port, fingerprint, privateKey: readFileSync(clientKeyPath, 'utf8')
    })
    if (passwordProof.uid <= 0 || keyProof.uid <= 0 || passwordProof.uid !== keyProof.uid) {
      fail('ssh-account-not-unprivileged')
    }
    record(run, owner, {
      state: 'ready', fingerprint, verifiedAt: new Date().toISOString(),
      clientKeyPath: 'volatile/ssh/client_ed25519',
      passwordFile: 'volatile/ssh/synthetic-password',
      unprivilegedUid: keyProof.uid, username: keyProof.username,
      verifiedAuth: ['password', 'key']
    })
    return {
      status: 'READY', state: 'ready', runId, containerId, containerName: name,
      dockerContext: dockerInfo.contextName, dockerEndpoint: dockerInfo.endpoint, daemonId: dockerInfo.daemonId,
      serverVersion: dockerInfo.serverVersion,
      imageId: image.id, recipeSha256: image.recipeSha256,
      networkId, networkGateway: gateway,
      endpoint: { host: '127.0.0.1', port }, fingerprint,
      clientKeyPath, passwordFile: passwordPath,
      username: keyProof.username, unprivilegedUid: keyProof.uid
    }
  } catch (error) {
    if (expected) {
      try {
        const daemon = identifyDocker(dockerInfo.contextName)
        if (daemon.endpoint !== dockerInfo.endpoint || daemon.daemonId !== dockerInfo.daemonId) fail('docker-daemon-changed')
        const inspect = inspectDocker(daemon.endpoint, 'container', expected.id)
        if (inspect?.State?.Running) {
          validateInspect(inspect, expected)
          docker(daemon.endpoint, ['stop', expected.id], { timeout: 30000 })
        }
      } catch {
        fail('ssh-container-stop-failed')
      }
    }
    throw error
  }
}

async function verify(run, owner) {
  const stand = JSON.parse(evidence('ssh-get', run, owner))
  if (!stand || stand.state !== 'ready') fail('ssh-stand-not-ready')
  const dockerInfo = resolveDocker()
  if (dockerInfo.contextName !== stand.dockerContext || dockerInfo.endpoint !== stand.dockerEndpoint ||
      dockerInfo.daemonId !== stand.daemonId) {
    fail('docker-daemon-changed')
  }
  const inspect = inspectDocker(dockerInfo.endpoint, 'container', stand.containerId)
  if (!inspect) fail('container-missing')
  if (!stand.networkId || !stand.networkGateway) fail('ssh-network-unidentified')
  const expected = {
    id: stand.containerId, name: stand.containerName, imageId: stand.imageId,
    runId: stand.labels.runId, port: stand.endpoint.port, requireRunning: true,
    networkId: stand.networkId, networkName: stand.containerName, gateway: stand.networkGateway
  }
  validateInspect(inspect, expected)
  confirmIsolation(dockerInfo, expected)
  const publicKeyResult = docker(dockerInfo.endpoint, [
    'exec', stand.containerId, 'cat', '/run/lucidssh-qa/host/ssh_host_ed25519_key.pub'
  ], { allowFailure: true, timeout: 10000 })
  if (publicKeyResult.status !== 0) fail('host-key-read-failed')
  if (fingerprintFromOpenSshPublicKey(publicKeyResult.stdout.trim()) !== stand.fingerprint) {
    fail('container-fingerprint-changed')
  }
  await probeHostKey(stand.endpoint.host, stand.endpoint.port, stand.fingerprint)
  return {
    status: 'VERIFIED', runId: run.split(/[\\/]/).pop(), containerId: stand.containerId,
    dockerContext: stand.dockerContext, dockerEndpoint: stand.dockerEndpoint,
    endpoint: stand.endpoint, fingerprint: stand.fingerprint
  }
}

async function main() {
  const [action, run, owner] = process.argv.slice(2)
  if (!['start', 'verify'].includes(action) || !run || !owner) fail('invalid-ssh-arguments')
  const result = await withSshRunLock(run, () => action === 'start' ? start(run, owner) : verify(run, owner))
  console.log(JSON.stringify(result))
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : ''
const modulePath = fileURLToPath(import.meta.url)
if (process.platform === 'win32'
  ? invokedPath.toLowerCase() === modulePath.toLowerCase()
  : invokedPath === modulePath) {
  main().catch((error) => {
    const reason = error?.code ?? error?.message
    console.error(JSON.stringify({
      status: 'BLOCKED', reason: /^[a-z0-9-]+$/i.test(reason ?? '') ? reason : 'ssh-stand-failed'
    }))
    process.exitCode = 1
  })
}
