import { spawnSync } from 'node:child_process'
import { realpathSync, statSync } from 'node:fs'
import { isIPv4 } from 'node:net'

const proxyVariables = ['HTTP_PROXY', 'HTTPS_PROXY', 'FTP_PROXY', 'NO_PROXY', 'ALL_PROXY']
  .flatMap((key) => [key, key.toLowerCase()])

export function withoutDockerProxies(option) {
  return proxyVariables.flatMap((key) => [option, `${key}=`])
}

export const sshNetworkOptions = {
  'com.docker.network.bridge.enable_icc': 'false',
  'com.docker.network.bridge.gateway_mode_ipv4': 'nat',
  'com.docker.network.bridge.host_binding_ipv4': '127.0.0.1'
}

function ownedLabels(labels, runId) {
  return Object.keys(labels ?? {}).length === 2 && labels.project === 'lucidssh-qa' && labels.runId === runId
}

export function validateSshNetwork(network, { name, id, runId, containerId }) {
  const gateway = network?.IPAM?.Config?.[0]?.Gateway
  const containers = Object.keys(network?.Containers ?? {})
  const valid = network?.Name === name && /^[a-f0-9]{64}$/.test(network.Id) && (!id || network.Id === id) &&
    ownedLabels(network.Labels, runId) && network.Driver === 'bridge' && network.Scope === 'local' &&
    network.Internal === false && network.EnableIPv6 === false && network.IPAM?.Config?.length === 1 &&
    isIPv4(gateway) && Object.entries(sshNetworkOptions).every(([key, value]) => network.Options?.[key] === value) &&
    !network.Options?.['com.docker.network.bridge.trusted_host_interfaces'] &&
    containers.every((id) => id === containerId)
  if (!valid) throw new Error('ssh-network-mismatch')
  return gateway
}

export function isLocalDockerEndpoint(value) {
  return typeof value === 'string' && value.length <= 512 &&
    Array.from(value).every((character) => character.charCodeAt(0) >= 32) &&
    /^(?:unix:\/\/\/(?:(?:var\/)?run|run\/user\/[0-9]+)\/docker\.sock|npipe:\/\/\/\/\.\/pipe\/(?:docker_engine|dockerDesktopLinuxEngine))$/u.test(value)
}

function isPlatformDockerSocket(endpoint) {
  if (!isLocalDockerEndpoint(endpoint)) return false
  if (process.platform === 'win32') return endpoint.startsWith('npipe:')
  if (!endpoint.startsWith('unix:')) return false
  const uid = process.getuid()
  const actual = realpathSync(endpoint.slice('unix://'.length))
  const socket = statSync(actual)
  return socket.isSocket() && (
    (actual === '/run/docker.sock' && socket.uid === 0) ||
    (actual === `/run/user/${uid}/docker.sock` && socket.uid === uid) ||
    (actual === '/mnt/wsl/docker-desktop/shared-sockets/guest-services/docker.sock' && socket.uid === 0)
  )
}

export function dockerCommand(args, { input, timeout = 60000, allowFailure = false } = {}) {
  const result = spawnSync('docker', args, {
    encoding: 'utf8', input, windowsHide: true, timeout, maxBuffer: 4 * 1024 * 1024
  })
  if (result.error) {
    throw new Error(result.error.code === 'ENOENT' ? 'docker-not-installed' : 'docker-command-failed')
  }
  if (result.status !== 0 && !allowFailure) throw new Error('docker-command-failed')
  return result
}

export function identifyDocker(contextName) {
  for (const key of ['DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_TLS_VERIFY', 'DOCKER_CERT_PATH',
    'BUILDX_BUILDER', 'BUILDKIT_HOST', 'DOCKER_API_VERSION']) {
    if (process.env[key]) throw new Error('docker-environment-override')
  }
  contextName ??= dockerCommand(['context', 'show']).stdout.trim()
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(contextName)) throw new Error('invalid-docker-context')
  const context = dockerCommand(['context', 'inspect', contextName])
  const endpoint = JSON.parse(context.stdout)?.[0]?.Endpoints?.docker?.Host
  if (!isPlatformDockerSocket(endpoint)) throw new Error('docker-context-not-local')
  const daemonId = dockerAt(endpoint, ['info', '--format', '{{.ID}}']).stdout.trim()
  if (!/^[A-Za-z0-9:-]{16,128}$/.test(daemonId)) throw new Error('docker-daemon-unidentified')
  return { contextName, endpoint, daemonId }
}

