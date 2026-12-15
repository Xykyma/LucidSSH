import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import {
  fingerprintFromOpenSshPublicKey, fingerprintFromRawKey, isLoopbackEndpoint,
  isSupportedEngineVersion, parseEngineVersion, probeHostKey, sshProbe, validateInspect
} from './stand.mjs'
import { validateSshNetwork, withoutDockerProxies } from './docker.mjs'

test('host verification fails if SSH closes before the handshake completes', async () => {
  const key = Buffer.from('synthetic public key')
  class ClosedHandshake extends EventEmitter {
    connect(options) {
      assert.equal(options.hostVerifier(key), true)
      this.emit('close')
    }

    end() {}
  }
  await assert.rejects(probeHostKey('127.0.0.1', 22, fingerprintFromRawKey(key), ClosedHandshake),
    /host-key-verification-failed/)
})

test('host verification completes on handshake without offering credentials', async () => {
  const key = Buffer.from('synthetic public key')
  let disconnected = false
  class CompletedHandshake extends EventEmitter {
    connect(options) {
      assert.equal(options.password, undefined)
      assert.equal(options.privateKey, undefined)
      assert.equal(options.authHandler(), false)
      assert.equal(options.hostVerifier(key), true)
      this.emit('handshake')
    }

    end() { disconnected = true }
  }
  await probeHostKey('127.0.0.1', 22, fingerprintFromRawKey(key), CompletedHandshake)
  assert.equal(disconnected, true)
})

test('an authenticated SSH channel that never answers cannot hold the run lock indefinitely', async () => {
  const key = Buffer.from('synthetic public key')
  let disconnected = false
  class UnresponsiveChannel extends EventEmitter {
    connect(options) {
      assert.equal(options.hostVerifier(key), true)
      this.emit('ready')
    }

    exec() {}
    end() { disconnected = true }
  }
  await assert.rejects(sshProbe({
    host: '127.0.0.1', port: 22, fingerprint: fingerprintFromRawKey(key), password: 'synthetic'
  }, UnresponsiveChannel, 20), /ssh-probe-timeout/)
  assert.equal(disconnected, true)
})

test('Docker engine must be local and at least 28.0.0', () => {
  assert.deepEqual(parseEngineVersion('29.7.2'), [29, 7, 2])
  assert.deepEqual(parseEngineVersion('28.0.0-ce'), [28, 0, 0])
  assert.equal(parseEngineVersion('not-a-version'), null)
  assert.equal(isSupportedEngineVersion('27.5.1'), false)
  assert.equal(isSupportedEngineVersion('28.0.0'), true)
  assert.equal(isSupportedEngineVersion('29.7.2'), true)
  assert.equal(isSupportedEngineVersion('unknown'), false)
  assert.equal(isLoopbackEndpoint('npipe:////./pipe/dockerDesktopLinuxEngine'), true)
  assert.equal(isLoopbackEndpoint('npipe:////another-host/pipe/docker_engine'), false)
  assert.equal(isLoopbackEndpoint('unix:///var/run/docker.sock'), true)
  assert.equal(isLoopbackEndpoint('unix:///tmp/docker-relay.sock'), false)
  assert.equal(isLoopbackEndpoint('tcp://127.0.0.1:2375'), false)
  assert.equal(isLoopbackEndpoint('ssh://user@host'), false)
  assert.equal(isLoopbackEndpoint('unix://remote/socket'), false)
})

test('Docker receives explicit empty overrides for all inherited proxy variables', () => {
  const expected = [
    'HTTP_PROXY=', 'http_proxy=', 'HTTPS_PROXY=', 'https_proxy=', 'FTP_PROXY=', 'ftp_proxy=',
    'NO_PROXY=', 'no_proxy=', 'ALL_PROXY=', 'all_proxy='
  ]
  for (const option of ['--env', '--build-arg']) {
    const args = withoutDockerProxies(option)
    assert.deepEqual(args.filter((_, index) => index % 2 === 0), expected.map(() => option))
    assert.deepEqual(args.filter((_, index) => index % 2 === 1), expected)
  }
})

test('Ed25519 fingerprints bind the container public key to the network key blob', () => {
  const raw = Buffer.from('synthetic ssh-ed25519 host key blob')
  const expected = `SHA256:${createHash('sha256').update(raw).digest('base64').replace(/=+$/, '')}`
  assert.equal(fingerprintFromRawKey(raw), expected)
  assert.equal(fingerprintFromOpenSshPublicKey(`ssh-ed25519 ${raw.toString('base64')} comment`), expected)
  assert.throws(() => fingerprintFromOpenSshPublicKey(`ssh-rsa ${raw.toString('base64')}`), /invalid-host-public-key/)
  assert.throws(() => fingerprintFromOpenSshPublicKey('ssh-ed25519 !!!'), /invalid-host-public-key/)
})

