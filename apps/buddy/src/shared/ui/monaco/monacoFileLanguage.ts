const languages: Record<string, string> = {
  css: 'css',
  html: 'html',
  vue: 'html',
  svelte: 'html',
  java: 'java',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  json: 'javascript',
  jsonc: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  jsx: 'javascript',
  md: 'markdown',
  markdown: 'markdown',
  py: 'python',
  rs: 'rust',
  scss: 'scss',
  ps1: 'powershell',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
}

export function monacoFileLanguage(path: string) {
  return languages[path.split('.').at(-1)?.toLowerCase() ?? ''] ?? 'plaintext'
}
