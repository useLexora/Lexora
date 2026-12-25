import { loadBinding } from '../agent/native/binding'

export function parseFrontmatter(text: string) {
  const { metadata, body } = loadBinding().parseSkill(text)
  const frontmatter: Record<string, unknown> = JSON.parse(metadata)
  return { frontmatter, body }
}
