import type { SshHost, SshWorkspace } from '@buddy-shared/spaces/linuxWorkspace'
import { shallowRef } from 'vue'

const names = shallowRef(new Map<string, string>())

export function setSshHostNames(hosts: readonly SshHost[]) {
  names.value = new Map(hosts.map(host => [host.alias, host.name ?? host.alias]))
}

export function sshHostName(workspace: SshWorkspace) {
  return names.value.get(workspace.alias) ?? workspace.name ?? workspace.alias
}
