import { joinBasePath } from '../base-path'
import { type NotifyEvent, type NotifyKind, type NotifyLevel, isRecord } from '../notify/events'
import { serializePushSubscription, vapidApplicationServerKey } from '../notify/push-client'
import { el } from '../util/dom'
import { onTap } from '../util/tap'

interface NotifyPanelDeps {
	readonly basePath: string
	readonly fetchFn?: typeof fetch
	readonly now?: () => number
	readonly getCurrentTargetId?: () => string | null
	readonly targetMode?: 'single' | 'explicit'
}

interface NotifyPanelResult {
	readonly element: HTMLDivElement
	readonly open: () => void
	readonly close: () => void
}

const SW_ACTIVE_TIMEOUT_MS = 15_000
const SW_POLL_INTERVAL_MS = 250

const KIND_LABELS: Record<Exclude<NotifyKind, 'test'>, string> = {
	asking: '等待输入',
	done: '已完成',
	'ci-red': 'CI 变红',
	silence: '可能完工',
	health: '服务状态',
	patrol: '巡查',
}

const LEVEL_LABELS: Record<NotifyLevel, string> = {
	act_now: '立即处理',
	act_soon: '尽快处理',
	collect: '汇总处理',
	fyi: '仅供知悉',
}

function kindLabel(kind: NotifyKind): string {
	if (kind === 'test') return '测试'
	return KIND_LABELS[kind]
}

function isHistoryResponse(value: unknown): value is { events?: NotifyEvent[] } {
	return isRecord(value) && (value.events === undefined || Array.isArray(value.events))
}

function readPublicKey(value: unknown): string | undefined {
	if (!isRecord(value) || typeof value.publicKey !== 'string') return undefined
	return value.publicKey
}

function isStandaloneDisplay(): boolean {
	return window.matchMedia('(display-mode: standalone)').matches
}

function describePermission(): string {
	if (typeof Notification === 'undefined') return '此浏览器不支持通知'
	switch (Notification.permission) {
		case 'granted':
			return '通知权限：已允许'
		case 'denied':
			return '通知权限：已拒绝（需在浏览器站点设置中允许）'
		default:
			return '通知权限：未决定'
	}
}

function formatAbsoluteTime(ts: number): string {
	return new Date(ts).toLocaleString('zh-CN', {
		year: 'numeric',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
		hour12: false,
	})
}

function formatRelativeTime(ts: number, now: number): string {
	const diffMs = now - ts
	if (diffMs < 0) return '刚刚'
	const seconds = Math.floor(diffMs / 1000)
	if (seconds < 60) return '刚刚'
	const minutes = Math.floor(seconds / 60)
	if (minutes < 60) return `${minutes} 分钟前`
	const hours = Math.floor(minutes / 60)
	if (hours < 24) return `${hours} 小时前`
	const days = Math.floor(hours / 24)
	if (days < 30) return `${days} 天前`
	return formatAbsoluteTime(ts)
}

function renderHistoryItem(event: NotifyEvent, now: number): HTMLDivElement {
	const item = el('div', { class: 'wt-notify-history-item' })
	const badge = el(
		'span',
		{ class: `wt-notify-kind-badge wt-notify-kind-${event.kind}` },
		kindLabel(event.kind),
	)
	const content = el('div', { class: 'wt-notify-history-content' })
	const levelBadge =
		event.level === undefined
			? undefined
			: el(
					'span',
					{
						class: `wt-notify-kind-badge wt-notify-level-badge wt-notify-level-${event.level}`,
						title: LEVEL_LABELS[event.level],
					},
					`level: ${event.level}`,
				)
	const titleRow = el('div', { class: 'wt-notify-history-title-row' })
	const titleEl = el('span', { class: 'wt-notify-history-title' }, event.title)
	const timeEl = el(
		'time',
		{
			class: 'wt-notify-history-time',
			title: formatAbsoluteTime(event.ts),
		},
		formatRelativeTime(event.ts, now),
	)
	titleRow.append(titleEl, timeEl)
	content.append(titleRow)
	if (event.body !== undefined && event.body.length > 0) {
		content.append(el('p', { class: 'wt-notify-history-body' }, event.body))
	}
	item.append(badge)
	if (levelBadge !== undefined) item.append(levelBadge)
	item.append(content)
	return item
}

