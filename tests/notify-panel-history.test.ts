import { setImmediate } from 'node:timers/promises'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { createNotifyPanel } from '../src/controls/notify-panel'

beforeEach(() => GlobalRegistrator.register())
afterEach(() => {
	vi.restoreAllMocks()
	GlobalRegistrator.unregister()
})

function stubServiceWorker(): void {
	Object.defineProperty(navigator, 'serviceWorker', {
		value: {
			ready: Promise.resolve({
				active: {},
				pushManager: {
					getSubscription: vi.fn(() => Promise.resolve(null)),
					subscribe: vi.fn(),
				},
			}),
			getRegistration: vi.fn(() =>
				Promise.resolve({
					active: {},
					pushManager: {
						getSubscription: vi.fn(() => Promise.resolve(null)),
						subscribe: vi.fn(),
					},
				}),
			),
		},
		configurable: true,
	})
}

test('open fetches history and renders empty state', async () => {
	stubServiceWorker()
	const fetchMock = vi.fn(async (url: string) => {
		if (url.includes('/api/events/history')) {
			return { ok: true, json: async () => ({ events: [] }) }
		}
		return { ok: false, status: 500 }
	})

	const panel = createNotifyPanel({ basePath: '/', fetchFn: fetchMock as unknown as typeof fetch })
	document.body.appendChild(panel.element)
	panel.open()
	await new Promise((resolve) => setTimeout(resolve, 20))

	expect(fetchMock).toHaveBeenCalledWith('/api/events/history')
	const empty = panel.element.querySelector('.wt-notify-history-empty')
	expect(empty?.textContent).toBe('暂无事件')
})

test('open renders history items with kind badge and body', async () => {
	stubServiceWorker()
	const now = 1_700_000_000_000
	const fetchMock = vi.fn(async (url: string) => {
		if (url.includes('/api/events/history')) {
			return {
				ok: true,
				json: async () => ({
					events: [
						{
							v: 1,
							id: 'evt-1',
							kind: 'asking',
							title: 'Need input',
							body: 'Details here',
							ts: now - 3 * 60 * 1000,
						},
					],
				}),
			}
		}
		return { ok: false, status: 500 }
	})

	const panel = createNotifyPanel({
		basePath: '/',
		fetchFn: fetchMock as unknown as typeof fetch,
		now: () => now,
	})
	document.body.appendChild(panel.element)
	panel.open()
	await new Promise((resolve) => setTimeout(resolve, 20))

	const item = panel.element.querySelector('.wt-notify-history-item')
	expect(item).not.toBeNull()
	expect(panel.element.querySelector('.wt-notify-kind-asking')?.textContent).toBe('等待输入')
	expect(panel.element.querySelector('.wt-notify-history-title')?.textContent).toBe('Need input')
	expect(panel.element.querySelector('.wt-notify-history-body')?.textContent).toBe('Details here')
	expect(panel.element.querySelector('.wt-notify-history-time')?.textContent).toBe('3 分钟前')
})

test('fetch failure shows error row without breaking panel controls', async () => {
	stubServiceWorker()
	const fetchMock = vi.fn(async (url: string) => {
		if (url.includes('/api/events/history')) {
			return { ok: false, status: 503 }
		}
		return { ok: true, json: async () => ({ events: [] }) }
	})

	const panel = createNotifyPanel({ basePath: '/', fetchFn: fetchMock as unknown as typeof fetch })
	document.body.appendChild(panel.element)
	panel.open()
	await new Promise((resolve) => setTimeout(resolve, 20))

	expect(panel.element.querySelector('.wt-notify-history-error')?.textContent).toBe(
		'加载失败 (503)',
	)
	expect(panel.element.querySelector('.wt-notify-toggle')).not.toBeNull()
	expect(panel.element.querySelector('.wt-notify-test')).not.toBeNull()
})

