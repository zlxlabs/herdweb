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
	mounted.panel = createNotifyPanel({
		basePath: '/agent',
		fetchFn: async (input, init) => {
			const request = new Request(new URL(String(input), 'https://app.example'), init)
			if (request.method === 'DELETE') {
				mounted.deleteRequests.push(request.clone())
				throw fetchError
			}
			return mounted.app.fetch(request)
		},
	})
	document.body.appendChild(mounted.panel.element)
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

test('reopen cannot supersede a pending DELETE after the browser subscription is gone', async () => {
	const record = { endpoint: ENDPOINT, unsubscribe: vi.fn().mockResolvedValue(false) }
	const replacement = { endpoint: `${ENDPOINT}/new`, getKey: () => new Uint8Array([1]).buffer }
	const subscribe = vi.fn().mockResolvedValue(replacement)
	let releaseDelete!: () => void
	const pending = new Promise<void>((resolve) => {
		releaseDelete = resolve
	})
	const getSubscription = vi
		.fn(async (): Promise<unknown> => (subscribe.mock.calls.length ? replacement : null))
		.mockReturnValueOnce(pending.then(() => record))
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
	panel.open() // The first refresh holds a stale subscription snapshot until DELETE completes.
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
