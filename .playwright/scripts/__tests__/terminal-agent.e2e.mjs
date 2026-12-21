import { existsSync } from 'node:fs'
import process from 'node:process'
import { add, members, tab } from '../fixtures/context-content-windows.mjs'
import { expect, test } from '../fixtures/electron.mjs'
import { withTerminalAgent } from '../fixtures/terminal-agent.mjs'

test('agent claims an existing terminal, opens a visible terminal and yields control to user input', async ({ buddy }, testInfo) => {
  test.skip(process.platform !== 'linux', 'Uses a local POSIX shell under Xvfb')
  await withTerminalAgent(buddy, async ({ page, begin, finish, call }) => {
    const toggle = page.getByTestId('context-panel-toggle')
    if (await toggle.getAttribute('aria-expanded') === 'false')
      await toggle.click()
    const existing = await add(page, '终端')
    const surface = page.getByTestId('terminal-surface')
    await expect(surface).toHaveAttribute('data-state', 'ready')
    const screen = tabId => page.evaluate(async id => (await window.lexoraDesktop.terminal.snapshot(id))?.data, tabId.slice('terminal:'.length))
    await begin('Use my terminal, then open a second terminal and let me take over.')
    const list = async () => (await call('sessions', { action: 'list' })).sessions

    const sessions = await list()
    expect(sessions).toHaveLength(1)
    expect(sessions[0]).toMatchObject({ canClaim: true, canControl: false })
    const { sessionId } = sessions[0]
    expect(await call('sessions', { action: 'claim', sessionId })).toMatchObject({ sessionId })
    await call('write', { sessionId, data: 'printf "claimed-%s\\n"' })
    const staged = await call('write', { sessionId, data: ' true' })
    await expect.poll(async () => (await call('read', { sessionId })).input).toBe('printf "claimed-%s\\n" true')
    await expect.poll(() => screen(existing)).toContain(' true')
    expect(await screen(existing)).not.toContain('claimed-true')
    await call('act', { sessionId, action: 'enter' })
    await expect.poll(() => screen(existing)).toContain('claimed-true')
    const read = await call('read', { sessionId, afterSeq: staged.seq })
    expect(read.text).toContain('claimed-true')
    expect(read.lastCommand).toBe('printf "claimed-%s\\n" true')
    expect(read.seq).toBeGreaterThan(staged.seq)
    await call('sessions', { action: 'release', sessionId })

    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    const opened = await call('open', {})
    expect(opened.sessionId).not.toBe(sessionId)
    await expect(surface).toBeVisible()
    await expect(surface).toHaveAttribute('data-state', 'ready')
    const terminalTabs = async () => (await members(page)).filter(id => id.startsWith('terminal:'))
    await expect.poll(terminalTabs).toHaveLength(2)
    const openedTab = (await terminalTabs()).find(id => id !== existing)
    await expect(tab(page, openedTab)).toHaveAttribute('aria-selected', 'true')
    await call('write', { sessionId: opened.sessionId, data: 'printf "opened-%s\\n" true', submit: true })
    await expect.poll(() => screen(openedTab)).toContain('opened-true')
    expect(await list()).toEqual(expect.arrayContaining([
      expect.objectContaining({ sessionId, canControl: false }),
      expect.objectContaining({ sessionId: opened.sessionId, canControl: true }),
    ]))
    await finish('Opened a persistent terminal.')
    await begin('Continue in the same terminal.')
    expect((await call('read', { sessionId: opened.sessionId })).text).toContain('opened-true')
    await surface.locator('textarea').focus()
    await page.keyboard.insertText('printf "manual-%s\\n" true')
    await page.keyboard.press('Enter')
    await expect.poll(() => screen(openedTab)).toContain('manual-true')
    expect(await list()).toContainEqual(expect.objectContaining({ sessionId: opened.sessionId, canControl: false }))
    await testInfo.attach('terminal-panel', { body: await page.screenshot(), contentType: 'image/png' })
    await finish('Terminal checks complete.')
  })
})

test('interrupts a zsh job without closing the terminal or keeping a user claim across turns', async ({ buddy }) => {
  test.skip(process.platform !== 'linux' || !existsSync('/usr/bin/zsh'), 'Requires system zsh')
  await withTerminalAgent(buddy, async ({ page, begin, finish, call }) => {
    const toggle = page.getByTestId('context-panel-toggle')
    if (await toggle.getAttribute('aria-expanded') === 'false')
      await toggle.click()
    await add(page, '终端')
    await begin('Check this session, then leave it open.')
    const { sessions: [terminal] } = await call('sessions', { action: 'list' })
    const { sessionId } = terminal
    await call('sessions', { action: 'claim', sessionId })
    await call('write', { sessionId, data: 'sleep 60' })
    const read = () => call('read', { sessionId })
    await expect.poll(async () => (await read()).input).toBe('sleep 60')
    await call('act', { sessionId, action: 'enter' })
    await expect.poll(async () => (await read()).lastCommand).toBe('sleep 60')
    await call('act', { sessionId, action: 'interrupt' })
    await expect.poll(async () => (await read()).input).toBe('')
    await call('write', { sessionId, data: 'echo continued-$(printf ok)', submit: true })
    await expect.poll(async () => (await read()).text).toContain('continued-ok')
    await finish('Job interrupted.')
    await begin('List terminals without taking control.')
    expect((await call('sessions', { action: 'list' })).sessions).toContainEqual(expect.objectContaining({ sessionId, canControl: false, canClaim: true }))
    await finish('Control returned.')
  }, { shell: '/usr/bin/zsh' })
})
