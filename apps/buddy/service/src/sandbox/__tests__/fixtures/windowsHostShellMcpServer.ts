import { createHash } from 'node:crypto'
import process from 'node:process'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

const server = new McpServer({ name: 'directory-probe', version: '1.0.0' })
server.registerTool('directory_snapshot', { inputSchema: {} }, async () => {
  const values = ['WINDIR', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA'].map(name => process.env[name] ?? null)
  return {
    content: [{ type: 'text', text: JSON.stringify({
      digest: createHash('sha256').update(JSON.stringify(values)).digest('hex'),
      hasCarrier: Object.keys(process.env).some(name => /^LEXORA_HOST_SHELL_/i.test(name)),
      hasControl: process.env.PROGRAMFILES === 'C:\\MCP baseline control',
    }) }],
  }
})
await server.connect(new StdioServerTransport())
