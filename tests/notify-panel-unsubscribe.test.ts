// @vitest-environment node
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { Hono } from 'hono'
import { afterEach, beforeEach, expect, onTestFinished, test, vi } from 'vitest'
import { createNotifyPanel } from '../src/controls/notify-panel'
import { readSubscriptions, writeSubscriptions } from '../src/notify/push'
import { registerNotifyRoutes } from '../src/notify/routes'
import { createNotifyService } from '../src/notify/service'

const ENDPOINT = 'https://push.example/device'
const STORED = { endpoint: ENDPOINT, keys: { p256dh: 'k', auth: 'a' }, lastSuccessAt: 1 }
const DELETE_BODY = new TextEncoder().encode('{"endpoint":"https://push.example/device"}')

beforeEach(() => GlobalRegistrator.register())
afterEach(() => GlobalRegistrator.unregister())

function mount(getSubscription: () => Promise<unknown>, subscribe = vi.fn()) {
	const stateDir = mkdtempSync(join(tmpdir(), 'herdweb-unsubscribe-'))
	const notifyService = createNotifyService({ stateDir, historyLimit: 20, sendPush: vi.fn() })
	onTestFinished(() => {
		notifyService.dispose()
		rmSync(stateDir, { recursive: true, force: true })
	})
	writeSubscriptions(stateDir, [STORED])
	const app = new Hono()
	registerNotifyRoutes(app, {
		basePath: '/agent',
		stateDir,
		notifyService,
		routeVariants: (base, path) => [`${base}${path}`],
		securityHeadersForRequest: () => ({}),
		withSecurityHeaders: (response) => response,
		isAllowedOrigin: () => true,
	})
	Object.defineProperty(navigator, 'serviceWorker', {
		value: {
			getRegistration: async () => ({ active: {}, pushManager: { getSubscription, subscribe } }),
		},
		configurable: true,
	})
	const deleteRequests: Request[] = []
	const deleteStatuses: number[] = []
	const fetchFn: typeof fetch = async (input, init) => {
		const request = new Request(new URL(String(input), 'https://app.example'), init)
		if (request.method !== 'DELETE') return app.fetch(request)
		deleteRequests.push(request.clone())
		const response = await app.fetch(request)
		deleteStatuses.push(response.status)
		return response
	}
	const panel = createNotifyPanel({ basePath: '/agent', fetchFn })
	document.body.appendChild(panel.element)
	return { app, stateDir, panel, deleteRequests, deleteStatuses }
}

function parts(panel: ReturnType<typeof createNotifyPanel>): {
	toggle: HTMLInputElement
	status: Element
} {
	const toggle = panel.element.querySelector<HTMLInputElement>('.wt-notify-toggle')
	const status = panel.element.querySelector('.wt-notify-status')
	if (!toggle || !status) throw new Error('missing panel controls')
	return { toggle, status }
}

test.each([
	['success', 'null', 204, 'Not subscribed', false, 1],
	['reject', 'present', 204, '退订失败：browser rejected', true, 0],
	['false', 'present', 204, '退订失败：浏览器未确认退订', true, 0],
	['false', 'null', 204, 'Not subscribed', false, 1],
	['reject', 'null', 204, 'Not subscribed', false, 1],
	[
		'success',
		'null',
		429,
		'浏览器已退订，服务端清理失败（服务端 HTTP 429）——推送确认订阅失效后会自动清除',
		false,
		1,
	],
] as const)(
	'browser %s then %s with DELETE %s',
	async (browser, after, server, message, checked, deletes) => {
		const record = { endpoint: ENDPOINT, unsubscribe: vi.fn() }
		if (browser === 'reject') record.unsubscribe.mockRejectedValue(new Error('browser rejected'))
		else record.unsubscribe.mockResolvedValue(browser === 'success')
		let current: typeof record | null = record
		const mounted = mount(async () => {
			if (record.unsubscribe.mock.calls.length === 0) return current
			current = after === 'present' ? record : null
			return current
		})
		mounted.panel.open()
		await setImmediate()
		const { toggle, status } = parts(mounted.panel)
		expect(status.textContent).toBe('Subscribed')
		if (server === 429) {
			for (let i = 0; i < 60; i++) await mounted.app.request('/agent/api/notify/settings')
		}
		toggle.click()
		const pending = { checked: toggle.checked, disabled: toggle.disabled }
		await vi.waitFor(() => expect(status.textContent).toBe(message))
		expect(toggle.disabled).toBe(false)
		expect(toggle.checked).toBe(checked)
		expect(mounted.deleteRequests).toHaveLength(deletes)
		if (deletes === 1) {
			const [request] = mounted.deleteRequests
			if (!request) throw new Error('missing DELETE request')
			expect([request.method, request.url, request.headers.get('content-type')]).toEqual([
				'DELETE',
				'https://app.example/agent/api/push/subscription',
				'application/json',
			])
			expect(new Uint8Array(await request.arrayBuffer())).toEqual(DELETE_BODY)
			expect(mounted.deleteStatuses).toEqual([server])
		}
		expect(readSubscriptions(mounted.stateDir)).toEqual(
			server === 204 && deletes === 1 ? [] : [STORED],
		)
		expect(record.unsubscribe).toHaveBeenCalledTimes(1)
		expect(pending).toEqual({ checked: true, disabled: true })
	},
)