/** Create the notify settings panel — fail-safe overlay opened from the drawer. */
export function createNotifyPanel(deps: NotifyPanelDeps): NotifyPanelResult {
	const fetchFn = deps.fetchFn ?? fetch.bind(globalThis)
	const nowFn = deps.now ?? (() => Date.now())
	const overlay = el('div', { id: 'wt-notify' })
	const closeBtn = el('button', { class: 'wt-notify-close', type: 'button' }, '\u00D7')
	const title = el('h2', {}, 'Notifications')
	const status = el('p', { class: 'wt-notify-status', role: 'status' })
	const iosHint = el('p', { class: 'wt-notify-ios-hint' })
	iosHint.textContent =
		'On iPhone, add herdweb to your Home Screen to receive push notifications. Safari tabs cannot subscribe.'
	const toggleRow = el('div', { class: 'wt-notify-row' })
	const toggleLabel = el('label', { class: 'wt-notify-toggle-label' }, 'Push notifications')
	const toggle = el('input', { type: 'checkbox', class: 'wt-notify-toggle' })
	toggleRow.append(toggleLabel, toggle)
	const awayRow = el('div', { class: 'wt-notify-row' })
	const awayLabel = el('label', { class: 'wt-notify-toggle-label' }, 'Away mode')
	const awayToggle = el('input', { type: 'checkbox', class: 'wt-notify-away-toggle' })
	// Unknown/unready third state: stay disabled until the server state lands.
	awayToggle.disabled = true
	awayRow.append(awayLabel, awayToggle)
	const awayHint = el(
		'p',
		{ class: 'wt-notify-away-hint' },
		'On: ignore presence signals and send notifications immediately.',
	)
	const permStatus = el('p', { class: 'wt-notify-perm-status', role: 'status' })
	const permCheckBtn = el(
		'button',
		{ type: 'button', class: 'wt-notify-perm-check' },
		'检测并重新授权',
	)
	const swStatus = el('p', { class: 'wt-notify-sw-status' })
	const swCheckBtn = el(
		'button',
		{ type: 'button', class: 'wt-notify-sw-check' },
		'重新注册 Service Worker',
	)
	const testBtn = el(
		'button',
		{ type: 'button', class: 'wt-notify-test' },
		'Send test notification',
	)
	const actionStatus = el('p', { class: 'wt-notify-action-status', role: 'status' })
	const historyHeader = el('div', { class: 'wt-notify-history-header' })
	const historyTitle = el('h3', { class: 'wt-notify-history-heading' }, '历史')
	const refreshBtn = el('button', { type: 'button', class: 'wt-notify-history-refresh' }, '刷新')
	historyHeader.append(historyTitle, refreshBtn)
	const historyList = el('div', { class: 'wt-notify-history-list' })
	const historySection = el('section', { class: 'wt-notify-history' })
	historySection.append(historyHeader, historyList)
	overlay.append(
		closeBtn,
		title,
		status,
		iosHint,
		permStatus,
		swStatus,
		toggleRow,
		awayRow,
		awayHint,
		permCheckBtn,
		swCheckBtn,
		testBtn,
		actionStatus,
		historySection,
	)

	function setStatus(message: string): void {
		status.textContent = message
	}

	function refreshPermStatus(): void {
		permStatus.textContent = describePermission()
	}

	function updateIosHint(): void {
		iosHint.style.display = isStandaloneDisplay() ? 'none' : 'block'
	}

	function clearHistoryList(): void {
		while (historyList.firstChild) {
			historyList.removeChild(historyList.firstChild)
		}
	}

	function notifyTargetQuery(): string {
		if (deps.targetMode !== 'explicit') return ''
		const targetId = deps.getCurrentTargetId?.() ?? null
		return targetId === null ? '' : `?targetId=${encodeURIComponent(targetId)}`
	}

	let historyRequest = 0

	async function fetchHistory(): Promise<void> {
		const request = ++historyRequest
		clearHistoryList()
		historyList.append(el('p', { class: 'wt-notify-history-empty' }, '加载中…'))
		try {
			const response = await fetchFn(
				joinBasePath(deps.basePath, `/api/events/history${notifyTargetQuery()}`),
			)
			if (request !== historyRequest) return
			if (!response.ok) {
				clearHistoryList()
				historyList.append(
					el('p', { class: 'wt-notify-history-error' }, `加载失败 (${response.status})`),
				)
				return
			}
			const body: unknown = await response.json()
			if (request !== historyRequest) return
			clearHistoryList()
			const events = isHistoryResponse(body) && Array.isArray(body.events) ? body.events : []
			if (events.length === 0) {
				historyList.append(el('p', { class: 'wt-notify-history-empty' }, '暂无事件'))
				return
			}
			const now = nowFn()
			for (const event of events) {
				historyList.append(renderHistoryItem(event, now))
			}
		} catch {
			if (request !== historyRequest) return
			clearHistoryList()
			historyList.append(el('p', { class: 'wt-notify-history-error' }, '加载失败'))
		}
	}

	/**
	 * The page may be loaded at the bare base path, which is outside a slash-terminated
	 * scope. Query the intended bare scope explicitly and wait for an active registration;
	 * `serviceWorker.ready` depends on the current page being controlled, so it is not a
	 * valid readiness signal here.
	 */
	async function getRegistration(): Promise<ServiceWorkerRegistration | null> {
		if (!('serviceWorker' in navigator)) return null
		try {
			const deadline = Date.now() + SW_ACTIVE_TIMEOUT_MS
			while (Date.now() < deadline) {
				const registration = await navigator.serviceWorker.getRegistration(deps.basePath)
				if (registration?.active) return registration
				const remaining = deadline - Date.now()
				if (remaining <= 0) break
				await new Promise((resolve) =>
					setTimeout(resolve, Math.min(SW_POLL_INTERVAL_MS, remaining)),
				)
			}
			return null
		} catch {
			return null
		}
	}

	let awayModeServer = false

	async function refreshAwayMode(): Promise<void> {
		try {
			const response = await fetchFn(joinBasePath(deps.basePath, '/api/notify/settings'))
			if (response.ok) {
				const body: unknown = await response.json()
				if (isRecord(body) && typeof body.awayMode === 'boolean') {
					awayModeServer = body.awayMode
					awayToggle.checked = body.awayMode
				}
			}
		} catch {
			// Keep the last known server state.
		} finally {
			awayToggle.disabled = false
		}
	}

	let toggleVersion = 0
	let toggleState: 'idle' | 'operating' | 'sw-unavailable' = 'idle'

	async function refreshToggle(confirmedRegistration?: ServiceWorkerRegistration): Promise<void> {
		if (toggleState === 'operating') return
		const version = ++toggleVersion
		toggleState = 'idle'
		toggle.disabled = true
		const registration = confirmedRegistration ?? (await getRegistration())
		if (version !== toggleVersion) return
		if (!registration) {
			toggleState = 'sw-unavailable'
			toggle.checked = false
			setStatus('Service worker unavailable or timed out')
			return
		}
		try {
			const sub = await registration.pushManager.getSubscription()
			if (version !== toggleVersion) return
			toggle.checked = sub !== null
			setStatus(sub ? 'Subscribed' : 'Not subscribed')
		} catch (error) {
			if (version !== toggleVersion) return
			setStatus(`读取推送订阅失败：${error instanceof Error ? error.message : String(error)}`)
		}
		toggle.disabled = false
	}

	async function refreshSwStatus(unavailable = '未注册'): Promise<void> {
		if (!('serviceWorker' in navigator)) {
			swStatus.textContent = 'Service Worker：此浏览器不支持'
			return
		}
		swStatus.textContent = 'Service Worker：注册中'
		const registration = await getRegistration()
		swStatus.textContent = `Service Worker：${registration ? '已激活' : unavailable}`
		// Activation can recover a blocked read, but cannot replace a toggle operation's result.
		if (registration && toggleState === 'sw-unavailable') await refreshToggle(registration)
	}

	async function subscribe(): Promise<void> {
		const registration = await getRegistration()
		if (!registration) {
			toggle.checked = false
			setStatus('Service worker unavailable')
			return
		}
		const permission = await Notification.requestPermission()
		refreshPermStatus()
		if (permission !== 'granted') {
			setStatus('Notification permission denied')
			toggle.checked = false
			return
		}
		const keyResponse = await fetchFn(joinBasePath(deps.basePath, '/api/push/vapid-key'))
		if (!keyResponse.ok) {
			setStatus('Failed to fetch VAPID key')
			toggle.checked = false
			return
		}
		const keyBody: unknown = await keyResponse.json()
		const publicKey = readPublicKey(keyBody)
		if (publicKey === undefined) {
			setStatus('Invalid VAPID key response')
			toggle.checked = false
			return
		}
		let subscription: PushSubscription
		try {
			subscription = await registration.pushManager.subscribe({
				userVisibleOnly: true,
				applicationServerKey: vapidApplicationServerKey(publicKey),
			})
		} catch (error) {
			console.error('herdweb: push subscribe failed', error)
			setStatus('订阅失败（见浏览器控制台）')
			toggle.checked = false
			return
		}
		let stored = false
		try {
			const response = await fetchFn(joinBasePath(deps.basePath, '/api/push/subscribe'), {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify(serializePushSubscription(subscription)),
			})
			stored = response.ok
		} catch {
			// A failed request also needs browser rollback.
		}
		if (!stored) {
			try {
				const released = await subscription.unsubscribe()
				toggle.checked = !released && (await registration.pushManager.getSubscription()) !== null
				setStatus('Subscribe failed on server')
			} catch (error) {
				setStatus(
					`Subscribe failed on server；浏览器清理失败：${error instanceof Error ? error.message : String(error)}`,
				)
			}
			return
		}
		setStatus('Subscribed')
		await refreshSwStatus()
	}

	async function unsubscribe(): Promise<void> {
		toggle.checked = true
		let browserDone = false
		try {
			const registration = await getRegistration()
			if (!registration) throw new Error('Service Worker 不可用')
			const sub = await registration.pushManager.getSubscription()
			if (!sub) {
				toggle.checked = false
				throw new Error('浏览器没有可退订的订阅')
			}
			let released = false
			try {
				released = await sub.unsubscribe()
			} catch (error) {
				const remaining = await registration.pushManager.getSubscription()
				if (remaining) throw error
				released = true
			}
			if (!released) {
				const remaining = await registration.pushManager.getSubscription()
				if (remaining) throw new Error('浏览器未确认退订')
			}
			browserDone = true
			toggle.checked = false
			const response = await fetchFn(joinBasePath(deps.basePath, '/api/push/subscription'), {
				method: 'DELETE',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ endpoint: sub.endpoint }),
			})
			if (!response.ok) throw new Error(`服务端 HTTP ${response.status}`)
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error)
			setStatus(
				browserDone
					? `浏览器已退订，服务端清理失败（${reason}）——推送确认订阅失效后会自动清除`
					: `退订失败：${reason}`,
			)
			return
		}
		setStatus('Not subscribed')
	}

	function open(): void {
		updateIosHint()
		refreshPermStatus()
		actionStatus.textContent = ''
		overlay.style.display = 'block'
		void refreshSwStatus()
		void refreshToggle()
		void refreshAwayMode()
		void fetchHistory()
	}

	function close(): void {
		overlay.style.display = 'none'
	}

	onTap(overlay, (e: Event) => {
		if (e.target === closeBtn) close()
	})

	onTap(closeBtn, (e: Event) => {
		e.stopPropagation()
		close()
	})

	// Use change (not onTap): on touch devices touchend fires before the browser
	// flips checkbox.checked on the synthesised click, so onTap always reads the
	// pre-flip value and runs the wrong subscribe/unsubscribe branch.
	toggle.addEventListener('change', () => {
		if (toggleState === 'operating') return
		toggleState = 'operating'
		++toggleVersion
		toggle.disabled = true
		const operation = toggle.checked
			? subscribe().catch((error: unknown) => {
					toggle.checked = false
					setStatus(`订阅失败：${error instanceof Error ? error.message : String(error)}`)
				})
			: unsubscribe()
		void operation.finally(() => {
			toggleState = 'idle'
			toggle.disabled = false
		})
	})

	awayToggle.addEventListener('change', () => {
		const next = awayToggle.checked
		awayToggle.disabled = true
		void (async () => {
			let response: Response
			try {
				response = await fetchFn(joinBasePath(deps.basePath, '/api/notify/settings'), {
					method: 'PUT',
					headers: { 'content-type': 'application/json' },
					body: JSON.stringify({ awayMode: next }),
				})
			} catch {
				awayToggle.checked = awayModeServer
				awayToggle.disabled = false
				actionStatus.textContent = 'Away mode update failed'
				return
			}
			if (!response.ok) {
				awayToggle.checked = awayModeServer
				awayToggle.disabled = false
				actionStatus.textContent = `Away mode update failed (${response.status})`
				return
			}
			awayModeServer = next
			awayToggle.disabled = false
			actionStatus.textContent = next ? 'Away mode on' : 'Away mode off'
		})()
	})

	onTap(permCheckBtn, () => {
		void (async () => {
			if (typeof Notification === 'undefined') {
				refreshPermStatus()
				return
			}
			let permission: NotificationPermission
			try {
				permission = await Notification.requestPermission()
			} catch (error) {
				permStatus.textContent = `通知权限检查失败：${error instanceof Error ? error.message : String(error)}`
				return
			}
			if (permission === 'denied') {
				permStatus.textContent =
					'浏览器已拒绝通知：地址栏锁图标 → 站点设置 → 通知 → 允许，改完回来再点本按钮'
			} else if (permission === 'granted') {
				permStatus.textContent = '权限已允许，可打开推送开关'
			} else {
				permStatus.textContent = '未决定——再次点击可重新弹出授权'
			}
		})()
	})

	onTap(swCheckBtn, () => {
		void (async () => {
			try {
				swStatus.textContent = 'Service Worker：注册中'
				await navigator.serviceWorker.register(joinBasePath(deps.basePath, '/sw.js'), {
					scope: deps.basePath,
				})
				await refreshSwStatus('未注册（注册失败或超时）')
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error)
				swStatus.textContent = `Service Worker：注册失败（${message}）`
				console.error('herdweb: service worker registration failed', error)
			}
		})()
	})

	onTap(testBtn, () => {
		void (async () => {
			const response = await fetchFn(
				joinBasePath(deps.basePath, `/api/push/test${notifyTargetQuery()}`),
				{
					method: 'POST',
				},
			)
			actionStatus.textContent =
				response.status === 202 ? 'Test event sent' : `Test failed (${response.status})`
		})()
	})

	onTap(refreshBtn, (e: Event) => {
		e.stopPropagation()
		void fetchHistory()
	})

	return { element: overlay, open, close }
}