test('container inspect must prove loopback-only publishing and owned identity', () => {
  const id = 'a'.repeat(64)
  const imageId = `sha256:${'b'.repeat(64)}`
  const inspect = {
    Id: id, Name: '/lucidssh-qa-run', Image: imageId,
    Config: { Labels: { project: 'lucidssh-qa', runId: 'run' }, ExposedPorts: { '22/tcp': {} } },
    HostConfig: {
      PortBindings: { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: '22022' }] },
      Privileged: false, NetworkMode: 'bridge', PublishAllPorts: false, Binds: []
    },
    Mounts: [],
    NetworkSettings: { Ports: { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: '22022' }] } },
    State: { Running: true }
  }
  const expected = { id, name: 'lucidssh-qa-run', imageId, runId: 'run', port: 22022, requireRunning: true }
  assert.doesNotThrow(() => validateInspect(inspect, expected))
  assert.doesNotThrow(() => validateInspect({ ...inspect, State: { Running: false } }, { ...expected, requireRunning: false }))
  const created = globalThis.structuredClone(inspect)
  created.State = { Running: false }
  created.NetworkSettings = { Ports: {} }
  assert.doesNotThrow(() => validateInspect(created, { ...expected, requireRunning: false }))
  assert.throws(() => validateInspect(created, expected), /ssh-container-mismatch/)
  const rejects = (change, options = expected) => assert.throws(() => validateInspect(change(globalThis.structuredClone(inspect)), options),
    /ssh-container-mismatch/)
  rejects((value) => ({ ...value, NetworkSettings: {} }))
  rejects((value) => ({ ...value, HostConfig: { ...value.HostConfig, PortBindings: { '22/tcp': [{ HostIp: '0.0.0.0', HostPort: '22022' }] } } }))
  rejects((value) => ({ ...value, HostConfig: { ...value.HostConfig, PortBindings: {
    ...value.HostConfig.PortBindings, '80/tcp': [{ HostIp: '127.0.0.1', HostPort: '22080' }]
  } } }))
  rejects((value) => ({ ...value, NetworkSettings: { Ports: { '22/tcp': [{ HostIp: '0.0.0.0', HostPort: '22022' }] } } }))
  rejects((value) => ({ ...value, HostConfig: { ...value.HostConfig, Privileged: true } }))
  rejects((value) => ({ ...value, HostConfig: { ...value.HostConfig, NetworkMode: 'host' } }))
  rejects((value) => ({ ...value, HostConfig: { ...value.HostConfig, Binds: ['/home/user:/data'] } }))
  rejects((value) => ({ ...value, Mounts: [{ Source: '/home/user' }] }))
  rejects((value) => ({ ...value, Config: { ...value.Config, Labels: { ...value.Config.Labels, recipeSha256: 'x' } } }))
  rejects((value) => ({ ...value, Config: { ...value.Config, Env: ['https_proxy=synthetic-fixture'] } }))
  rejects((value) => ({ ...value, Image: `sha256:${'f'.repeat(64)}` }))
  rejects((value) => ({ ...value, State: { Running: false } }))
  rejects((value) => value, { ...expected, port: 22023 })
})

test('SSH network must rule out shared peers and unsafe bridge settings', () => {
  const id = 'a'.repeat(64)
  const name = 'lucidssh-qa-run'
  const network = {
    Id: id, Name: name, Labels: { project: 'lucidssh-qa', runId: 'run' },
    Driver: 'bridge', Scope: 'local', Internal: false, EnableIPv6: false,
    IPAM: { Config: [{ Gateway: '172.22.0.1' }] },
    Options: {
      'com.docker.network.bridge.enable_icc': 'false',
      'com.docker.network.bridge.gateway_mode_ipv4': 'nat',
      'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1'
    }
  }
  const expected = { id, name, runId: 'run' }
  assert.equal(validateSshNetwork(network, expected), '172.22.0.1')
  assert.throws(() => validateSshNetwork({ ...network, Containers: { 'foreign-id': {} } }, expected),
    /ssh-network-mismatch/)
  assert.throws(() => validateSshNetwork({ ...network, Options: {
    ...network.Options, 'com.docker.network.bridge.gateway_mode_ipv4': 'routed'
  } }, expected), /ssh-network-mismatch/)
  assert.throws(() => validateSshNetwork({ ...network, Options: {
    ...network.Options, 'com.docker.network.bridge.trusted_host_interfaces': 'eth0'
  } }, expected), /ssh-network-mismatch/)
})

test('Docker may defer the network ID until start, but the live attachment must be exact', () => {
  const id = 'a'.repeat(64)
  const networkId = 'c'.repeat(64)
  const imageId = `sha256:${'b'.repeat(64)}`
  const name = 'lucidssh-qa-run'
  const gateway = '172.22.0.1'
  const binding = { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: '22022' }] }
  const inspect = {
    Id: id, Name: `/${name}`, Image: imageId,
    Config: { Cmd: ['serve', gateway], Labels: { project: 'lucidssh-qa', runId: 'run' } },
    HostConfig: {
      NetworkMode: networkId, Privileged: false, PortBindings: binding,
      CapAdd: ['CAP_NET_ADMIN'], CapDrop: ['CAP_NET_RAW'], SecurityOpt: ['no-new-privileges']
    },
    NetworkSettings: { Ports: {}, Networks: { [name]: { NetworkID: '', EndpointID: '' } } },
    State: { Running: false }
  }
  const expected = { id, imageId, name, networkId, networkName: name, gateway, runId: 'run', port: 22022 }
  assert.doesNotThrow(() => validateInspect(inspect, expected))
  const running = { ...inspect, State: { Running: true } }
  running.NetworkSettings = { ...inspect.NetworkSettings, Ports: binding }
  assert.throws(() => validateInspect(running, { ...expected, requireRunning: true }), /ssh-container-mismatch/)
  running.NetworkSettings = { Ports: binding, Networks: { [name]: { NetworkID: networkId } } }
  assert.doesNotThrow(() => validateInspect(running, { ...expected, requireRunning: true }))
})