test('browser success and a rejected DELETE keeps the ledger and shows cleanup failure', async () => {
	const record = { endpoint: ENDPOINT, unsubscribe: vi.fn().mockResolvedValue(true) }
	const mounted = mount(async () => (record.unsubscribe.mock.calls.length === 0 ? record : null))
	const fetchError = new Error('network offline')
	const route = mounted.app.fetch
	vi.spyOn(mounted.app, 'fetch').mockImplementation((request) => {
		if (request.method === 'DELETE') return Promise.reject(fetchError)
		return route(request)
	})
	mounted.panel.open()
	await setImmediate()
	const { toggle, status } = parts(mounted.panel)
	toggle.click()
	await vi.waitFor(() =>
		expect(status.textContent).toBe(
			'浏览器已退订，服务端清理失败（network offline）——推送确认订阅失效后会自动清除',
		),
	)
	expect(toggle.checked).toBe(false)
	const [request] = mounted.deleteRequests
	if (!request) throw new Error('missing DELETE request')
	expect(new Uint8Array(await request.arrayBuffer())).toEqual(DELETE_BODY)
	expect(readSubscriptions(mounted.stateDir)).toEqual([STORED])
})

test.each([
	['reject', '退订失败：browser rejected'],
	['false', '退订失败：浏览器未确认退订'],
] as const)('reopen and a second click recover browser %s', async (browser, failure) => {
	const record = {
		endpoint: ENDPOINT,
		unsubscribe:
			browser === 'reject'
				? vi.fn().mockRejectedValueOnce(new Error('browser rejected')).mockResolvedValue(true)
				: vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true),
	}
	const { stateDir, panel } = mount(async () => record)
	panel.open()
	await setImmediate()
	const { toggle, status } = parts(panel)
	toggle.click()
	await vi.waitFor(() => expect(status.textContent).toBe(failure))
	expect(toggle.checked).toBe(true)
	expect(readSubscriptions(stateDir)).toEqual([STORED])
	panel.close()
	panel.open()
	await setImmediate()
	expect(status.textContent).toBe('Subscribed')
	expect(toggle.checked).toBe(true)
	toggle.click()
	await vi.waitFor(() => expect(status.textContent).toBe('Not subscribed'))
	expect(toggle.checked).toBe(false)
	expect(readSubscriptions(stateDir)).toEqual([])
	expect(record.unsubscribe).toHaveBeenCalledTimes(2)
})

