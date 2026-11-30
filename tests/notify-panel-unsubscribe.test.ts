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

beforeEach(() => GlobalRegistrator.register())
afterEach(() => GlobalRegistrator.unregister())

test.each([
	[204, 'success', 'Not subscribed'],
	[204, 'reject', '退订未完成：服务端已删除订阅，浏览器退订失败（browser rejected）'],
	[204, 'false', '退订未完成：服务端已删除订阅，浏览器退订失败（浏览器未确认退订）'],
	[429, 'success', '退订失败：服务端 HTTP 429'],
	[429, 'reject', '退订失败：服务端 HTTP 429'],
	['network', 'success', '退订失败：network offline'],
] as const)('DELETE %s and browser %s', async (server, browser, message) => {
	const stateDir = mkdtempSync(join(tmpdir(), 'herdweb-unsubscribe-'))
	const notifyService = createNotifyService({ stateDir, historyLimit: 20, sendPush: vi.fn() })
	onTestFinished(() => {
		notifyService.dispose()
		rmSync(stateDir, { recursive: true, force: true })
	})
	const endpoint = 'https://push.example/device'
	const subscription = { endpoint, keys: { p256dh: 'k', auth: 'a' }, lastSuccessAt: 1 }
	writeSubscriptions(stateDir, [subscription])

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
	const unsubscribe =
		browser === 'reject'
			? vi.fn().mockRejectedValue(new Error('browser rejected'))
			: vi.fn().mockResolvedValue(browser === 'success')
	Object.defineProperty(navigator, 'serviceWorker', {
		value: {
			getRegistration: async () => ({
				active: {},
				pushManager: { getSubscription: async () => ({ endpoint, unsubscribe }) },
			}),
		},
		configurable: true,
	})

	const deleteRequests: Request[] = []
	const deleteStatuses: number[] = []
	const fetchFn: typeof fetch = async (input, init) => {
		const request = new Request(new URL(String(input), 'https://app.example'), init)
		if (request.method !== 'DELETE') return app.fetch(request)
		deleteRequests.push(request.clone())
		if (server === 'network') throw new Error('network offline')
		const response = await app.fetch(request)
		deleteStatuses.push(response.status)
		return response
	}
	const panel = createNotifyPanel({ basePath: '/agent', fetchFn })
	document.body.appendChild(panel.element)
	panel.open()
	await setImmediate()
	const toggle = panel.element.querySelector<HTMLInputElement>('.wt-notify-toggle')
	if (!toggle) throw new Error('missing toggle')
	const status = panel.element.querySelector('.wt-notify-status')
	expect(status?.textContent).toBe('Subscribed')
	expect(toggle.checked).toBe(true)
	if (server === 429) {
		for (let i = 0; i < 60; i++) await app.request('/agent/api/notify/settings')
	}

	toggle.click()
	const pending = { checked: toggle.checked, disabled: toggle.disabled }
	await vi.waitFor(() => expect(status?.textContent).toBe(message))
	expect(toggle.disabled).toBe(false)
	expect(toggle.checked).toBe(server !== 204 || browser !== 'success')
	expect(deleteRequests).toHaveLength(1)
	const [request] = deleteRequests
	if (!request) throw new Error('missing DELETE request')
	expect(request.method).toBe('DELETE')
	expect(request.url).toBe('https://app.example/agent/api/push/subscription')
	expect(request.headers.get('content-type')).toBe('application/json')
	expect(new Uint8Array(await request.arrayBuffer())).toEqual(
		new TextEncoder().encode('{"endpoint":"https://push.example/device"}'),
	)
	expect(deleteStatuses).toEqual(server === 'network' ? [] : [server])
	expect(readSubscriptions(stateDir)).toEqual(server === 204 ? [] : [subscription])
	expect(unsubscribe).toHaveBeenCalledTimes(server === 204 ? 1 : 0)
	expect(pending).toEqual({ checked: true, disabled: true })
})
