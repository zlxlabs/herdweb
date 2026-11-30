import { FitAddon } from '@xterm/addon-fit'
import { Unicode11Addon } from '@xterm/addon-unicode11'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import '../styles/base.css'
import { joinBasePath } from './base-path'
import { createImageDropController } from './controls/image-drop-controller'
import { createHookRegistry, init } from './index'
import { isRecord } from './notify/events'
import { reconcilePushSubscription } from './notify/push-client'
import { type ClientMessage, parseServerMessage, serialiseClientMessage } from './session-protocol'
import type { TargetSummary } from './session-protocol'
import {
	createTargetRestoreOverlay,
	persistLastTargetId,
	persistUrlTargetId,
	readLastTargetId,
	readUrlTargetId,
	resolveInitialTarget,
} from './target-restore'
import type {
	ClientConfigProjection,
	ConnectionFailureReason,
	ConnectionState,
	ConnectionStatus,
	InputActionResult,
	XTerminal,
} from './types'
import { el } from './util/dom'
import { onTap } from './util/tap'

/**
 * Inject the third-party font stylesheet only after window load.
 * A rel="stylesheet" in the initial HTML still delays `load` in Chromium
 * even with media="print"; CSP `script-src` has no `unsafe-inline`, so this
 * cannot be an inline onload.
 */
function scheduleDeferredFontStylesheet(cdnUrl: string): void {
	const apply = (): void => {
		if (document.querySelector('link[data-herdweb-font]')) return
		const fontLink = document.createElement('link')
		fontLink.rel = 'stylesheet'
		fontLink.href = cdnUrl
		fontLink.media = 'all'
		fontLink.setAttribute('data-herdweb-font', '')
		document.head.appendChild(fontLink)
	}
	if (document.readyState === 'complete') {
		apply()
		return
	}
	window.addEventListener('load', apply, { once: true })
}

const NOTIFY_TARGET_MESSAGE_TYPE = 'herdweb-notify-target'

declare const __herdwebConfig: ClientConfigProjection
declare const __herdwebVersion: string | undefined
declare const __herdwebBasePath: string | undefined

function createSocketUrl(): string {
	const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
	const socketPath = joinBasePath(__herdwebBasePath ?? '/', '/ws')
	return `${protocol}//${window.location.host}${socketPath}`
}

function attachOptionalAddons(term: Terminal): FitAddon {
	const fitAddon = new FitAddon()
	term.loadAddon(fitAddon)
	term.loadAddon(new WebLinksAddon())

	const unicodeAddon = new Unicode11Addon()
	term.loadAddon(unicodeAddon)
	term.unicode.activeVersion = '11'

	return fitAddon
}

const SNAPSHOT_DEADLINE_MS = 10_000
const HEARTBEAT_INTERVAL_MS = 10_000
const HEARTBEAT_DEADLINE_MS = 15_000
const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 15_000] as const
const PRE_SYNC_FAILURES_BEFORE_AUTH_HINT = 3
const MAX_PRE_SNAPSHOT_OUTPUT_BYTES = 1024 * 1024
const MAX_RENDER_BACKLOG_BYTES = 1024 * 1024
const BUFFERED_AMOUNT_SAMPLE_MS = 100
// Heartbeats refresh this proof every 10s; 25s leaves margin while remaining ahead of the 15s deadline.
const FRESHNESS_WINDOW_MS = 25_000
// Android PWA brief backgrounding: keep the socket during this window, then suspend.
const HIDDEN_SUSPEND_GRACE_MS = 60_000
// Foreground resume probe reuses the single in-flight ping slot with a tighter deadline.
const RESUME_PROBE_DEADLINE_MS = 4_000
const utf8Encoder = new TextEncoder()
type TerminalMessage =
	| { readonly type: 'input'; readonly data: string }
	| { readonly type: 'resize'; readonly cols: number; readonly rows: number }

interface StickyCtrlInputTerminal {
	setStickyCtrlInputHandler(handler: (data: string) => string): void
	transformStickyCtrlInput(data: string): string
}

