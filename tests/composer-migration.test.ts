import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { bundleClientAssets } from '../build'
import { defineConfig } from '../src/config'
import { createAsrPreview } from '../src/controls/asr-preview'
import { createHookRegistry } from '../src/hooks/registry'
import { init } from '../src/index'
import { mockTerminal } from './fixtures'

const oldKey = 'herdweb:composer:v1:/'
const draft = '{ "version": 1, "draft": "迁移原稿", "pending": null }'

beforeEach(() => {
	GlobalRegistrator.register()
	localStorage.clear()
	localStorage.setItem(oldKey, draft)
})

afterEach(() => {
	window.dispatchEvent(new Event('beforeunload'))
	vi.unstubAllGlobals()
	vi.restoreAllMocks()
	GlobalRegistrator.unregister()
})

test('the built projection migrates old draft JSON to the configured default target only', async () => {
	const config = defineConfig({
		targets: [{ id: 'work', name: 'Work', command: ['cat'] }],
		defaultTargetId: 'work',
	})
	const { js } = await bundleClientAssets(config, 'test-version')
	const json = js.match(/globalThis\.__herdwebConfig=(\{.*?\});globalThis\.__herdwebBasePath=/)?.[1]
	if (!json) throw new Error('build output is missing the injected projection JSON')
	const projection: unknown = JSON.parse(json)
	expect(projection).toHaveProperty('defaultTargetId', config.defaultTargetId)
	const composer = Reflect.apply(createAsrPreview, undefined, [projection])
	expect(composer.getText()).toBe('迁移原稿')
	expect(localStorage.getItem(`${oldKey}:work`)).toBe(draft)
	expect(localStorage.getItem(oldKey)).toBeNull()
	expect(localStorage.getItem(`${oldKey}:undefined`)).toBeNull()
})

test('mobile overlay keeps its controls when the composer has no migration target', async () => {
	vi.stubGlobal('isSecureContext', true)
	vi.stubGlobal('AudioContext', class {})
	vi.stubGlobal('AudioWorkletNode', class {})
	Object.defineProperty(navigator, 'mediaDevices', {
		configurable: true,
		value: { getUserMedia: vi.fn() },
	})
	Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: 1 })
	Object.defineProperty(document, 'fonts', {
		configurable: true,
		value: { ready: Promise.resolve() },
	})
	window.term = mockTerminal()
	const error = vi.spyOn(console, 'error').mockImplementation(() => {})
	const overlayReady = vi.fn()
	const hooks = createHookRegistry()
	hooks.on('overlayReady', overlayReady)
	const config = defineConfig({ asr: { enabled: true } })
	init({ ...config, targetCount: config.targets.length, defaultTargetId: '' }, hooks)

	await vi.waitFor(() => expect(overlayReady).toHaveBeenCalledOnce())
	for (const control of ['drawer', 'dpad']) {
		document
			.querySelector<HTMLButtonElement>(`#wt-toolbar [data-herdweb-action="${control}-toggle"]`)
			?.click()
		await vi.waitFor(() => expect(document.querySelector(`#wt-${control}.open`)).not.toBeNull())
	}
	const voiceEntry = document.querySelector<HTMLButtonElement>(
		'#wt-toolbar [data-herdweb-action="voice-input"]',
	)
	expect(voiceEntry).not.toBeNull()
	voiceEntry?.click()
	const composer = document.getElementById('wt-asr-composer')
	expect(composer?.getAttribute('aria-hidden')).toBe('false')
	const message = composer?.querySelector('.wt-asr-composer-message')
	expect(message?.textContent).toBe('Draft is not protected on this device.')
	composer?.querySelector<HTMLButtonElement>('.wt-asr-composer-close')?.click()
	expect(composer?.getAttribute('aria-hidden')).toBe('true')
	voiceEntry?.click()
	expect(composer?.getAttribute('aria-hidden')).toBe('false')
	expect(message?.textContent).toBe('Draft is not protected on this device.')
	expect(error).toHaveBeenCalledWith(
		'herdweb: composer draft storage unavailable',
		new Error(`composer-migration-target-missing: defaultTargetId for ${oldKey}`),
	)
	expect(localStorage.getItem(oldKey)).toBe(draft)
	expect(localStorage.getItem(`${oldKey}:`)).toBeNull()
})

test.each([{}, { defaultTargetId: '' }])(
	'migration reports invalid target options %j without touching the old draft',
	(options) => {
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		const composer: ReturnType<typeof createAsrPreview> = Reflect.apply(
			createAsrPreview,
			undefined,
			[options],
		)
		expect(composer.message.textContent).toBe('Draft is not protected on this device.')
		expect(composer.input.disabled).toBe(true)
		expect(composer.setPending(null)).toBe(false)
		composer.setTarget('work')
		expect(composer.input.disabled).toBe(false)
		expect(composer.message.textContent).toBe('')
		expect(error).toHaveBeenCalledWith(
			'herdweb: composer draft storage unavailable',
			new Error(`composer-migration-target-missing: defaultTargetId for ${oldKey}`),
		)
		expect(localStorage.getItem(oldKey)).toBe(draft)
		expect(localStorage.getItem(`${oldKey}:undefined`)).toBeNull()
		expect(localStorage.getItem(`${oldKey}:`)).toBeNull()
		expect(localStorage.getItem(`${oldKey}:work`)).toBeNull()
	},
)

test.each([null, '{}'])(
	'migration keeps the old bytes when destination reads back %j',
	(readback) => {
		const storage = window.localStorage
		const targetKey = `${oldKey}:work`
		Object.defineProperty(window, 'localStorage', {
			configurable: true,
			value: {
				getItem: (key: string) => storage.getItem(key),
				removeItem: (key: string) => storage.removeItem(key),
				setItem(key: string, value: string) {
					if (key !== targetKey) storage.setItem(key, value)
					else if (readback !== null) storage.setItem(key, readback)
				},
			},
		})
		const error = vi.spyOn(console, 'error').mockImplementation(() => {})
		createAsrPreview({ defaultTargetId: 'work' })
		expect(storage.getItem(oldKey)).toBe(draft)
		expect(storage.getItem(targetKey)).toBe(readback)
		expect(error).toHaveBeenCalledWith(
			'herdweb: composer draft storage unavailable',
			new Error(`composer-migration-readback-failed: ${targetKey}`),
		)
	},
)