test('refresh button re-fetches history and explicit URLs carry targetId', async () => {
	stubServiceWorker()
	let callCount = 0
	const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
		if (url.includes('/api/events/history')) {
			callCount += 1
			return {
				ok: true,
				json: async () => ({
					events:
						callCount === 1 ? [] : [{ v: 1, id: 'evt-2', kind: 'done', title: 'Finished', ts: 1 }],
				}),
			}
		}
		if (url.includes('/api/push/test') && init?.method === 'POST') return { ok: true, status: 202 }
		return { ok: false, status: 500 }
	})

	const panel = createNotifyPanel({
		basePath: '/agent',
		targetMode: 'explicit',
		getCurrentTargetId: () => 'workbox',
		fetchFn: fetchMock as unknown as typeof fetch,
	})
	document.body.appendChild(panel.element)
	panel.open()
	await new Promise((resolve) => setTimeout(resolve, 20))
	expect(fetchMock).toHaveBeenCalledWith('/agent/api/events/history?targetId=workbox')

	const refreshBtn = panel.element.querySelector<HTMLButtonElement>('.wt-notify-history-refresh')
	if (!refreshBtn) throw new Error('missing refresh button')
	refreshBtn.click()
	await new Promise((resolve) => setTimeout(resolve, 20))

	expect(callCount).toBe(2)
	expect(panel.element.querySelector('.wt-notify-history-title')?.textContent).toBe('Finished')
	panel.element
		.querySelector<HTMLButtonElement>('.wt-notify-test')
		?.dispatchEvent(new Event('touchend', { bubbles: true }))
	await new Promise((resolve) => setTimeout(resolve, 20))
	expect(fetchMock).toHaveBeenCalledWith('/agent/api/push/test?targetId=workbox', {
		method: 'POST',
	})
})

function deferred<T>() {
	let resolve!: (value: T) => void
	let reject!: (error: Error) => void
	const promise = new Promise<T>((fulfill, fail) => {
		resolve = fulfill
		reject = fail
	})
	return { promise, resolve, reject }
}

test.each(['resolves', 'rejects', 'returns HTTP 503'] as const)(
	'ignores stale alpha request that %s after beta',
	async (outcome) => {
		stubServiceWorker()
		const eventBody = (target: string) => ({
			events: [{ v: 1, id: target, kind: 'done', title: target, ts: 1 }],
		})
		const alphaBody = deferred<ReturnType<typeof eventBody>>()
		const alphaError = deferred<{ ok: false; status: number }>()
		const readAlpha = vi.fn(() => alphaBody.promise)
		const fetchMock = vi.fn(async (url: string) => {
			if (url === '/agent/api/events/history?targetId=alpha') {
				return outcome === 'returns HTTP 503' ? alphaError.promise : { ok: true, json: readAlpha }
			}
			if (url === '/agent/api/events/history?targetId=beta') {
				return { ok: true, json: async () => eventBody('beta') }
			}
			return { ok: false, status: 500 }
		})
		let target = 'alpha'
		const panel = createNotifyPanel({
			basePath: '/agent',
			targetMode: 'explicit',
			getCurrentTargetId: () => target,
			fetchFn: fetchMock as unknown as typeof fetch,
		})
		document.body.appendChild(panel.element)
		panel.open()
		await setImmediate()
		expect(readAlpha).toHaveBeenCalledTimes(outcome === 'returns HTTP 503' ? 0 : 1)

		target = 'beta'
		const refresh = panel.element.querySelector<HTMLButtonElement>('.wt-notify-history-refresh')
		if (!refresh) throw new Error('missing refresh button')
		refresh.dispatchEvent(new Event('touchend', { bubbles: true }))
		await setImmediate()
		expect(fetchMock.mock.calls.filter(([url]) => url.includes('/api/events/history'))).toEqual([
			['/agent/api/events/history?targetId=alpha'],
			['/agent/api/events/history?targetId=beta'],
		])
		const history = panel.element.querySelector('.wt-notify-history-list')
		const titles = () =>
			Array.from(
				history?.querySelectorAll('.wt-notify-history-title') ?? [],
				(item) => item.textContent,
			)
		expect(titles()).toEqual(['beta'])

		if (outcome === 'returns HTTP 503') alphaError.resolve({ ok: false, status: 503 })
		else if (outcome === 'resolves') alphaBody.resolve(eventBody('alpha'))
		else alphaBody.reject(new Error('stale body failed'))
		await setImmediate()

		expect(titles()).toEqual(['beta'])
		expect(history?.querySelector('.wt-notify-history-error, .wt-notify-history-empty')).toBeNull()
	},
)
