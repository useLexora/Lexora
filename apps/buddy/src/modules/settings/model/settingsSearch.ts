import type { BuiltinSettingsCategory } from '@buddy-shared/settings/settingsCatalog'
import type { GeneralSettingField, SettingsModuleNode } from './settingsRegistry'
import type { BuddyI18nKey, BuddyLocale } from '@/i18n/buddyI18n'
import { translateBuddy } from '@/i18n/buddyI18n'
import { settingsNavigationSections } from './settingsNavigation'
import { pluginSettingDisplay, settingsText } from './settingsRegistry'
import { settingsSearchEntries } from './settingsSearchEntries'

export interface SettingsSearchResult {
  id: string
  title: string
  path: string
  module: SettingsModuleNode
  groupId?: string
  target?: string
  fallbackTarget?: string
}

const PATH_SEPARATOR = ' › '

const contextPanelAliases = ['resource panel', '资源面板', 'sidebar', '侧栏', '侧边栏']

const generalFieldMeta: Record<GeneralSettingField, { title: BuddyI18nKey, description?: BuddyI18nKey, options?: readonly BuddyI18nKey[], aliases?: readonly string[] }> = {
  language: {
    title: 'settings.language',
    aliases: ['locale', 'zh-CN', 'en-US', '英文', 'Chinese'],
  },
  contextPanelMode: {
    title: 'desktop.settings.contextPanelMode',
    description: 'desktop.settings.contextPanelModeDescription',
    options: ['desktop.settings.contextPanelTask', 'desktop.settings.contextPanelSpace', 'desktop.settings.contextPanelIndependent'],
    aliases: contextPanelAliases,
  },
  contextPanelGlobal: {
    title: 'desktop.settings.contextPanelGlobal',
    description: 'desktop.settings.contextPanelGlobalDescription',
    aliases: contextPanelAliases,
  },
  contextPanelAutoCollapse: {
    title: 'desktop.settings.contextPanelAutoCollapse',
    description: 'desktop.settings.contextPanelAutoCollapseDescription',
    aliases: [...contextPanelAliases, 'collapse', '收起', '自动隐藏'],
  },
  exitBehavior: {
    title: 'desktop.settings.exitBehavior',
    description: 'desktop.settings.exitBehaviorDescription',
    options: ['desktop.settings.exitKeepService', 'desktop.settings.exitStopService'],
    aliases: ['exit', 'quit', 'background service', '退出', '后台运行', '保留后台'],
  },
  pasteTextAsAttachment: {
    title: 'desktop.settings.pasteTextAsAttachment',
    description: 'desktop.settings.pasteTextAsAttachmentDescription',
    aliases: ['paste', '粘贴', 'attachment', '附件'],
  },
  chineseInputTriggers: {
    title: 'desktop.settings.chineseInputTriggers',
    description: 'desktop.settings.chineseInputTriggersDescription',
    aliases: ['chinese', '中文', 'ime', '输入法', 'trigger', '触发符'],
  },
}

const moduleAliases: Partial<Record<BuiltinSettingsCategory, readonly string[]>> = {
  profile: ['account', 'avatar', '账号', '账户', '头像', '昵称'],
  appearance: ['theme', '主题', 'dark', '深色', 'light', '浅色', 'font', '字体'],
  models: ['provider', 'api', '服务商', '模型'],
  speech: ['voice', 'tts', '语音朗读'],
  shortcuts: ['hotkey', 'keybinding', '热键'],
  mcp: ['connector', '连接器'],
  skills: ['skill'],
  prompts: ['prompt'],
  web: ['web search', '网页搜索', '联网搜索'],
  storage: ['data directory', '数据目录', 'backup', '备份'],
}

