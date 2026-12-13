import buddyPackage from '../../package.json' with { type: 'json' }

const repository = new URL(buddyPackage.repository.url.replace(/^git\+/, '').replace(/\.git$/, ''))

export const REPOSITORY_URL = repository.href
export const RELEASES_API = `https://api.github.com/repos${repository.pathname}/releases`
