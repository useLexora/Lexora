import { expect } from '@playwright/test'

export async function submitLocalSpace(page, name, directory, additional = []) {
  const dialog = page.locator('.desktop-space-dialog')
  await dialog.getByPlaceholder('输入空间名称').fill(name)
  await dialog.getByRole('button', { name: '选择目录', exact: true }).click()
  await expect(dialog.locator('.desktop-space-primary-directory input')).toHaveValue(directory)
  if (additional.length) {
    await dialog.getByRole('button', { name: '高级', exact: true }).click()
    for (const [index, root] of additional.entries()) {
      await dialog.getByRole('button', { name: '添加目录', exact: true }).click()
      await expect(dialog.locator('.desktop-space-additional-directories input').nth(index)).toHaveValue(root)
    }
  }
  await dialog.getByRole('button', { name: '创建空间', exact: true }).click()
  await expect(dialog).toBeHidden()
}