test.each([false, true])('DELETE ignores stale reads (reject: %s)', async (rejects) => {
	const record = { endpoint: ENDPOINT, unsubscribe: vi.fn().mockResolvedValue(false) }
	const replacement = { endpoint: `${ENDPOINT}/new`, getKey: () => new Uint8Array([1]).buffer }
	const subscribe = vi.fn().mockResolvedValue(replacement)
	let releaseDelete!: () => void
	const pending = new Promise<void>((resolve) => {
		releaseDelete = resolve
	})
	const stale = deferred<void>()
	const getSubscription = vi
		.fn(async (): Promise<unknown> => (subscribe.mock.calls.length ? replacement : null))
		.mockReturnValueOnce(
			stale.promise.then(() => {
				if (rejects) throw new Error('stale subscription read')
				return record
			}),
		)
		.mockResolvedValueOnce(record)
		.mockResolvedValueOnce(record)
	const { app, stateDir, panel, deleteStatuses } = mount(getSubscription, subscribe)
	Object.defineProperty(globalThis, 'Notification', {
		value: { permission: 'granted', requestPermission: async () => 'granted' },
		configurable: true,
	})
	const route = app.fetch
	let postStatus: number | undefined
	vi.spyOn(app, 'fetch').mockImplementation(async (request) => {
		const response = await route(request)
		if (request.method === 'DELETE') await pending
		if (request.method === 'POST') postStatus = response.status
		return response
	})
	panel.open() // The first refresh holds a stale subscription snapshot until explicitly released.
	await setImmediate()
	panel.close()
	panel.open()
	await setImmediate()
	const { toggle, status } = parts(panel)
	toggle.click()
	await vi.waitFor(() => expect(readSubscriptions(stateDir)).toEqual([]))
	panel.close()
	panel.open()
	await setImmediate()
	expect(toggle.disabled).toBe(true)
	toggle.click()
	expect(subscribe).not.toHaveBeenCalled()
	stale.resolve()
	await setImmediate()
	expect(toggle).toMatchObject({ checked: false, disabled: true })
	expect(status.textContent).toBe('Subscribed')
	releaseDelete()
	await vi.waitFor(() => expect(toggle.disabled).toBe(false))
	expect(deleteStatuses).toEqual([204])
	expect(status.textContent).toBe('Not subscribed')
	expect(toggle.checked).toBe(false)
	panel.close()
	panel.open()
	await setImmediate()
	expect(status.textContent).toBe('Not subscribed')
	expect(toggle.checked).toBe(false)
	expect(record.unsubscribe).toHaveBeenCalledTimes(1)
	toggle.click()
	await vi.waitFor(() => expect(status.textContent).toBe('Subscribed'))
	expect(toggle.checked).toBe(true)
	expect(postStatus).toBe(201)
	expect(readSubscriptions(stateDir)).toMatchObject([{ endpoint: replacement.endpoint }])
})

function deferred<T>() {
	let resolve!: (value: T) => void
	const promise = new Promise<T>((fulfill) => {
		resolve = fulfill
	})
	return { promise, resolve }
}

test('a current subscription read failure is visible and never leaves the switch disabled', async () => {
	const record = { endpoint: ENDPOINT, unsubscribe: vi.fn() }
	const read = vi.fn().mockResolvedValue(record)
	const { panel, deleteRequests } = mount(read)
	const { toggle, status } = parts(panel)
	panel.open()
	await setImmediate()
	expect(toggle).toMatchObject({ checked: true, disabled: false })
	expect(status.textContent).toBe('Subscribed')
	read.mockRejectedValue(new DOMException('stored subscription error', 'AbortError'))
	for (let i = 0; i < 2; i++) {
		panel.close()
		panel.open()
		await setImmediate()
		expect(status.textContent).toBe('读取推送订阅失败：stored subscription error')
		expect(toggle).toMatchObject({ checked: true, disabled: false })
	}
	toggle.click()
	await setImmediate()
	expect(status.textContent).toBe('退订失败：stored subscription error')
	expect(toggle).toMatchObject({ checked: true, disabled: false })
	expect(deleteRequests).toHaveLength(0)
	read.mockResolvedValue(null)
	panel.close()
	panel.open()
	await setImmediate()
	expect(status.textContent).toBe('Not subscribed')
	expect(toggle).toMatchObject({ checked: false, disabled: false })
})