// Bridges Chinese and English queries for plugin strings that only carry one locale.
const bilingualSynonyms: readonly (readonly string[])[] = [
  ['theme', '主题'],
  ['dark', '深色'],
  ['light', '浅色'],
  ['font', '字体'],
  ['proxy', '代理'],
  ['model', '模型'],
  ['provider', '服务商'],
  ['language', '语言'],
  ['backup', '备份'],
  ['notification', '通知'],
  ['shortcut', '快捷键', 'hotkey'],
  ['account', '账号', '账户'],
  ['profile', '个人资料'],
  ['timeout', '超时'],
  ['port', '端口'],
  ['password', '密码'],
  ['key', '密钥'],
  ['token', '令牌'],
  ['path', '路径'],
  ['address', '地址'],
  ['directory', '目录', 'folder', '文件夹'],
  ['enable', '启用'],
  ['disable', '禁用'],
  ['search', '搜索'],
  ['web', '网页'],
  ['browser', '浏览器'],
  ['skill', '技能'],
  ['prompt', '提示词'],
  ['plugin', '插件', 'extension', '扩展'],
  ['window', '窗口'],
  ['input', '输入'],
  ['paste', '粘贴'],
  ['volume', '音量'],
  ['sound', '声音'],
  ['retry', '重试'],
  ['permission', '权限'],
  ['context', '上下文'],
  ['update', '更新'],
  ['version', '版本'],
  ['avatar', '头像'],
  ['nickname', '昵称'],
]

const synonymLookup = new Map<string, readonly string[]>()
for (const group of bilingualSynonyms) {
  for (const term of group)
    synonymLookup.set(term, group)
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}

function joinBreadcrumb(segments: readonly string[]): string {
  const result: string[] = []
  let previous = ''
  for (const segment of segments) {
    const normalized = normalize(segment)
    if (normalized && normalized !== previous) {
      result.push(segment)
      previous = normalized
    }
  }
  return result.join(PATH_SEPARATOR)
}

function normalizeList(values: readonly string[]): string[] {
  return values.map(normalize).filter(Boolean)
}