function createTermBridge(
	term: Terminal,
	send: (message: TerminalMessage) => void,
	isConnected: () => boolean,
	onConnectionChange: (handler: (connected: boolean) => void) => { dispose(): void },
	getConnectionStatus: () => ConnectionStatus,
	onConnectionStatusChange: (handler: (status: ConnectionStatus) => void) => { dispose(): void },
	requestReconnect: () => void,
	getSessionId: () => string | null,
	sendInputAction: (id: string, data: string) => boolean,
	onInputActionResult: (handler: (result: InputActionResult) => void) => { dispose(): void },
): XTerminal & StickyCtrlInputTerminal {
	let stickyCtrlInputHandler = (data: string): string => data
	const options: XTerminal['options'] = {
		get fontSize() {
			return typeof term.options.fontSize === 'number' ? term.options.fontSize : 14
		},
		set fontSize(value: number) {
			term.options.fontSize = value
		},
		get theme() {
			return term.options.theme
		},
		set theme(value: Partial<ClientConfigProjection['theme']> | undefined) {
			term.options.theme = value
		},
		get fontFamily() {
			return term.options.fontFamily
		},
		set fontFamily(value: string | undefined) {
			term.options.fontFamily = value
		},
	}

	return {
		get cols() {
			return term.cols
		},
		get rows() {
			return term.rows
		},
		get isMouseReportingActive() {
			const core = Reflect.get(term, '_core')
			if (!isRecord(core)) return false
			const mouseService = core.coreMouseService
			if (!isRecord(mouseService)) return false
			return (
				typeof mouseService.activeProtocol === 'string' &&
				mouseService.activeProtocol !== '' &&
				mouseService.activeProtocol !== 'NONE' &&
				mouseService.activeEncoding === 'SGR'
			)
		},
		get buffer() {
			return {
				active: {
					cursorX: term.buffer.active.cursorX,
					cursorY: term.buffer.active.cursorY,
					length: term.buffer.active.length,
					getLine(index: number) {
						return term.buffer.active.getLine(index)
					},
					viewportY: term.buffer.active.viewportY,
				},
			}
		},
		get options() {
			return options
		},
		input(data: string) {
			send({ type: 'input', data })
		},
		focus() {
			term.focus()
		},
		blur() {
			term.blur()
		},
		setKeyboardSuppressed(suppressed: boolean) {
			const textarea = term.textarea
			if (!textarea) {
				throw new Error('herdweb: terminal textarea unavailable (terminal not open)')
			}
			if (suppressed) {
				// Spike 增量0 探针⑤: blur first — flipping the attribute alone does
				// not dismiss an already-open soft keyboard.
				textarea.blur()
				textarea.setAttribute('inputmode', 'none')
			} else {
				textarea.removeAttribute('inputmode')
			}
		},
		onFocusChange(handler: (focused: boolean) => void) {
			const textarea = term.textarea
			if (!textarea) {
				throw new Error('herdweb: terminal textarea unavailable (terminal not open)')
			}
			const onFocus = (): void => handler(true)
			const onBlur = (): void => handler(false)
			textarea.addEventListener('focus', onFocus)
			textarea.addEventListener('blur', onBlur)
			return {
				dispose() {
					textarea.removeEventListener('focus', onFocus)
					textarea.removeEventListener('blur', onBlur)
				},
			}
		},
		onData(handler: (data: string) => void) {
			return term.onData(handler)
		},
		setStickyCtrlInputHandler(handler: (data: string) => string) {
			stickyCtrlInputHandler = handler
		},
		transformStickyCtrlInput(data: string) {
			return stickyCtrlInputHandler(data)
		},
		isConnected,
		onConnectionChange,
		getConnectionStatus,
		onConnectionStatusChange,
		requestReconnect,
		getSessionId,
		sendInputAction,
		onInputActionResult,
	}
}

interface SessionStatusOverlay {
	readonly element: HTMLDivElement
	readonly message: HTMLDivElement
	readonly button: HTMLButtonElement
}

function clearTimer(timer: number | undefined): void {
	if (timer !== undefined) window.clearTimeout(timer)
}

function createSessionStatusOverlay(onReload: () => void): SessionStatusOverlay {
	const overlay = el('div', {
		id: 'herdweb-session-status',
		style: [
			'display:none',
			'position:fixed',
			'inset:0',
			'z-index:10000',
			'background:rgba(30,30,46,0.92)',
			'color:#cdd6f4',
			'font-family:sans-serif',
			'justify-content:center',
			'align-items:center',
			'flex-direction:column',
			'gap:16px',
		].join(';'),
	})

	const message = el('div', {
		style: 'font-size:1.4rem;font-weight:600',
	})
	const button = el('button', {
		style: [
			'padding:10px 28px',
			'font-size:1rem',
			'border:none',
			'border-radius:8px',
			'background:#cba6f7',
			'color:#1e1e2e',
			'cursor:pointer',
			'font-weight:600',
		].join(';'),
	})
	button.type = 'button'
	button.textContent = 'Reload'
	onTap(button, (event: Event) => {
		event.stopPropagation()
		onReload()
	})

	overlay.appendChild(message)
	overlay.appendChild(button)
	return { element: overlay, message, button }
}

