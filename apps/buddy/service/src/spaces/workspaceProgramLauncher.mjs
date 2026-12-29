import { spawn } from 'node:child_process'
import { createReadStream } from 'node:fs'
import process from 'node:process'

let request = ''
for await (const part of createReadStream('', { fd: 3, encoding: 'utf8' })) request += part
const { file, args, cwd, env, stdin } = JSON.parse(request)
const child = spawn(file, args, { cwd, env, windowsHide: true, stdio: ['pipe', 'inherit', 'inherit'] })
child.once('error', () => {
  process.exitCode = -1
})
child.once('exit', (code) => {
  process.exitCode = code ?? -1
})
child.stdin.on('error', () => {})
child.stdin.end(stdin)
