/** Combo-picker encodings on a real PTY. */
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'

test.use({
	serveOptions: {
		command: [
			'python3',
			'-u',
			'-c',
			`import os, tty
tty.setraw(0)
os.write(1, b'byte-ready\\r\\n')
while b := os.read(0, 1):
    os.write(1, b'<byte:' + b.hex().encode() + b'>\\r\\n')`,
		],
	},
})

test.beforeEach(async ({ page }) => {
	await page.goto('/')
	await page.waitForSelector('#wt-toolbar', { timeout: 10_000 })
	await expect
		.poll(() => page.evaluate(() => window.term?.getConnectionStatus().state === 'synced'))
		.toBe(true)
	await expect(page.locator('#terminal .xterm-rows')).toContainText('byte-ready')
})

async function receivedBytes(page: Page): Promise<string[]> {
	const text = (await page.locator('#terminal .xterm-rows').textContent()) ?? ''
	return [...text.matchAll(/<byte:([0-9a-f]{2})>/g)].map((match) => match[1] ?? '')
}

async function openCombo(page: Page): Promise<void> {
	await page.locator('#wt-toolbar button', { hasText: '☰' }).tap()
	await expect(page.locator('#wt-drawer')).toHaveClass(/open/)
	await page.locator('#wt-drawer-grid button', { hasText: 'Combo' }).tap()
	await expect(page.locator('#wt-combo-backdrop')).toBeVisible({ timeout: 3_000 })
}

async function sendCombo(page: Page, value: string): Promise<void> {
	await openCombo(page)
	const input = page.locator('#wt-combo-panel input')
	await expect(input).toBeFocused({ timeout: 1_000 })
	await input.fill(value)
	await input.press('Enter')
}

test('combo M-Up, F8, and C-Home write the probe-backed CSI bytes; S-Enter writes nothing', async ({
	page,
}) => {
	let start = (await receivedBytes(page)).length

	await sendCombo(page, 'M-Up')
	await expect
		.poll(async () => (await receivedBytes(page)).slice(start).join(''))
		.toBe('1b5b313b3341')
	start = (await receivedBytes(page)).length

	await sendCombo(page, 'F8')
	await expect
		.poll(async () => (await receivedBytes(page)).slice(start).join(''))
		.toBe('1b5b31397e')
	start = (await receivedBytes(page)).length

	await sendCombo(page, 'C-Home')
	await expect
		.poll(async () => (await receivedBytes(page)).slice(start).join(''))
		.toBe('1b5b313b3548')

	const beforeEnter = await receivedBytes(page)
	await sendCombo(page, 'S-Enter')
	await expect(page.locator('.wt-combo-error')).toContainText('hold ⏎ on the d-pad for a newline')
	await expect(page.locator('#wt-combo-backdrop')).toBeVisible()
	expect(await receivedBytes(page)).toEqual(beforeEnter)
})

test('combo sends modified Delete and Tab, but refuses ambiguous Alt+Escape', async ({ page }) => {
	await sendCombo(page, 'M-Del')
	await expect.poll(async () => (await receivedBytes(page)).join('')).toBe('1b5b333b337e')

	await sendCombo(page, 'M-S-Tab')
	await expect
		.poll(async () => (await receivedBytes(page)).join(''))
		.toBe('1b5b333b337e1b5b393b3475')

	await sendCombo(page, 'M-Esc')
	await expect(page.locator('.wt-combo-error')).toContainText('Escape')
	await expect(page.locator('#wt-combo-backdrop')).toBeVisible()
	const input = page.locator('#wt-combo-panel input')
	await input.fill('M-,')
	await input.press('Enter')
	// The next accepted combo is the PTY barrier: no Escape bytes may precede it.
	await expect
		.poll(async () => (await receivedBytes(page)).join(''))
		.toBe('1b5b333b337e1b5b393b34751b2c')
})
