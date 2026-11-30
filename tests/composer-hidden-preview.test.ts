import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import type { AsrEngine, AsrFinalHandler, AsrTextHandler } from '../src/asr/types'
import { defineConfig } from '../src/config'
import { createMicController } from '../src/controls/mic-controller'
import { createHookRegistry } from '../src/hooks/registry'
import { mockTerminalWithSent } from './fixtures'

const key = 'herdweb:composer:v1:/:default'
const stored = (draft: string) => JSON.stringify({ version: 1, draft, pending: null })
let controller: ReturnType<typeof createMicController>

beforeEach(() => {
	GlobalRegistrator.register()
	vi.useFakeTimers()
	localStorage.setItem(key, stored('typed base'))
})

afterEach(() => {
	controller?.dispose()
	controller = undefined
	vi.useRealTimers()
	vi.restoreAllMocks()
	GlobalRegistrator.unregister()
})

function hidePage(): void {
	Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
	document.dispatchEvent(new Event('visibilitychange'))
}

function trackDraftWrites() {
	const storage = window.localStorage
	const write = vi.fn((key: string, value: string) => storage.setItem(key, value))
	Object.defineProperty(window, 'localStorage', {
		configurable: true,
		value: { getItem: (key: string) => storage.getItem(key), setItem: write },
	})
	return write
}

async function recording(start = true) {
	let onFinal: AsrFinalHandler | undefined
	let onPartial: AsrTextHandler | undefined
	const engine: AsrEngine = {
		start: async () => {},
		stop: async () => {},
		isSupported: () => true,
		onError: () => () => {},
		onFinal(handler) {
			onFinal = handler
			return () => {
				onFinal = undefined
			}
		},
		onPartial(handler) {
			onPartial = handler
			return () => {
				onPartial = undefined
			}
		},
	}
	controller = createMicController({
		term: mockTerminalWithSent(),
		config: defineConfig({ asr: { enabled: true } }),
		hooks: createHookRegistry(),
		engine,
	})
	if (!controller) throw new Error('missing composer')
	const mic = document.createElement('button')
	controller.attachMicButton(mic)
	if (start) mic.click()
	await Promise.resolve()
	expect(controller.state).toBe(start ? 'recording' : 'idle')
	return {
		composer: controller,
		mic,
		final: () => onFinal?.('final'),
		partial: (text = 'partial') => onPartial?.(text),
	}
}

test.each([false, true])(
	'hidden preserves an unsent final byte-for-byte (edited: %s)',
	async (edited) => {
		const { composer, mic, final, partial } = await recording()
		partial() // Queued ASR text must not repaint after the final or the user's edit.
		mic.click()
		final()
		expect(composer.state).toBe('preview')
		expect(localStorage.getItem(key)).toBe(stored('typed base final'))
		const expected = edited ? 'edited final' : 'typed base final'
		if (edited) {
			composer.preview.input.value = expected
			composer.preview.input.dispatchEvent(new Event('input'))
		}
		const before = localStorage.getItem(key)
		expect(before).toBe(stored(expected))
		const write = trackDraftWrites()
		hidePage()
		vi.advanceTimersByTime(20)
		expect(localStorage.getItem(key)).toBe(before)
		expect(write).not.toHaveBeenCalled()
		expect(composer.state).toBe('preview')
		expect(composer.preview.getText()).toBe(expected)
	},
)

test('hidden during recording discards partial without rewriting the saved base', async () => {
	const { composer, partial } = await recording()
	partial()
	vi.advanceTimersByTime(20)
	expect(composer.preview.getText()).toBe('typed base partial')
	const write = trackDraftWrites()
	hidePage()
	expect(composer.state).toBe('idle')
	expect(composer.preview.getText()).toBe('typed base')
	expect(localStorage.getItem(key)).toBe(stored('typed base'))
	expect(write).not.toHaveBeenCalled()
})

test('restores promoted timeout text after rerecording is hidden', async () => {
	localStorage.setItem(key, stored('typed'))
	const { composer, mic, partial } = await recording()
	partial('first speech')
	vi.advanceTimersByTime(20)
	mic.click()
	vi.advanceTimersByTime(3_000)
	expect(composer.state).toBe('preview')
	const promoted = localStorage.getItem(key)
	mic.click()
	await Promise.resolve()
	partial('second speech')
	vi.advanceTimersByTime(20)
	expect(composer.preview.getText()).toBe('typed first speech second speech')
	hidePage()
	expect(composer.state).toBe('idle')
	composer.dispose()
	const { composer: reopened } = await recording(false)
	expect(reopened.preview.getText()).toBe('typed first speech')
	expect(localStorage.getItem(key)).toBe(stored('typed first speech'))
	expect(promoted).toBe(stored('typed first speech'))
})
