import buddyPackage from '../../package.json'

import { RELEASES_API, REPOSITORY_URL } from '../../shared/releases/repository'

export { REPOSITORY_URL } from '../../shared/releases/repository'
const repositoryUrl = new URL(REPOSITORY_URL)

export const RELEASES_API_URL = `${RELEASES_API}?per_page=100`
export const FEEDBACK_ISSUE_URL = `${repositoryUrl.href}/issues/new`
export const DOCUMENTATION_URL = new URL('guide/quick-start', buddyPackage.homepage).href

export function isLexoraReleaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return url.origin === repositoryUrl.origin
      && !url.username
      && !url.password
      && url.pathname.startsWith(`${repositoryUrl.pathname}/releases/`)
  }
  catch {
    return false
  }
}
