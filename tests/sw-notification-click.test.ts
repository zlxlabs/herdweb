// @vitest-environment node
import { afterEach, expect, test, vi } from 'vitest'

afterEach(() => {
	vi.unstubAllGlobals()
})

test.each([
	['/app/', ['/other/', '/app/?target=beta'], 1],
	['/app/', ['/other/'], -1],
	['/app/', [], -1],
	['/app', ['/application/', '/app?target=beta'], 1],
	['/app/', ['/app/?target=older', '/app/?target=newer'], 0],
] as const)('notificationclick in %s selects from %j', async (scope, paths, selected) => {
	const origin = 'https://app.example'
	const windows = paths.map((path) => ({
		url: `${origin}${path}`,
		focus: vi.fn(),
		postMessage: vi.fn(),
	}))
	const matchAll = vi.fn().mockResolvedValue(windows)
	const openWindow = vi.fn()
	const addEventListener = vi.fn<(type: string, listener: (event: unknown) => void) => void>()
	vi.stubGlobal('self', {
		registration: { scope: `${origin}${scope}` },
		clients: { matchAll, openWindow },
		addEventListener,
	})
	vi.resetModules()
	await import('../src/sw-entry')

	const listener = addEventListener.mock.calls.find(([type]) => type === 'notificationclick')?.[1]
	if (!listener) throw new Error('missing notificationclick listener')
	const close = vi.fn()
	const waitUntil = vi.fn<(promise: Promise<void>) => void>()
	listener({
		notification: {
			data: { v: 2, id: 'evt', kind: 'done', title: 'Finished', ts: 1, targetId: 'beta' },
			close,
		},
		waitUntil,
	})
	expect(waitUntil).toHaveBeenCalledOnce()
	await waitUntil.mock.calls[0]?.[0]
	expect(close).toHaveBeenCalledOnce()
	expect(matchAll).toHaveBeenCalledWith({ type: 'window', includeUncontrolled: true })
	for (const [index, window] of windows.entries()) {
		if (index === selected) {
			expect(window.focus).toHaveBeenCalledOnce()
			expect(window.postMessage).toHaveBeenCalledOnce()
			expect(window.postMessage).toHaveBeenCalledWith({
				type: 'herdweb-notify-target',
				targetId: 'beta',
			})
		} else {
			expect(window.focus).not.toHaveBeenCalled()
			expect(window.postMessage).not.toHaveBeenCalled()
		}
	}
	if (selected === -1) {
		expect(openWindow).toHaveBeenCalledOnce()
		expect(openWindow).toHaveBeenCalledWith(`${origin}/app/?target=beta`)
	} else {
		expect(openWindow).not.toHaveBeenCalled()
	}
})
