import type { PairedDevice } from '@buddy-shared/privateNetwork/management'
import type { SshConnectionError, SshHost } from '@buddy-shared/spaces/linuxWorkspace'
import type { ConnectionNode, NodeStatus } from './connectionGraph'
import type { BuddyTranslate } from '@/i18n/buddyMessages'

export function deviceSystem(device: PairedDevice, t: BuddyTranslate) {
  if (!device.profile)
    return t('desktop.settings.devices.unknownPlatform')
  const { platform, osVersion } = device.profile
  return [platform === 'android' ? 'Android' : 'iOS', osVersion].filter(Boolean).join(' ')
}

export function mobileNode(device: PairedDevice, accepting: boolean | null, t: BuddyTranslate): ConnectionNode {
  const model = device.profile?.model ?? device.name
  const manufacturer = device.profile?.manufacturer
  const name = !manufacturer || model.toLowerCase().startsWith(manufacturer.toLowerCase())
    ? model
    : `${manufacturer[0]!.toUpperCase()}${manufacturer.slice(1)} ${model}`
  const routes = accepting && device.state === 'active' ? device.routes : []
  const status = routes.length ? 'active' : accepting && device.state === 'pending' ? 'pending' : 'idle'
  const state = t(`desktop.settings.devices.state.${device.state}`)
  const routeLabels = routes.map(({ channel }) => {
    if (channel === 'tailscale')
      return 'Tailscale'
    return t(channel === 'lan' ? 'connections.localRoute' : 'desktop.settings.relay.title')
  })
  const relayNode = routes.find(route => route.channel === 'relay')?.node
  if (!routeLabels.length)
    routeLabels.push(t(accepting === null ? 'desktop.settings.devices.unknownValue' : accepting ? 'connections.disconnected' : 'connections.paused'))
  return {
    id: `mobile:${device.deviceId}`,
    kind: 'mobile',
    name,
    tablet: /\b(?:tablet|ipad|pad|tab)\b/i.test(`${device.name} ${model}`),
    status,
    routeLabels,
    relayNode,
    description: [state, ...routeLabels, relayNode, deviceSystem(device, t), `ID …${device.deviceId.slice(-6)}`].filter(Boolean).join(' · '),
    device,
  }
}

export interface SshTestResult {
  issue: SshConnectionError | null
  testedAt: number
}

export function sshNode(host: SshHost, testing: boolean, result: SshTestResult | undefined, t: BuddyTranslate): ConnectionNode {
  let status: NodeStatus = 'idle'
  let label = t('connections.disabled')
  if (!host.available) {
    status = 'error'
    label = t('desktop.ssh.missing')
  }
  else if (testing) {
    status = 'pending'
    label = t('connections.testing')
  }
  else if (result?.issue) {
    status = 'error'
    label = t('connectionSsh.lastFailed')
  }
  else if (host.enabled) {
    status = result ? 'active' : 'pending'
    label = t(result ? 'connectionSsh.lastPassed' : 'connections.untested')
  }
  return {
    id: `ssh:${host.alias}`,
    kind: 'ssh',
    name: host.name ?? host.alias,
    description: ['SSH', label, host.address].filter(Boolean).join(' · '),
    status,
    host,
  }
}
