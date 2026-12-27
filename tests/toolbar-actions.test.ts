import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { defaultConfig, defineConfig } from '../src/config'
import { createDrawer } from '../src/drawer/drawer'
import { createHookRegistry } from '../src/hooks/registry'
import { createToolbar } from '../src/toolbar/toolbar'
import { mockTerminalWithSent } from './fixtures'

function findButtonByLabel(root: HTMLElement, label: string): HTMLButtonElement {
	const buttons = root.querySelectorAll('button')
	for (const button of buttons) {
		if (button.textContent === label) {
			return button
		}
	}
	throw new Error(`Button not found: ${label}`)
}

beforeEach(() => {
	GlobalRegistrator.register()
})

afterEach(() => {
	GlobalRegistrator.unregister()
})

describe('toolbar action behaviour', () => {
	test.each([
		{ bracketed: false, clipboard: 'a\r\nb\tc\nd', data: 'a\rb\tc\rd' },
		{
			bracketed: true,
			clipboard: 'a\r\nb\tc\x1b[201~\nd',
			data: '\x1b[200~a\rb\tc\rd\x1b[201~',
		},
	])('paste mode=$bracketed preserves sticky Ctrl', async ({ bracketed, clipboard, data }) => {
		const term = { ...mockTerminalWithSent(), isBracketedPasteActive: () => bracketed }
		const hooks = createHookRegistry()
		const pasted: string[] = []
		hooks.on('beforeSendData', ({ actionType, data }) => {
			if (actionType === 'paste') pasted.push(data)
			return undefined
		})
		const config = defineConfig({
			toolbar: {
				row1: [
					{
						id: 'ctrl-mod',
						label: 'Ctrl',
						description: 'Sticky Ctrl modifier for the next typed key',
						action: { type: 'ctrl-modifier' },
					},
				],
				row2: [
					{ id: 'q', label: 'q', description: 'Send q key', action: { type: 'send', data: 'q' } },
					{
						id: 'paste',
						label: 'Paste',
						description: 'Paste from clipboard',
						action: { type: 'paste' },
					},
				],
			},
		})
		const drawer = createDrawer(term, config.drawer.buttons, {
			hooks,
			appConfig: config,
		})
		const { element: toolbar } = createToolbar(term, config, drawer.open, hooks)

		Object.defineProperty(navigator, 'clipboard', {
			value: {
				readText: async () => clipboard,
			},
			configurable: true,
		})

		document.body.appendChild(toolbar)

		findButtonByLabel(toolbar, 'Ctrl').click()
		findButtonByLabel(toolbar, 'Paste').click()
		await vi.waitFor(() => expect(term.sent).toEqual([data]))
		expect(pasted).toEqual([data])
		findButtonByLabel(toolbar, 'q').click()
		await vi.waitFor(() => expect(term.sent).toEqual([data, '\x11']))
	})

	test('the default drawer Ctrl+] button sends a bare Ctrl+] byte on every tap', async () => {
		const term = mockTerminalWithSent()
		const hooks = createHookRegistry()
		const drawer = createDrawer(term, defaultConfig.drawer.buttons, {
			hooks,
			appConfig: defaultConfig,
		})
		document.body.appendChild(drawer.drawer)

		const toggle = findButtonByLabel(drawer.drawer, 'Ctrl+]')
		toggle.click()
		await new Promise((resolve) => setTimeout(resolve, 0))
		toggle.click()
		await new Promise((resolve) => setTimeout(resolve, 0))

		// One raw 0x1d per tap — no Ctrl modifier, no ANSI, no duplicate input.
		expect(term.sent).toEqual(['\x1d', '\x1d'])
	})
})