function main(config: ClientConfigProjection, version: string | undefined): void {
	scheduleDeferredFontStylesheet(config.font.cdnUrl)
	const container = document.getElementById('terminal')
	if (!(container instanceof HTMLElement)) {
		throw new Error('herdweb: missing #terminal container')
	}

	const term = new Terminal({
		allowProposedApi: true,
		fontFamily: config.font.family,
		fontSize: config.font.mobileSizeDefault,
		scrollback: 5000,
		theme: config.theme,
	})
	const fitAddon = attachOptionalAddons(term)
	term.open(container)
	document.documentElement.style.background = config.theme.background
	document.body.style.background = config.theme.background
	fitAddon.fit()

	let socket: WebSocket | null = null
	let currentEpoch = 0
	let reconnectTimer: number | undefined
	let snapshotDeadlineTimer: number | undefined
	let heartbeatDeadlineTimer: number | undefined
	let heartbeatNextTimer: number | undefined
	let bufferedAmountCheckTimer: number | undefined
	let bufferedAmountSample = 0
	let bufferedAmountTrend: 'drained' | 'stalled' | undefined
	let hiddenSuspendTimer: number | undefined
	let heartbeatPingId: string | null = null
	let resumeProbeInFlight = false
	let immediateAttemptQueued = false
	let pageHidden = document.visibilityState === 'hidden'
	const connectionListeners = new Set<(connected: boolean) => void>()
	const connectionStatusListeners = new Set<(status: ConnectionStatus) => void>()
	const inputActionResultListeners = new Set<(result: InputActionResult) => void>()
	let lastConnectedState: boolean | undefined
	let connectionStatus: ConnectionStatus = {
		state: 'disconnected',
		consecutivePreSyncFailures: 0,
		lastFailureReason: null,
	}
	let snapshotLoaded = false
	let snapshotApplying = false
	let sessionId: string | null = null
	let targetId: string | null = null
	let attachRequestId: string | null = null
	let attachmentId: string | null = null
	let lastProvenFreshAt = 0
	const pendingOutput = new Map<number, string>()
	let pendingOutputBytes = 0
	let renderBacklogBytes = 0
	let renderLedgerId = 0
	let pendingResize: { cols: number; rows: number } | null = null
	let notSentNoticeShown = false
	let exitReceived = false
	let statusOverlay: SessionStatusOverlay | null = null
	const basePath = __herdwebBasePath ?? '/'
	let targets: readonly TargetSummary[] = []
	let selectedTargetId: string | null = null
	let restoreResolved = false
	let restoreBlockedReason: string | null = null
	let restoreOverlay: ReturnType<typeof createTargetRestoreOverlay> | null = null
	const targetListeners = new Set<() => void>()
	let pendingNotifyTargetId: string | null = null

	function freshnessIsStale(): boolean {
		return Date.now() - lastProvenFreshAt > FRESHNESS_WINDOW_MS
	}

	function showNotSentNotice(): void {
		if (notSentNoticeShown) return
		notSentNoticeShown = true
		window.dispatchEvent(
			new CustomEvent('herdweb-connection-notice', {
				detail: 'Not sent — still syncing.',
			}),
		)
	}

	function emitOnOpenSocket(message: TerminalMessage): void {
		const activeSocket = socket
		if (!activeSocket || attachmentId === null) return
		const beforeSend = message.type === 'input' ? activeSocket.bufferedAmount : 0
		const framed: ClientMessage = { ...message, attachmentId }
		activeSocket.send(serialiseClientMessage(framed))
		if (message.type === 'input') observeBufferedSend(currentEpoch, activeSocket, beforeSend)
	}

	function send(message: TerminalMessage): void {
		const live =
			connectionStatus.state === 'synced' &&
			attachmentId !== null &&
			socket?.readyState === WebSocket.OPEN
		if (live && message.type === 'input' && resumeProbeInFlight) {
			showNotSentNotice()
			return
		}
		if (live && message.type === 'input' && freshnessIsStale()) {
			failConnection(currentEpoch, 'heartbeat-timeout')
		} else if (live) {
			emitOnOpenSocket(message)
			return
		}
		if (message.type === 'resize') {
			pendingResize = { cols: message.cols, rows: message.rows }
			if (!exitReceived && targetId !== null && socket?.readyState === WebSocket.OPEN) {
				beginAttach(currentEpoch, targetId, message.cols, message.rows)
			}
			return
		}
		showNotSentNotice()
	}

	function sendInputAction(id: string, data: string): boolean {
		if (connectionStatus.state !== 'synced' || socket?.readyState !== WebSocket.OPEN) {
			showNotSentNotice()
			return false
		}
		if (resumeProbeInFlight) {
			showNotSentNotice()
			return false
		}
		if (freshnessIsStale()) {
			failConnection(currentEpoch, 'heartbeat-timeout')
			return false
		}

		if (attachmentId === null) return false
		const activeSocket = socket
		const beforeSend = activeSocket.bufferedAmount
		activeSocket.send(serialiseClientMessage({ type: 'input-action', attachmentId, id, data }))
		observeBufferedSend(currentEpoch, activeSocket, beforeSend)
		return true
	}

	function beginAttach(myEpoch: number, nextTargetId: string, cols: number, rows: number): void {
		if (myEpoch !== currentEpoch || socket?.readyState !== WebSocket.OPEN) return
		const requestId = crypto.randomUUID()
		targetId = nextTargetId
		attachRequestId = requestId
		attachmentId = null
		snapshotLoaded = false
		snapshotApplying = false
		sessionId = null
		clearPendingOutput()
		pendingResize = null
		resetRenderLedger()
		setConnectionStatus('syncing')
		socket.send(
			serialiseClientMessage({
				type: 'attach-target',
				requestId,
				targetId: nextTargetId,
				cols,
				rows,
			}),
		)
	}

	function notifyTargetsChange(): void {
		for (const listener of targetListeners) listener()
	}

	function showRestoreBlocked(reason: string): void {
		restoreBlockedReason = reason
		restoreOverlay ??= createTargetRestoreOverlay((chosenId) => {
			restoreBlockedReason = null
			selectTarget(chosenId)
		})
		if (!restoreOverlay.element.isConnected) document.body.appendChild(restoreOverlay.element)
		restoreOverlay.show(reason, targets)
	}

	function resolveAttachTarget(): string | null {
		if (selectedTargetId !== null) {
			if (targets.some((target) => target.id === selectedTargetId)) return selectedTargetId
			if (restoreResolved) {
				showRestoreBlocked(`Target "${selectedTargetId}" no longer exists.`)
				return null
			}
		}
		restoreResolved = true
		const resolution = resolveInitialTarget({
			mode: config.targetMode,
			urlTargetId: readUrlTargetId(window.location.search),
			lastTarget:
				config.targetMode === 'explicit' ? readLastTargetId(basePath) : { kind: 'ok', value: null },
			targetIds: targets.map((target) => target.id),
		})
		if (resolution.kind === 'blocked') {
			showRestoreBlocked(resolution.reason)
			return null
		}
		selectedTargetId = resolution.targetId
		return resolution.targetId
	}

	function selectTarget(nextTargetId: string): void {
		if (!targets.some((target) => target.id === nextTargetId)) return
		if (nextTargetId === selectedTargetId && connectionStatus.state === 'synced') return
		selectedTargetId = nextTargetId
		notifyTargetsChange()
		beginAttach(currentEpoch, nextTargetId, term.cols, term.rows)
	}

	function handleNotifyTargetIntent(id: string): void {
		if (!targets.length) {
			pendingNotifyTargetId = id
			return
		}
		if (!targets.some((target) => target.id === id)) {
			showRestoreBlocked(`Target "${id}" no longer exists.`)
			return
		}
		selectTarget(id)
	}
	function syncSize(): void {
		fitAddon.fit()
		send({ type: 'resize', cols: term.cols, rows: term.rows })
	}

	function showSessionStatus(message: string): void {
		if (config.reconnect.enabled) {
			return
		}

		statusOverlay ??= createSessionStatusOverlay(() => {
			location.reload()
		})
		statusOverlay.message.textContent = message
		if (!statusOverlay.element.isConnected) {
			document.body.appendChild(statusOverlay.element)
		}
		statusOverlay.element.style.display = 'flex'
		statusOverlay.button.focus()
	}

	function isConnected(): boolean {
		return connectionStatus.state === 'synced'
	}

	function onConnectionChange(handler: (connected: boolean) => void): { dispose(): void } {
		connectionListeners.add(handler)
		const connected = isConnected()
		lastConnectedState = connected
		handler(connected)
		return {
			dispose() {
				connectionListeners.delete(handler)
			},
		}
	}

	function getConnectionStatus(): ConnectionStatus {
		return connectionStatus
	}

	function onConnectionStatusChange(handler: (status: ConnectionStatus) => void): {
		dispose(): void
	} {
		connectionStatusListeners.add(handler)
		handler(connectionStatus)
		return {
			dispose() {
				connectionStatusListeners.delete(handler)
			},
		}
	}

	function getSessionId(): string | null {
		return sessionId
	}

	function onInputActionResult(handler: (result: InputActionResult) => void): {
		dispose(): void
	} {
		inputActionResultListeners.add(handler)
		return {
			dispose() {
				inputActionResultListeners.delete(handler)
			},
		}
	}

	function notifyConnectionChange(): void {
		const connected = isConnected()
		if (connected === lastConnectedState) return
		lastConnectedState = connected
		for (const listener of connectionListeners) listener(connected)
	}

	function setConnectionStatus(
		state: ConnectionState,
		failureReason = connectionStatus.lastFailureReason,
	): void {
		const next: ConnectionStatus = {
			state,
			consecutivePreSyncFailures: connectionStatus.consecutivePreSyncFailures,
			lastFailureReason: failureReason,
		}
		if (
			next.state === connectionStatus.state &&
			next.consecutivePreSyncFailures === connectionStatus.consecutivePreSyncFailures &&
			next.lastFailureReason === connectionStatus.lastFailureReason
		) {
			return
		}
		connectionStatus = next
		for (const listener of connectionStatusListeners) listener(connectionStatus)
		notifyConnectionChange()
	}

	function stopHeartbeat(): void {
		clearTimer(heartbeatDeadlineTimer)
		clearTimer(heartbeatNextTimer)
		heartbeatDeadlineTimer = undefined
		heartbeatNextTimer = undefined
		heartbeatPingId = null
		resumeProbeInFlight = false
	}

	function clearHiddenSuspendGrace(): void {
		clearTimer(hiddenSuspendTimer)
		hiddenSuspendTimer = undefined
	}

	function clearConnectionTimers(): void {
		clearTimer(reconnectTimer)
		clearTimer(snapshotDeadlineTimer)
		clearTimer(bufferedAmountCheckTimer)
		reconnectTimer = undefined
		snapshotDeadlineTimer = undefined
		bufferedAmountCheckTimer = undefined
	}

	function checkBufferedAmount(myEpoch: number, activeSocket: WebSocket): void {
		bufferedAmountCheckTimer = undefined
		if (
			myEpoch !== currentEpoch ||
			connectionStatus.state !== 'synced' ||
			socket !== activeSocket ||
			activeSocket.readyState !== WebSocket.OPEN
		) {
			return
		}
		const amount = activeSocket.bufferedAmount
		if (amount === 0) return
		const stalled = bufferedAmountTrend !== 'drained' && amount >= bufferedAmountSample
		// A single interval without drain can be ordinary browser/network scheduling delay.
		if (stalled && bufferedAmountTrend === 'stalled') {
			failConnection(myEpoch, 'socket-error')
			return
		}
		bufferedAmountSample = amount
		bufferedAmountTrend = stalled ? 'stalled' : undefined
		scheduleBufferedAmountCheck(myEpoch, activeSocket)
	}

	function scheduleBufferedAmountCheck(myEpoch: number, activeSocket: WebSocket): void {
		bufferedAmountCheckTimer = window.setTimeout(() => {
			checkBufferedAmount(myEpoch, activeSocket)
		}, BUFFERED_AMOUNT_SAMPLE_MS)
	}

	function observeBufferedSend(myEpoch: number, activeSocket: WebSocket, beforeSend: number): void {
		const amount = activeSocket.bufferedAmount
		if (amount === 0) {
			clearTimer(bufferedAmountCheckTimer)
			bufferedAmountCheckTimer = undefined
			return
		}
		// Preserve a pre-send drop until this interval is sampled, even if input refills the queue.
		if (bufferedAmountCheckTimer === undefined) bufferedAmountTrend = undefined
		else if (beforeSend < bufferedAmountSample) bufferedAmountTrend = 'drained'
		bufferedAmountSample = amount
		if (bufferedAmountCheckTimer === undefined) scheduleBufferedAmountCheck(myEpoch, activeSocket)
	}

	function clearPendingOutput(): void {
		pendingOutput.clear()
		pendingOutputBytes = 0
	}

	function resetRenderLedger(): void {
		renderLedgerId += 1
		renderBacklogBytes = 0
	}

	function writeTerm(data: string, onDrained?: () => void): boolean {
		const bytes = utf8Encoder.encode(data).byteLength
		if (renderBacklogBytes + bytes > MAX_RENDER_BACKLOG_BYTES) {
			failConnection(
				currentEpoch,
				'client-render-backlog',
				'Client render backlog overflow — resyncing.',
			)
			return false
		}
		const ledgerId = renderLedgerId
		renderBacklogBytes += bytes
		let released = false
		term.write(data, () => {
			if (!released) {
				released = true
				if (ledgerId === renderLedgerId) renderBacklogBytes -= bytes
			}
			onDrained?.()
		})
		return true
	}

	function enterTargetEnded(): void {
		const newlyEnded = !exitReceived
		exitReceived = true
		clearConnectionTimers()
		stopHeartbeat()
		snapshotLoaded = false
		snapshotApplying = false
		sessionId = null
		attachRequestId = null
		attachmentId = null
		clearPendingOutput()
		pendingResize = null
		notSentNoticeShown = true
		setConnectionStatus('disconnected')
		if (!newlyEnded) return
		const sessionEndedNotice = 'Session ended — restart herdweb to start a new one.'
		window.dispatchEvent(
			new CustomEvent('herdweb-connection-notice', { detail: sessionEndedNotice }),
		)
		showSessionStatus(sessionEndedNotice)
	}

	function recordPreSyncFailure(reason: ConnectionFailureReason): void {
		connectionStatus = {
			state: 'disconnected',
			consecutivePreSyncFailures: connectionStatus.consecutivePreSyncFailures + 1,
			lastFailureReason: reason,
		}
		if (connectionStatus.consecutivePreSyncFailures >= PRE_SYNC_FAILURES_BEFORE_AUTH_HINT) {
			window.dispatchEvent(
				new CustomEvent('herdweb-connection-notice', {
					detail:
						reason === 'protocol-error'
							? 'Connection failed — refresh, and check the server version.'
							: 'Connection failed — you may need to re-authenticate.',
				}),
			)
		}
		for (const listener of connectionStatusListeners) listener(connectionStatus)
		notifyConnectionChange()
	}

	function scheduleReconnect(): void {
		if (pageHidden || reconnectTimer !== undefined) return
		const backoffIndex = Math.min(
			Math.max(connectionStatus.consecutivePreSyncFailures - 1, 0),
			RECONNECT_BACKOFF_MS.length - 1,
		)
		setConnectionStatus('reconnecting')
		reconnectTimer = window.setTimeout(() => {
			reconnectTimer = undefined
			connect()
		}, RECONNECT_BACKOFF_MS[backoffIndex] ?? RECONNECT_BACKOFF_MS[0])
	}

	function invalidateConnection(): void {
		currentEpoch += 1
		clearConnectionTimers()
		stopHeartbeat()
		clearHiddenSuspendGrace()
		snapshotLoaded = false
		snapshotApplying = false
		sessionId = null
		targetId = null
		attachRequestId = null
		attachmentId = null
		clearPendingOutput()
		resetRenderLedger()
	}

	function failConnection(myEpoch: number, reason: ConnectionFailureReason, notice?: string): void {
		if (myEpoch !== currentEpoch) return
		const sessionEnded = exitReceived
		const endedTargetId = targetId
		const failedSocket = socket
		invalidateConnection()
		socket = null
		if (notice) {
			window.dispatchEvent(new CustomEvent('herdweb-connection-notice', { detail: notice }))
		}
		if (sessionEnded) {
			targetId = endedTargetId
			enterTargetEnded()
		} else if (connectionStatus.state !== 'synced' || reason === 'protocol-error') {
			recordPreSyncFailure(reason)
		} else {
			setConnectionStatus('disconnected', reason)
		}
		failedSocket?.close()
		if (!sessionEnded) scheduleReconnect()
	}

	function sendHeartbeat(myEpoch: number): void {
		if (
			pageHidden ||
			myEpoch !== currentEpoch ||
			connectionStatus.state !== 'synced' ||
			heartbeatPingId !== null ||
			!socket ||
			socket.readyState !== WebSocket.OPEN
		) {
			return
		}
		const nonce = crypto.randomUUID()
		heartbeatPingId = nonce
		socket.send(serialiseClientMessage({ type: 'ping', nonce }))
		heartbeatDeadlineTimer = window.setTimeout(() => {
			if (heartbeatPingId === nonce) failConnection(myEpoch, 'heartbeat-timeout')
		}, HEARTBEAT_DEADLINE_MS)
	}

	function startHeartbeat(myEpoch: number): void {
		if (pageHidden) return
		stopHeartbeat()
		sendHeartbeat(myEpoch)
	}

	function applySnapshot(
		myEpoch: number,
		myAttachmentId: string,
		data: string,
		snapshotSessionId: string,
		outputWatermark: number,
	): void {
		if (
			myEpoch !== currentEpoch ||
			attachmentId !== myAttachmentId ||
			snapshotLoaded ||
			snapshotApplying
		)
			return
		snapshotApplying = true
		term.reset()
		const buffered = [...pendingOutput.entries()]
			.filter(([seq]) => seq > outputWatermark)
			// oxlint-disable-next-line unicorn/no-array-sort -- buffered is a fresh local array
			.sort(([left], [right]) => left - right)
		clearPendingOutput()
		snapshotLoaded = true
		sessionId = snapshotSessionId
		let remainingWrites = buffered.length + 1
		const onSyncWriteDrained = (): void => {
			if (myEpoch !== currentEpoch || attachmentId !== myAttachmentId || !snapshotApplying) return
			remainingWrites -= 1
			if (remainingWrites > 0) return
			snapshotApplying = false
			if (socket?.readyState === WebSocket.OPEN) {
				socket.send(
					serialiseClientMessage({
						type: 'snapshot-applied',
						requestId: attachRequestId ?? '',
						attachmentId: myAttachmentId,
					}),
				)
			}
		}
		if (!writeTerm(data, onSyncWriteDrained)) return
		for (const [, output] of buffered) {
			if (!writeTerm(output, onSyncWriteDrained)) return
		}
	}

	function handleOutput(myEpoch: number, myAttachmentId: string, seq: number, data: string): void {
		if (attachmentId !== myAttachmentId) return
		if (snapshotLoaded) {
			writeTerm(data)
			return
		}
		const previous = pendingOutput.get(seq)
		if (previous !== undefined) {
			pendingOutputBytes -= utf8Encoder.encode(previous).byteLength
		}
		pendingOutput.set(seq, data)
		pendingOutputBytes += utf8Encoder.encode(data).byteLength
		if (pendingOutputBytes > MAX_PRE_SNAPSHOT_OUTPUT_BYTES) {
			failConnection(myEpoch, 'output-overflow', 'Output too fast — resyncing.')
		}
	}

	function handlePong(myEpoch: number, nonce: string): void {
		if (heartbeatPingId !== nonce) return
		const wasResumeProbe = resumeProbeInFlight
		clearTimer(heartbeatDeadlineTimer)
		heartbeatDeadlineTimer = undefined
		heartbeatPingId = null
		resumeProbeInFlight = false
		lastProvenFreshAt = Date.now()
		if (wasResumeProbe) syncSize()
		if (wasResumeProbe && connectionStatus.state === 'synced') {
			window.dispatchEvent(new CustomEvent('herdweb-connection-notice', { detail: '' }))
		}
		if (pageHidden || connectionStatus.state !== 'synced') return
		heartbeatNextTimer = window.setTimeout(() => {
			heartbeatNextTimer = undefined
			sendHeartbeat(myEpoch)
		}, HEARTBEAT_INTERVAL_MS)
	}

	// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: attach handshake plus existing session frames
	function handleServerMessage(myEpoch: number, event: MessageEvent): void {
		if (myEpoch !== currentEpoch) return
		if (typeof event.data !== 'string') {
			failConnection(myEpoch, 'protocol-error')
			return
		}
		const message = parseServerMessage(event.data)
		if (!message) {
			failConnection(myEpoch, 'protocol-error')
			return
		}

		switch (message.type) {
			case 'target-status': {
				const statusIndex = targets.findIndex((target) => target.id === message.target.id)
				if (statusIndex === -1) return
				targets = targets.map((target, index) => (index === statusIndex ? message.target : target))
				notifyTargetsChange()
				if (
					message.target.processState !== 'process-exited' ||
					(targetId !== null && targetId !== message.target.id)
				)
					return
				targetId = message.target.id
				enterTargetEnded()
				return
			}
			case 'targets': {
				targets = message.targets
				notifyTargetsChange()
				if (pendingNotifyTargetId !== null) {
					const intentTargetId = pendingNotifyTargetId
					pendingNotifyTargetId = null
					handleNotifyTargetIntent(intentTargetId)
					return
				}
				if (restoreBlockedReason !== null) {
					restoreOverlay?.show(restoreBlockedReason, targets)
					return
				}
				const chosenId = resolveAttachTarget()
				if (chosenId === null) return
				const chosen = targets.find((target) => target.id === chosenId)
				if (!chosen) return
				if (exitReceived || chosen.processState === 'process-exited') {
					targetId = chosen.id
					enterTargetEnded()
					return
				}
				beginAttach(myEpoch, chosen.id, term.cols, term.rows)
				return
			}
			case 'attach-started':
				if (attachRequestId !== message.requestId || targetId !== message.targetId) return
				attachmentId = message.attachmentId
				clearTimer(snapshotDeadlineTimer)
				snapshotDeadlineTimer = window.setTimeout(() => {
					failConnection(myEpoch, 'snapshot-timeout')
				}, SNAPSHOT_DEADLINE_MS)
				return
			case 'attach-committed':
				if (
					attachRequestId !== message.requestId ||
					attachmentId !== message.attachmentId ||
					targetId !== message.targetId
				)
					return
				clearTimer(snapshotDeadlineTimer)
				snapshotDeadlineTimer = undefined
				connectionStatus = {
					state: 'synced',
					consecutivePreSyncFailures: 0,
					lastFailureReason: null,
				}
				notSentNoticeShown = false
				lastProvenFreshAt = Date.now()
				if (exitReceived) {
					exitReceived = false
					if (statusOverlay) statusOverlay.element.style.display = 'none'
				}
				// The commit is the only point where a choice becomes durable:
				// snapshot-applied alone never persists lastTargetId or the URL.
				// Single mode persists nothing — there is no choice to restore.
				selectedTargetId = message.targetId
				if (config.targetMode === 'explicit') {
					if (!persistLastTargetId(basePath, message.targetId)) {
						window.dispatchEvent(
							new CustomEvent('herdweb-connection-notice', {
								detail: 'Could not save the selected target on this device.',
							}),
						)
					}
					persistUrlTargetId(message.targetId)
				}
				notifyTargetsChange()
				for (const handler of connectionStatusListeners) handler(connectionStatus)
				notifyConnectionChange()
				startHeartbeat(myEpoch)
				if (pendingResize && socket?.readyState === WebSocket.OPEN) {
					const resize = pendingResize
					pendingResize = null
					send({ type: 'resize', ...resize })
				}
				return
			case 'attach-rejected':
				if (attachRequestId !== message.requestId || targetId !== message.targetId) return
				if (message.reason === 'target-process-exited') {
					enterTargetEnded()
					return
				}
				clearTimer(snapshotDeadlineTimer)
				snapshotDeadlineTimer = undefined
				attachmentId = null
				setConnectionStatus('disconnected', 'protocol-error')
				return
			case 'snapshot-failed':
				if (attachRequestId === message.requestId && attachmentId === message.attachmentId)
					failConnection(myEpoch, 'snapshot-timeout')
				return
			case 'target-restarted':
				if (targetId === message.targetId) beginAttach(myEpoch, targetId, term.cols, term.rows)
				return
			case 'snapshot':
				applySnapshot(
					myEpoch,
					message.attachmentId,
					message.data,
					message.sessionId,
					message.outputWatermark,
				)
				return
			case 'output':
				handleOutput(myEpoch, message.attachmentId, message.seq, message.data)
				return
			case 'exit':
				if (attachmentId === message.attachmentId) enterTargetEnded()
				return
			case 'error':
				if (attachmentId === message.attachmentId) console.error(`herdweb: ${message.message}`)
				return
			case 'pong':
				handlePong(myEpoch, message.nonce)
				return
			case 'input-accepted':
				if (attachmentId !== message.attachmentId) return
				for (const handler of inputActionResultListeners) {
					handler({ id: message.id, accepted: true, reason: null })
				}
				return
			case 'input-rejected':
				if (attachmentId !== message.attachmentId) return
				for (const handler of inputActionResultListeners) {
					handler({
						id: message.id,
						accepted: false,
						reason: message.reason,
					})
				}
				return
		}
	}

	function queueImmediateConnect(force = false): void {
		if (pageHidden || immediateAttemptQueued) return
		// A CONNECTING socket has not produced a snapshot yet, so it is not stale.
		// Let it finish instead of closing it before the handshake completes.
		if (socket?.readyState === WebSocket.CONNECTING) return
		if (!force && (connectionStatus.state === 'synced' || connectionStatus.state === 'syncing'))
			return
		immediateAttemptQueued = true
		queueMicrotask(() => {
			immediateAttemptQueued = false
			if (pageHidden) return
			clearTimer(reconnectTimer)
			reconnectTimer = undefined
			connect()
		})
	}

	function requestReconnect(): void {
		queueImmediateConnect(true)
	}

	function suspendConnection(): void {
		setConnectionStatus('disconnected')
		invalidateConnection()
		const hiddenSocket = socket
		socket = null
		hiddenSocket?.close()
	}

	function connect(): void {
		if (pageHidden) return
		clearHiddenSuspendGrace()
		currentEpoch += 1
		const myEpoch = currentEpoch
		clearConnectionTimers()
		stopHeartbeat()
		const previousSocket = socket
		socket = null
		previousSocket?.close()
		snapshotLoaded = false
		snapshotApplying = false
		sessionId = null
		clearPendingOutput()
		setConnectionStatus('reconnecting')

		const nextSocket = new WebSocket(createSocketUrl())
		socket = nextSocket
		window.__herdwebSockets = [nextSocket]

		nextSocket.addEventListener('open', () => {
			if (myEpoch !== currentEpoch) return
			setConnectionStatus('syncing')
			syncSize()
		})
		nextSocket.addEventListener('close', () => {
			if (myEpoch !== currentEpoch) return
			failConnection(myEpoch, 'socket-closed')
		})
		nextSocket.addEventListener('error', () => {
			if (myEpoch !== currentEpoch) return
			failConnection(myEpoch, 'socket-error')
		})
		nextSocket.addEventListener('message', (event) => handleServerMessage(myEpoch, event))
	}

	const termBridge = createTermBridge(
		term,
		send,
		isConnected,
		onConnectionChange,
		getConnectionStatus,
		onConnectionStatusChange,
		requestReconnect,
		getSessionId,
		sendInputAction,
		onInputActionResult,
	)
	termBridge.getTargets = () => targets
	termBridge.getCurrentTargetId = () => selectedTargetId
	termBridge.selectTarget = selectTarget
	termBridge.onTargetsChange = (handler) => {
		targetListeners.add(handler)
		return {
			dispose() {
				targetListeners.delete(handler)
			},
		}
	}
	termBridge.getAttachmentId = () => attachmentId
	termBridge.restartTarget = (restartTargetId) => {
		if (socket?.readyState !== WebSocket.OPEN) return
		socket.send(
			serialiseClientMessage({
				type: 'restart-target',
				requestId: crypto.randomUUID(),
				targetId: restartTargetId,
			}),
		)
	}
	// xterm handles real keyboard/touch input locally; forward it to the shared PTY.
	term.onData((data) => {
		send({ type: 'input', data: termBridge.transformStickyCtrlInput(data) })
	})
	window.term = termBridge
	window.__herdwebResize = syncSize

	function beginHiddenSuspendGrace(): void {
		stopHeartbeat()
		clearTimer(reconnectTimer)
		reconnectTimer = undefined
		if (hiddenSuspendTimer !== undefined) return
		const handle = window.setTimeout(() => {
			if (hiddenSuspendTimer !== handle) return
			hiddenSuspendTimer = undefined
			if (!pageHidden) return
			suspendConnection()
		}, HIDDEN_SUSPEND_GRACE_MS)
		hiddenSuspendTimer = handle
	}

	function canResumeProbe(gracePending = hiddenSuspendTimer !== undefined): boolean {
		return (
			socket?.readyState === WebSocket.OPEN &&
			!exitReceived &&
			(connectionStatus.state === 'synced' || connectionStatus.state === 'syncing') &&
			(snapshotLoaded || gracePending)
		)
	}

	function sendResumeProbe(myEpoch: number): void {
		if (resumeProbeInFlight) return
		if (myEpoch !== currentEpoch || !socket || socket.readyState !== WebSocket.OPEN) {
			queueImmediateConnect(true)
			return
		}
		stopHeartbeat()
		const nonce = crypto.randomUUID()
		heartbeatPingId = nonce
		resumeProbeInFlight = true
		socket.send(serialiseClientMessage({ type: 'ping', nonce }))
		heartbeatDeadlineTimer = window.setTimeout(() => {
			if (heartbeatPingId === nonce) failConnection(myEpoch, 'heartbeat-timeout')
		}, RESUME_PROBE_DEADLINE_MS)
	}

	function onVisibilityChange(): void {
		if (document.visibilityState === 'hidden') {
			pageHidden = true
			beginHiddenSuspendGrace()
			return
		}
		pageHidden = false
		if (resumeProbeInFlight) return
		const gracePending = hiddenSuspendTimer !== undefined
		clearHiddenSuspendGrace()
		if (gracePending && canResumeProbe(gracePending)) {
			sendResumeProbe(currentEpoch)
			return
		}
		queueImmediateConnect(true)
	}

	function onPageHide(): void {
		pageHidden = true
		clearHiddenSuspendGrace()
		suspendConnection()
	}

	function onPageShow(event: Event): void {
		pageHidden = false
		const persisted = 'persisted' in event && event.persisted === true
		const gracePending = hiddenSuspendTimer !== undefined
		// 首次加载也会派发 pageshow(persisted=false)，此时不该重连、不该探活。
		// 复用条件从来不是 socket OPEN，而是当前 epoch 的在场证据：已完成 snapshot，
		// 或本次 hidden 留下的宽限账本。握手窗口（!snapshotLoaded 且无宽限）一律不发 ping。
		if (!persisted) {
			if (socket?.readyState === WebSocket.CONNECTING || resumeProbeInFlight) {
				clearHiddenSuspendGrace()
				return
			}
			if (
				socket?.readyState === WebSocket.OPEN &&
				(!snapshotLoaded || Date.now() - lastProvenFreshAt <= FRESHNESS_WINDOW_MS)
			) {
				clearHiddenSuspendGrace()
				if (canResumeProbe(gracePending) && heartbeatPingId === null) {
					sendResumeProbe(currentEpoch)
				}
				return
			}
			if (gracePending && canResumeProbe(gracePending)) {
				clearHiddenSuspendGrace()
				sendResumeProbe(currentEpoch)
				return
			}
		}
		clearHiddenSuspendGrace()
		queueImmediateConnect(true)
	}

	function onOnline(): void {
		queueImmediateConnect()
	}

	function onOffline(): void {
		suspendConnection()
	}

	function dispose(): void {
		suspendConnection()
		document.removeEventListener('visibilitychange', onVisibilityChange)
		document.removeEventListener('freeze', onPageHide)
		document.removeEventListener('resume', onPageShow)
		window.removeEventListener('pagehide', onPageHide)
		window.removeEventListener('pageshow', onPageShow)
		window.removeEventListener('online', onOnline)
		window.removeEventListener('offline', onOffline)
		window.removeEventListener('beforeunload', dispose)
	}
	// Keep explicit teardown available without coupling it to a cancelable navigation event.
	void dispose

	document.addEventListener('visibilitychange', onVisibilityChange)
	document.addEventListener('freeze', onPageHide)
	document.addEventListener('resume', onPageShow)
	window.addEventListener('pagehide', onPageHide)
	window.addEventListener('pageshow', onPageShow)
	window.addEventListener('online', onOnline)
	window.addEventListener('offline', onOffline)

	connect()

	if ('serviceWorker' in navigator) {
		navigator.serviceWorker.addEventListener('message', ({ data }: MessageEvent) => {
			if (
				!isRecord(data) ||
				data.type !== NOTIFY_TARGET_MESSAGE_TYPE ||
				typeof data.targetId !== 'string' ||
				!data.targetId
			)
				return
			handleNotifyTargetIntent(data.targetId)
		})
	}
	// Viewport-driven resizes flow through the height manager (src/viewport/height.ts),
	// which debounces them into a single resizeTerm → __herdwebResize → syncSize call.

	const hooks = createHookRegistry()
	// Image drop: synced/fresh gating reuses the term bridge — isConnected() is the
	// synced state and sendInputAction() enforces heartbeat freshness internally.
	// pasteTarget adds the Ctrl+V entry: a capture-phase paste listener on the
	// terminal textarea claims image clipboards before xterm sees them. The real
	// terminal's textarea always exists after term.open(container) above; the
	// unit-test FakeTerminal has none, so wiring is simply skipped there.
	const imageDrop = createImageDropController({
		term: termBridge,
		basePath,
		pasteTarget: term.textarea,
	})
	document.body.appendChild(imageDrop.element)

	void registerServiceWorker(basePath).then(() => reconcilePushSubscription(basePath))

	init(config, hooks, version, { openImageDrop: imageDrop.open, basePath })
}

async function registerServiceWorker(basePath: string): Promise<void> {
	if (!('serviceWorker' in navigator)) return
	try {
		const swPath = joinBasePath(basePath, '/sw.js')
		await navigator.serviceWorker.register(swPath, {
			scope: basePath,
		})
	} catch (error) {
		console.error('herdweb: service worker registration failed', error)
	}
}

main(__herdwebConfig, typeof __herdwebVersion === 'undefined' ? undefined : __herdwebVersion)