export function dockerAt(endpoint, args, options) {
  return dockerCommand(['--host', endpoint, ...args], options)
}

export function inspectDocker(endpoint, kind, id) {
  const result = dockerAt(endpoint, [kind, 'inspect', id], { allowFailure: true, timeout: 15000 })
  if (result.status !== 0) {
    const missing = kind === 'network' ? /network .+ not found/i : /no such (?:container|object|image)/i
    if (missing.test(result.stderr ?? '')) return null
    throw new Error(`ssh-${kind}-inspect-failed`)
  }
  const entities = JSON.parse(result.stdout)
  if (!Array.isArray(entities) || entities.length !== 1) throw new Error(`ssh-${kind}-inspect-failed`)
  return entities[0]
}

export function validateInspect(inspect, expected) {
  const port = '22/tcp'
  const matches = (ports) => Object.keys(ports ?? {}).length === 1 &&
    Array.isArray(ports[port]) && ports[port].length === 1 &&
    ports[port][0]?.HostIp === '127.0.0.1' && ports[port][0]?.HostPort === String(expected.port)
  const published = inspect?.NetworkSettings?.Ports
  const running = inspect?.State?.Running === true
  const exposed = inspect?.Config?.ExposedPorts
  const network = expected.networkName ?? 'bridge'
  const networks = inspect?.NetworkSettings?.Networks
  const attachment = networks?.[network] ?? (!running ? networks?.[expected.networkId] : undefined)
  const singleExpectedNetwork = Object.keys(networks ?? {}).length === 1 &&
    (attachment?.NetworkID === expected.networkId ||
      (!running && attachment?.NetworkID === '' && attachment.EndpointID === ''))
  const ok = inspect?.Id === expected.id && inspect?.Name === `/${expected.name}` &&
    inspect?.Image === expected.imageId && ownedLabels(inspect?.Config?.Labels, expected.runId) &&
    Object.keys(exposed ?? {}).every((key) => key === port) &&
    inspect?.HostConfig?.Privileged === false &&
    [network, expected.networkId].filter(Boolean).includes(inspect?.HostConfig?.NetworkMode) &&
    (!expected.networkId || (!running && !Object.keys(networks ?? {}).length) || singleExpectedNetwork) &&
    (!expected.networkId || (inspect?.HostConfig?.CapAdd?.length === 1 &&
      /^(?:CAP_)?NET_ADMIN$/.test(inspect.HostConfig.CapAdd[0]) &&
      inspect?.HostConfig?.CapDrop?.some((capability) => /^(?:CAP_)?NET_RAW$/.test(capability)) &&
      inspect?.HostConfig?.SecurityOpt?.includes('no-new-privileges') &&
      inspect?.Config?.Cmd?.length === 2 && inspect.Config.Cmd[0] === 'serve' &&
      inspect.Config.Cmd[1] === expected.gateway)) &&
    inspect?.HostConfig?.PublishAllPorts !== true &&
    !inspect?.HostConfig?.Binds?.length && !inspect?.Mounts?.length &&
    (inspect?.Config?.Env ?? []).every((entry) => {
      const key = entry.split('=', 1)[0]
      return !proxyVariables.includes(key) || entry === `${key}=`
    }) &&
    matches(inspect?.HostConfig?.PortBindings) &&
    (running ? matches(published) : !Object.keys(published ?? {}).length || matches(published)) &&
    (!expected.requireRunning || running)
  if (!ok) throw new Error('ssh-container-mismatch')
}