function joinNormalized(values: readonly string[]): string {
  return normalizeList(values).join('\n')
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

interface TermMatcher {
  test: (haystack: string) => boolean
}

function createTermMatcher(term: string): TermMatcher {
  if (/^[\x21-\x7E]+$/.test(term)) {
    const boundary = new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(term)}`)
    return { test: haystack => boundary.test(haystack) }
  }
  return { test: haystack => haystack.includes(term) }
}

interface QueryToken {
  primary: TermMatcher
  synonyms: TermMatcher[]
}

interface Candidate {
  result: SettingsSearchResult
  titleCurrent: string
  titleAll: string
  aliasList: string[]
  aliasAll: string
  descriptionAll: string
  optionsAll: string
  pathAll: string
  extraAll: string
}

function makeCandidate(
  result: SettingsSearchResult,
  fields: {
    titles: readonly string[]
    aliases?: readonly string[]
    descriptions?: readonly string[]
    options?: readonly string[]
    paths?: readonly string[]
    extras?: readonly string[]
  },
): Candidate {
  const aliasList = normalizeList(fields.aliases ?? [])
  return {
    result,
    titleCurrent: normalize(result.title),
    titleAll: joinNormalized(fields.titles),
    aliasList,
    aliasAll: aliasList.join('\n'),
    descriptionAll: joinNormalized(fields.descriptions ?? []),
    optionsAll: joinNormalized(fields.options ?? []),
    pathAll: joinNormalized(fields.paths ?? []),
    extraAll: joinNormalized(fields.extras ?? []),
  }
}

function fieldScore(candidate: Candidate, matcher: TermMatcher): number {
  let best = 0
  if (matcher.test(candidate.titleAll))
    best = 120
  if (candidate.aliasAll && matcher.test(candidate.aliasAll))
    best = Math.max(best, 105)
  if (candidate.optionsAll && matcher.test(candidate.optionsAll))
    best = Math.max(best, 75)
  if (candidate.descriptionAll && matcher.test(candidate.descriptionAll))
    best = Math.max(best, 55)
  if (candidate.pathAll && matcher.test(candidate.pathAll))
    best = Math.max(best, 40)
  if (candidate.extraAll && matcher.test(candidate.extraAll))
    best = Math.max(best, 25)
  return best
}

function tokenScore(candidate: Candidate, token: QueryToken): number {
  const direct = fieldScore(candidate, token.primary)
  if (direct > 0)
    return direct
  for (const synonym of token.synonyms) {
    const value = fieldScore(candidate, synonym)
    if (value > 0)
      return value * 0.85
  }
  return 0
}

function candidateScore(candidate: Candidate, query: string, tokens: readonly QueryToken[]): number | null {
  let score = 0
  if (candidate.titleCurrent && candidate.titleCurrent === query)
    score += 1200
  if (candidate.aliasList.includes(query))
    score += 1000
  if (candidate.titleCurrent) {
    if (candidate.titleCurrent.startsWith(query))
      score += 500
    else if (candidate.titleCurrent.includes(query))
      score += 350
    else if (candidate.titleAll.includes(query))
      score += 180
  }
  if (candidate.aliasAll.includes(query))
    score += 120
  if (candidate.optionsAll.includes(query))
    score += 90
  if (candidate.descriptionAll.includes(query))
    score += 60
  if (candidate.pathAll.includes(query))
    score += 30

  for (const token of tokens) {
    const value = tokenScore(candidate, token)
    if (value <= 0)
      return null
    score += value
  }
  return score
}

function sectionTitle(section: string, language: BuddyLocale): string {
  const entry = settingsNavigationSections.find(item => item.id === section)
  return entry ? settingsText(entry.title, language) : ''
}

function generalFieldTexts(field: GeneralSettingField, language: BuddyLocale) {
  const meta = generalFieldMeta[field]
  const options = (meta.options ?? []).map(key => translateBuddy(language, key))
  if (field === 'language')
    options.push('中文', '英文', 'English')
  return {
    title: translateBuddy(language, meta.title),
    description: meta.description ? translateBuddy(language, meta.description) : '',
    options,
    aliases: meta.aliases ?? [],
  }
}

function spacedIdentifier(value: string): string {
  return value.replace(/([a-z0-9])([A-Z])/g, '$1 $2')
}

function buildCandidates(modules: readonly SettingsModuleNode[], language: BuddyLocale): Candidate[] {
  const candidates: Candidate[] = []
  const otherLanguage: BuddyLocale = language === 'zh-CN' ? 'en-US' : 'zh-CN'
  const locales: readonly [BuddyLocale, BuddyLocale] = [language, otherLanguage]

  for (const module of modules) {
    const moduleTitles = locales.map(locale => settingsText(module.title, locale))
    const sectionNames = locales.map(locale => sectionTitle(module.section, locale))
    const modulePaths = locales.map((_, index) => joinBreadcrumb([sectionNames[index], moduleTitles[index]]))
    const moduleAliasesList = (module.category && moduleAliases[module.category]) || []

    candidates.push(makeCandidate({
      id: `module:${module.id}`,
      title: moduleTitles[0],
      path: sectionNames[0],
      module,
    }, {
      titles: moduleTitles,
      descriptions: [
        settingsText(module.description, language),
        settingsText(module.description, otherLanguage),
      ],
      aliases: [module.id, module.category ?? '', ...moduleAliasesList],
      paths: sectionNames,
    }))

    for (const group of module.groups) {
      const groupTitles = locales.map(locale => settingsText(group.title, locale))
      const itemPaths = locales.map((_, index) => joinBreadcrumb([sectionNames[index], moduleTitles[index], groupTitles[index]]))
      const groupPath = modulePaths[0]

      if (groupTitles[0] && groupTitles[0] !== moduleTitles[0]) {
        candidates.push(makeCandidate({
          id: `group:${group.id}`,
          title: groupTitles[0],
          path: groupPath,
          module,
          groupId: group.id,
        }, {
          titles: groupTitles,
          aliases: [group.id],
          paths: modulePaths,
        }))
      }

      for (const item of group.items) {
        if (item.kind === 'content')
          continue
        if (item.kind === 'general') {
          const texts = locales.map(locale => generalFieldTexts(item.field, locale))
          candidates.push(makeCandidate({
            id: `item:${item.id}`,
            title: texts[0].title,
            path: itemPaths[0],
            module,
            groupId: group.id,
            target: item.id,
          }, {
            titles: texts.map(entry => entry.title),
            descriptions: texts.map(entry => entry.description),
            options: [...texts[0].options, ...texts[1].options],
            aliases: [item.field, item.id, ...texts[0].aliases, ...texts[1].aliases],
            paths: itemPaths,
          }))
        }
        else {
          // Only labels and authored copy are indexed: defaults and raw option values may be private.
          const pluginItem = pluginSettingDisplay(item.field, language)
          const translations = [pluginItem, pluginSettingDisplay(item.field, otherLanguage)]
          const options = translations.flatMap(field => field.type === 'select' ? field.options.map(option => option.label) : [])
          candidates.push(makeCandidate({
            id: `item:${item.id}`,
            title: pluginItem.title,
            path: itemPaths[0],
            module,
            groupId: group.id,
            target: item.id,
          }, {
            titles: translations.map(field => field.title),
            descriptions: translations.map(field => field.description),
            options,
            aliases: [item.id],
            paths: itemPaths,
            extras: [pluginItem.key, spacedIdentifier(pluginItem.key)],
          }))
        }
      }
    }

    for (const entry of settingsSearchEntries) {
      if (entry.category !== module.category && entry.category !== module.id)
        continue
      const optionKeys = entry.options ?? []
      const descriptionKey = entry.description
      const fallbackTarget = entry.fallbackTarget
      candidates.push(makeCandidate({
        id: `entry:${module.id}:${entry.target}:${entry.title}`,
        title: translateBuddy(language, entry.title),
        path: modulePaths[0],
        module,
        target: entry.target,
        ...(fallbackTarget ? { fallbackTarget } : {}),
      }, {
        titles: locales.map(locale => translateBuddy(locale, entry.title)),
        descriptions: descriptionKey ? locales.map(locale => translateBuddy(locale, descriptionKey)) : [],
        aliases: entry.aliases,
        options: locales.flatMap(locale => optionKeys.map(key => translateBuddy(locale, key))),
        paths: modulePaths,
        extras: [entry.target, spacedIdentifier(entry.target)],
      }))
    }
  }

  return candidates
}

const candidateCache = new WeakMap<readonly SettingsModuleNode[], Map<BuddyLocale, Candidate[]>>()

function getCandidates(modules: readonly SettingsModuleNode[], language: BuddyLocale): Candidate[] {
  let byLocale = candidateCache.get(modules)
  if (!byLocale) {
    byLocale = new Map()
    candidateCache.set(modules, byLocale)
  }
  let candidates = byLocale.get(language)
  if (!candidates) {
    candidates = buildCandidates(modules, language)
    byLocale.set(language, candidates)
  }
  return candidates
}

export function searchSettings(
  modules: readonly SettingsModuleNode[],
  language: BuddyLocale,
  query: string,
): SettingsSearchResult[] {
  const normalizedQuery = normalize(query)
  if (!normalizedQuery)
    return []

  const rawTokens = [...new Set(normalizedQuery.split(/[\s,，/]+/).filter(Boolean))]
  if (rawTokens.length === 0)
    return []
  const tokens: QueryToken[] = rawTokens.map((token) => {
    const synonyms = (synonymLookup.get(token) ?? [])
      .filter(synonym => synonym !== token)
      .map(createTermMatcher)
    return { primary: createTermMatcher(token), synonyms }
  })

  const scored: { result: SettingsSearchResult, score: number, index: number }[] = []
  const seenIds = new Set<string>()
  const candidates = getCandidates(modules, language)
  candidates.forEach((candidate, index) => {
    if (seenIds.has(candidate.result.id))
      return
    seenIds.add(candidate.result.id)
    const score = candidateScore(candidate, normalizedQuery, tokens)
    if (score !== null)
      scored.push({ result: candidate.result, score, index })
  })

  return scored
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(entry => ({ ...entry.result }))
}