test.each([
	['denied', '地址栏锁图标 → 站点设置'],
	['default', '再次点击可重新弹出授权'],
	['granted', '权限已允许，可打开推送开关'],
	['reject', '通知权限检查失败：permission error'],
	['granted after 429', '权限已允许，可打开推送开关'],
] as const)('permission %s stays visible during DELETE', async (outcome, hint) => {
	const late = outcome === 'granted after 429'
	const permission = deferred<void>()
	const requestPermission = vi.fn(async () => {
		await permission.promise
		if (outcome === 'reject') throw new Error('permission error')
		notification.permission = outcome === 'granted after 429' ? 'granted' : outcome
		return notification.permission
	})
	const notification = { permission: 'default' as NotificationPermission, requestPermission }
	Object.defineProperty(globalThis, 'Notification', { value: notification, configurable: true })
	const unsubscribe = vi.fn().mockResolvedValue(true)
	const read = vi.fn(async () =>
		unsubscribe.mock.calls.length ? null : { endpoint: ENDPOINT, unsubscribe },
	)
	const { app, stateDir, panel } = mount(read)
	const delivered = deferred<void>()
	const serverResult = deferred<number>()
	const route = app.fetch
	vi.spyOn(app, 'fetch').mockImplementation(async (request) => {
		const response = await route(request)
		if (request.method === 'DELETE') {
			serverResult.resolve(response.status)
			await delivered.promise
		}
		return response
	})
	panel.open()
	await setImmediate()
	const { toggle, status } = parts(panel)
	const { element } = panel
	const button = element.querySelector('.wt-notify-perm-check')
	const result = element.querySelector('.wt-notify-perm-status')
	if (!button || !result) throw new Error('missing permission controls')
	const checkPermission = () => button.dispatchEvent(new Event('touchend', { bubbles: true }))
	if (late) {
		for (let i = 0; i < 60; i++) await app.request('/agent/api/notify/settings')
	} else checkPermission()
	toggle.click()
	expect(await serverResult.promise).toBe(late ? 429 : 204)
	expect(readSubscriptions(stateDir)).toEqual(late ? [STORED] : [])
	if (late) checkPermission()
	expect(requestPermission).toHaveBeenCalledOnce()
	expect(toggle).toMatchObject({ checked: false, disabled: true })
	expect(status.textContent).toBe('Subscribed')
	if (!late) {
		permission.resolve()
		await setImmediate()
		expect(result.textContent).toContain(hint)
		expect(toggle).toMatchObject({ checked: false, disabled: true })
		expect(status.textContent).toBe('Subscribed')
	}
	delivered.resolve()
	const expected = late
		? '浏览器已退订，服务端清理失败（服务端 HTTP 429）——推送确认订阅失效后会自动清除'
		: 'Not subscribed'
	await vi.waitFor(() => expect(status.textContent).toBe(expected))
	expect(toggle).toMatchObject({ checked: false, disabled: false })
	if (late) permission.resolve()
	await setImmediate()
	expect(result.textContent).toContain(hint)
	expect(status.textContent).toBe(expected)
	expect(toggle).toMatchObject({ checked: false, disabled: false })
	expect(read).toHaveBeenCalledTimes(2)
	if (late) {
		expect(readSubscriptions(stateDir)).toEqual([STORED])
		panel.close()
		panel.open()
		await setImmediate()
		expect(status.textContent).toBe('Not subscribed')
	}
})

test.each([
	['permission reject', '订阅失败：permission error'],
	['permission denied', 'Notification permission denied'],
	['permission default', 'Notification permission denied'],
	['VAPID fetch reject', '订阅失败：VAPID network error'],
	['VAPID HTTP failure', 'Failed to fetch VAPID key'],
	['VAPID JSON reject', '订阅失败：invalid JSON'],
	['VAPID null key', 'Invalid VAPID key response'],
	['registration reject', 'Service worker unavailable'],
] as const)('subscribe leaves the switch off and enabled for %s', async (scenario, expected) => {
	Object.defineProperty(globalThis, 'Notification', {
		value: {
			permission: 'default',
			requestPermission: async () => {
				if (scenario === 'permission reject') throw new Error('permission error')
				if (scenario === 'permission denied') return 'denied'
				if (scenario === 'permission default') return 'default'
				return 'granted'
			},
		},
		configurable: true,
	})
	const subscribe = vi.fn()
	const { app, panel } = mount(async () => null, subscribe)
	const route = app.fetch
	vi.spyOn(app, 'fetch').mockImplementation((request) => {
		if (!request.url.endsWith('/api/push/vapid-key')) return route(request)
		if (scenario === 'VAPID fetch reject') return Promise.reject(new Error('VAPID network error'))
		if (scenario === 'VAPID HTTP failure') return new Response(null, { status: 429 })
		if (scenario === 'VAPID JSON reject') {
			const response = new Response()
			vi.spyOn(response, 'json').mockRejectedValue(new Error('invalid JSON'))
			return response
		}
		return Response.json({ publicKey: null })
	})
	panel.open()
	await setImmediate()
	if (scenario === 'registration reject') {
		vi.spyOn(navigator.serviceWorker, 'getRegistration').mockRejectedValue(
			new Error('SW lookup failed'),
		)
	}
	const { toggle, status } = parts(panel)
	toggle.click()
	await setImmediate()
	expect(toggle).toMatchObject({ checked: false, disabled: false })
	expect(status.textContent).toBe(expected)
	expect(subscribe).not.toHaveBeenCalled()
})

