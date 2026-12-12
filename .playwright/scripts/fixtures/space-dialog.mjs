import { expect } from '@playwright/test'

export async function submitLocalSpace(page, name, directory) {
  const dialog = page.locator('.desktop-space-dialog')
  await dialog.getByPlaceholder('输入空间名称').fill(name)
  await dialog.getByRole('button', { name: '选择目录', exact: true }).click()
  await expect(dialog.locator('.desktop-space-primary-directory input')).toHaveValue(directory)
  await dialog.getByRole('button', { name: '创建空间', exact: true }).click()
  await expect(dialog).toBeHidden()
}
