import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { bundleClientAssets } from '../build'
import { defineConfig } from '../src/config'
import { createAsrPreview } from '../src/controls/asr-preview'

const oldKey = 'herdweb:composer:v1:/'
const draft = '{ "version": 1, "draft": "迁移原稿", "pending": null }'

beforeEach(() => {
	GlobalRegistrator.register()
	localStorage.clear()
	localStorage.setItem(oldKey, draft)
})

afterEach(() => {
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

test.each([{}, { defaultTargetId: '' }])(
	'migration fails fast with invalid target options %j',
	(options) => {
		expect(() => Reflect.apply(createAsrPreview, undefined, [options])).toThrow(
			'composer-migration-target-missing: defaultTargetId for herdweb:composer:v1:/',
		)
		expect(localStorage.getItem(oldKey)).toBe(draft)
		expect(localStorage.getItem(`${oldKey}:undefined`)).toBeNull()
		expect(localStorage.getItem(`${oldKey}:`)).toBeNull()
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