test.each([
	[true, false, 'Subscribe failed on server'],
	[false, false, 'Subscribe failed on server'],
	['replaced', true, 'Subscribe failed on server'],
	['reject', true, 'Subscribe failed on server；浏览器清理失败：cleanup reject'],
] as const)('POST failure and browser rollback %s', async (rollback, checked, expected) => {
	Object.defineProperty(globalThis, 'Notification', {
		value: { permission: 'granted', requestPermission: async () => 'granted' },
		configurable: true,
	})
	const unsubscribe = vi.fn(async () => {
		if (rollback === 'reject') throw new Error('cleanup reject')
		if (rollback === true) current = null
		return rollback === true
	})
	const record = {
		endpoint: `${ENDPOINT}/new`,
		getKey: () => new Uint8Array([1]).buffer,
		unsubscribe,
	}
	let current: typeof record | null = null
	const subscribe = vi.fn(async () => {
		current = record
		return record
	})
	const read = vi.fn(async () => current)
	const { app, panel, stateDir, deleteRequests } = mount(read, subscribe)
	const delivered = deferred<void>()
	const serverResult = deferred<number>()
	const route = app.fetch
	vi.spyOn(app, 'fetch').mockImplementation(async (request) => {
		if (request.url.endsWith('/api/push/subscribe')) {
			for (let i = 0; i < 60; i++) await app.request('/agent/api/notify/settings')
			const response = await route(request)
			serverResult.resolve(response.status)
			await delivered.promise
			return response
		}
		return route(request)
	})
	const registered = deferred<ServiceWorkerRegistration>()
	const register = vi.fn(() => registered.promise)
	navigator.serviceWorker.register = register
	panel.open()
	await setImmediate()
	const { toggle, status } = parts(panel)
	toggle.click()
	expect(await serverResult.promise).toBe(429)
	expect(current).toBe(record)
	expect(toggle).toMatchObject({ checked: true, disabled: true })
	if (rollback === false) current = null // Browser deactivates the subscription before rollback.
	if (rollback === 'replaced') current = { ...record, endpoint: `${ENDPOINT}/replacement` }
	if (rollback === 'reject') {
		const button = panel.element.querySelector('.wt-notify-sw-check')
		if (!button) throw new Error('missing SW button')
		button.dispatchEvent(new Event('touchend', { bubbles: true }))
		expect(register).toHaveBeenCalledOnce()
	}
	delivered.resolve()
	await setImmediate()
	expect(status.textContent).toBe(expected)
	expect(toggle).toMatchObject({ checked, disabled: false })
	expect(unsubscribe).toHaveBeenCalledOnce()
	expect(readSubscriptions(stateDir)).toEqual([STORED])
	if (rollback === false || rollback === 'replaced') expect(read).toHaveBeenCalledTimes(2)
	if (rollback === false) {
		toggle.click()
		await setImmediate()
		expect(status.textContent).toBe('Failed to fetch VAPID key')
		expect(deleteRequests).toHaveLength(0)
	}
	if (rollback === 'reject') {
		registered.resolve({} as ServiceWorkerRegistration)
		await setImmediate()
		expect(panel.element.querySelector('.wt-notify-sw-status')?.textContent).toBe(
			'Service Worker：已激活',
		)
		expect(status.textContent).toBe(expected)
		expect(toggle).toMatchObject({ checked: true, disabled: false })
		expect(read).toHaveBeenCalledOnce()
	}
})

test.each([false, true])('stale SW failure cannot take over (null: %s)', async (missing) => {
	const read = vi.fn().mockResolvedValue({ endpoint: ENDPOINT, unsubscribe: async () => true })
	const { panel, deleteRequests } = mount(read)
	const registered = deferred<ServiceWorkerRegistration>()
	const register = vi.fn(() => registered.promise)
	navigator.serviceWorker.register = register
	panel.open()
	await setImmediate()
	const { toggle, status } = parts(panel)
	const button = panel.element.querySelector('.wt-notify-sw-check')
	if (!button) throw new Error('missing SW button')
	button.dispatchEvent(new Event('touchend', { bubbles: true }))
	expect(register).toHaveBeenCalledOnce()
	const getRegistration = vi.spyOn(navigator.serviceWorker, 'getRegistration')
	const lookupError = new Error('SW lookup failed')
	if (missing) read.mockResolvedValue(null)
	else getRegistration.mockRejectedValue(lookupError)
	toggle.click()
	await setImmediate()
	const expected = missing ? '退订失败：浏览器没有可退订的订阅' : '退订失败：Service Worker 不可用'
	expect(status.textContent).toBe(expected)
	expect(toggle).toMatchObject({ checked: !missing, disabled: false })
	expect(deleteRequests).toHaveLength(0)
	getRegistration.mockRejectedValue(lookupError)
	registered.resolve({} as ServiceWorkerRegistration)
	await setImmediate()
	expect(status.textContent).toBe(expected)
	expect(toggle).toMatchObject({ checked: !missing, disabled: false })
})
