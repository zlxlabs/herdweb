import {
	createDefaultActionRegistry,
	readFontSizeFromStorage,
	withPasteEncoding,
} from './actions/registry'
import { withVoiceComposerEntry } from './config'
import { createComboPicker } from './controls/combo-picker'
import { createDpad } from './controls/dpad'
import { createFloatingButtons } from './controls/floating-buttons'
import { createHelpOverlay } from './controls/help'
import type { KeyboardController } from './controls/keyboard-controller'
import {
	createKeyboardController,
	reportKeyboardUnavailable,
	syncKeyboardIndicators,
	withKeyboardEscapeHatch,
} from './controls/keyboard-controller'
import { createMicController } from './controls/mic-controller'
import type { MicController } from './controls/mic-controller'
import { createNotifyPanel } from './controls/notify-panel'
import { createScrollButtons } from './controls/scroll-buttons'
import { createTargetPicker } from './controls/target-picker'
import { createDrawer } from './drawer/drawer'
import { attachDoubleTapGesture } from './gestures/double-tap'
import { createGestureLock } from './gestures/lock'
import { attachLongPressGesture } from './gestures/long-press'
import { attachPinchGestures, clampFontSize } from './gestures/pinch'
import { attachScrollGesture } from './gestures/scroll'
import { attachSwipeGestures } from './gestures/swipe'
import { createHookRegistry } from './hooks/registry'
import type { HookRegistry } from './hooks/registry'
import { setupReconnect } from './reconnect'
import { createSelectionMode } from './selection/selection-mode'
import { createStartupResizeScheduler } from './startup-resize'
import { applyTheme } from './theme/apply'
import { createToolbar } from './toolbar/toolbar'
import type { ClientConfig, ClientConfigProjection, XTerminal } from './types'
import { createAttachmentGuard, resizeTerm, sendData, waitForTerm } from './util/terminal'
import { showToast } from './util/toast'
import { initHeightManager } from './viewport/height'

// Re-export for package consumers
export { defineConfig } from './config'
export { createHookRegistry }
export type {
	HerdwebConfig,
	ClientConfig,
	ClientConfigProjection,
	HerdwebConfigOverrides,
	ButtonAction,
	ButtonArrayInput,
	ControlButton,
	DpadConfig,
	KeyboardMode,
	TermTheme,
	FloatingButtonGroup,
	FloatingPosition,
	FloatingDirection,
	ReconnectConfig,
} from './types'
export type { HookRegistry, SendSource } from './hooks/registry'

/**
 * Read the persisted font size (localStorage `herdweb:fontSize`), falling back
 * to the config default when absent or unreadable (iOS private mode throws).
 * A usable value is clamped to the current `font.sizeRange` — the persisted
 * range may be wider than today's config. An empty string is treated as
 * absent (`Number('') === 0` would otherwise parse as a valid size).
 */
function readPersistedFontSize(font: ClientConfig['font']): number {
	try {
		const raw = readFontSizeFromStorage()
		if (raw !== null && raw !== '') {
			const size = Number(raw)
			if (Number.isFinite(size)) return clampFontSize(size, font.sizeRange)
		}
	} catch (error) {
		console.error('herdweb: failed to read persisted font size', error)
	}
	return font.mobileSizeDefault
}

/** Detect touch device */
function isMobile(): boolean {
	return 'ontouchstart' in window || navigator.maxTouchPoints > 0
}

/**
 * Initialise the help overlay and return its opener.
 * Fail-safe: a help failure must never break the core controls.
 */
function setupHelpOverlay(
	term: XTerminal,
	config: ClientConfig,
	version?: string,
): (() => void) | undefined {
	try {
		const helpOverlay = createHelpOverlay(term, config, version)
		document.body.appendChild(helpOverlay.element)
		return helpOverlay.open
	} catch (error) {
		console.error('herdweb: failed to initialise help overlay', error)
		return undefined
	}
}

function setupNotifyPanel(
	basePath: string,
	term: XTerminal,
	targetMode: ClientConfig['targetMode'],
): (() => void) | undefined {
	try {
		const panel = createNotifyPanel({
			basePath,
			targetMode,
			getCurrentTargetId: () => term.getCurrentTargetId?.() ?? null,
		})
		document.body.appendChild(panel.element)
		return panel.open
	} catch (error) {
		console.error('herdweb: failed to initialise notify panel', error)
		return undefined
	}
}

/**
 * Keyboard sovereignty setup: escape hatch (V2) + shared controller (T-B).
 * Returns the effective config — with the default ⌨ button injected into
 * toolbar row1 when manual mode has no keyboard-toggle anywhere.
 */
function setupKeyboard(
	term: XTerminal,
	config: ClientConfig,
): { readonly effectiveConfig: ClientConfig; readonly keyboard: KeyboardController } {
	const effectiveConfig = withKeyboardEscapeHatch(config)
	const keyboard = createKeyboardController(term, effectiveConfig.mobile.keyboardMode)
	return { effectiveConfig, keyboard }
}

/** Mount the composer and attach its internal Mic after capability gating. */
function attachVoiceComposerMic(controller: MicController | undefined): void {
	if (!controller) return
	const micButton = controller.preview.element.querySelector<HTMLButtonElement>(
		'[data-herdweb-control="composer-mic"]',
	)
	if (!micButton) throw new Error('herdweb: voice composer is missing its microphone button')
	document.body.appendChild(controller.preview.element)
	controller.attachMicButton(micButton)
}

/**
 * Initialise the herdweb overlay.
 * Called automatically when loaded in a browser (via the IIFE in build output).
 * Config is embedded at build time.
 */
export function init(
	config: ClientConfigProjection,
	hooks: HookRegistry = createHookRegistry(),
	version?: string,
	deps?: { openImageDrop?: () => void; basePath?: string },
): void {
	void waitForTerm()
		// biome-ignore lint/complexity/noExcessiveCognitiveComplexity: mobile overlay bootstrap is intentionally sequential
		.then(async (term) => {
			// Reconnect overlay — works on both mobile and desktop
			const disposeReconnect = setupReconnect(term, config.reconnect)
			const startupResize = createStartupResizeScheduler({
				resize: resizeTerm,
				fontsReady: document.fonts.ready,
			})

			const mobile = isMobile()
			let disposed = false
			let keyboard: KeyboardController | undefined
			let micController: MicController | undefined
			let disposeComposerResize: { dispose(): void } | undefined
			let mobileInitSubscription: { dispose(): void } | undefined
			const disposeOverlayReadyResize = hooks.on('overlayReady', () => {
				startupResize.scheduleAfterLayout()
			})

			function dispose(): void {
				if (disposed) return
				disposed = true
				keyboard?.dispose()
				disposeComposerResize?.dispose()
				micController?.dispose()
				disposeOverlayReadyResize.dispose()
				mobileInitSubscription?.dispose()
				startupResize.dispose()
				disposeReconnect()
				window.removeEventListener('pagehide', onPageHide)
			}

			function onPageHide(event: PageTransitionEvent): void {
				if (event.persisted) return
				dispose()
			}

			window.addEventListener('beforeunload', dispose, { once: true })
			window.addEventListener('pagehide', onPageHide)

			try {
				await hooks.runOverlayInitStart({ term, config, mobile })

				document.title = `${config.name} · ${location.hostname.replace(/\..*/, '')}`

				const targetPicker = config.targetCount > 1 ? createTargetPicker(term) : null
				if (targetPicker) {
					document.body.appendChild(targetPicker.element)
				}

				if (!mobile) {
					if (targetPicker) document.body.appendChild(targetPicker.badge)
					await hooks.runOverlayReady({ term, config, mobile })
					return
				}

				// Apply theme and font — a persisted font size (user-adjusted via
				// the drawer's Font -/+ buttons) wins over the config default
				applyTheme(term, config.theme)
				term.options.fontSize = readPersistedFontSize(config.font)
				term.options.fontFamily = config.font.family
				startupResize.scheduleImmediate()

				// CSS is injected as a <style> tag by the build script (build.ts)

				const comboPicker = createComboPicker()
				document.body.appendChild(comboPicker.element)

				// Help overlay first — the drawer's Guide button opens it via the
				// action registry.
				const openHelp = setupHelpOverlay(term, config, version)
				const openNotifyPanel = setupNotifyPanel(deps?.basePath ?? '/', term, config.targetMode)

				// Keyboard sovereignty: escape hatch (V2) injects a ⌨ button into
				// row1 when manual mode lacks one; the controller must exist before
				// the action registry so keyboard-toggle can be wired via DI.
				const setup = setupKeyboard(term, config)
				keyboard = setup.keyboard
				const effectiveConfig = withVoiceComposerEntry(setup.effectiveConfig)
				const keyboardController = setup.keyboard
				const selectionMode = createSelectionMode(term)

				let closeComposerOverlays = (): void => {
					comboPicker.close()
					targetPicker?.close()
				}
				micController = createMicController({
					term,
					config: effectiveConfig,
					hooks,
					closeComposerOverlays: () => closeComposerOverlays(),
				})
				attachVoiceComposerMic(micController)
				term.onTargetsChange?.(() => {
					const resolvedId = term.getCurrentTargetId?.()
					if (resolvedId) micController?.setTarget(resolvedId)
				})

				// Action registry first — the d-pad dispatches its non-send keys
				// through it; dpad-toggle wires back via a lazy closure (same DI
				// pattern as ⌨).
				const actions = createDefaultActionRegistry({
					font: config.font,
					openHelp,
					openNotifyPanel,
					toggleKeyboard: () => keyboardController.toggle(),
					toggleDpad: () => dpad.toggle(),
					openImageDrop: deps?.openImageDrop,
					showToast,
					toggleSelectMode: selectionMode.toggle,
				})
				const actionHooks = withPasteEncoding(hooks)
				const ctrlModifierState: { toggle: (() => void) | undefined } = { toggle: undefined }
				const toggleSharedCtrlModifier = (): void => {
					if (!ctrlModifierState.toggle) {
						throw new Error('herdweb: toolbar Ctrl modifier is not initialized')
					}
					ctrlModifierState.toggle()
				}

				// Floating d-pad. send keys emit bytes directly (the typed-input
				// path); any other action type dispatches through the registry with
				// the same context capability as drawer buttons (hooks + attachment
				// guard + sendData). D-pad taps never move focus, so there is no
				// keyboard state to restore (kbWasOpen: false, no-op focusIfNeeded).
				const dpad = createDpad(term, effectiveConfig.dpad.keys, {
					executeAction: (action) => {
						const isGenerationCurrent = createAttachmentGuard(term)
						async function sendWithHooks(data: string): Promise<void> {
							const before = await actionHooks.runBeforeSendData({
								term,
								config: effectiveConfig,
								source: 'dpad',
								actionType: action.type,
								kbWasOpen: false,
								data,
							})
							if (before.blocked) return
							if (!isGenerationCurrent()) return
							sendData(term, before.data)
							await hooks.runAfterSendData({
								term,
								config: effectiveConfig,
								source: 'dpad',
								actionType: action.type,
								kbWasOpen: false,
								data: before.data,
							})
						}
						void actions
							.execute(action, {
								term,
								kbWasOpen: false,
								focusIfNeeded: () => {},
								sendText: sendWithHooks,
								sendRawText: sendWithHooks,
							})
							.catch((error) => {
								console.error('herdweb: d-pad action failed', error)
							})
					},
				})
				document.body.appendChild(dpad.element)

				// Create drawer (needed by toolbar for toggle)
				const drawer = createDrawer(term, effectiveConfig.drawer.buttons, {
					hooks: actionHooks,
					appConfig: effectiveConfig,
					actions,
					toggleCtrlModifier: toggleSharedCtrlModifier,
					openComboPicker: comboPicker.open,
				})
				document.body.appendChild(drawer.backdrop)
				document.body.appendChild(drawer.drawer)
				await hooks.runDrawerCreated({
					term,
					config: effectiveConfig,
					drawer: drawer.drawer,
					backdrop: drawer.backdrop,
				})
				closeComposerOverlays = () => {
					drawer.close()
					comboPicker.close()
					if (dpad.element.classList.contains('open')) dpad.toggle()
				}
				term.onConnectionStatusChange((status) => {
					if (status.state !== 'synced') closeComposerOverlays()
				})

				// Create toolbar
				const toolbarResult = createToolbar(
					term,
					effectiveConfig,
					drawer.open,
					actionHooks,
					actions,
					comboPicker.open,
					micController,
				)
				const stickyCtrlTerminal: XTerminal & {
					setStickyCtrlInputHandler?: (handler: (data: string) => string) => void
				} = term
				stickyCtrlTerminal.setStickyCtrlInputHandler?.(toolbarResult.transformStickyCtrlInput)
				ctrlModifierState.toggle = toolbarResult.toggleCtrlModifier
				const { element: toolbar } = toolbarResult
				if (targetPicker) toolbar.prepend(targetPicker.badge)
				document.body.appendChild(toolbar)
				document.body.appendChild(toolbarResult.ctrlIndicatorElement)
				await hooks.runToolbarCreated({ term, config: effectiveConfig, toolbar })

				// Floating button groups (always visible on touch devices)
				if (effectiveConfig.floatingButtons.length > 0) {
					const { elements: floatingEls } = createFloatingButtons(
						term,
						effectiveConfig.floatingButtons,
						effectiveConfig,
						actionHooks,
						actions,
						drawer.open,
						comboPicker.open,
						toggleSharedCtrlModifier,
					)
					for (const floatingEl of floatingEls) {
						document.body.appendChild(floatingEl)
					}
				}

				// Keyboard indicator (V1) — document-level so drawer and floating
				// ⌨ buttons reflect the state too, not just the toolbar's.
				syncKeyboardIndicators(keyboardController, document)
				keyboardController.subscribe(() => syncKeyboardIndicators(keyboardController, document))

				// Fail loud (T-E#6) when the keyboard mechanism is unavailable.
				reportKeyboardUnavailable(keyboardController)

				// Scroll buttons (opt-in — finger-drag scroll covers this by default)
				if (config.scrollButtons.enabled) {
					const { element: scrollButtons } = createScrollButtons(term, config.gestures.scroll)
					document.body.appendChild(scrollButtons)
				}

				// Gestures
				const gestureLock = createGestureLock()
				if (config.gestures.longPress.enabled) {
					attachLongPressGesture(term, gestureLock, drawer.isOpen)
				}
				if (config.gestures.swipe.enabled) {
					const indicator = attachSwipeGestures(term, config.gestures.swipe, drawer.isOpen)
					document.body.appendChild(indicator)
				}
				if (config.gestures.pinch.enabled) {
					attachPinchGestures(term, config.font, gestureLock)
				}
				if (config.gestures.scroll.enabled) {
					attachScrollGesture(term, config.gestures.scroll, gestureLock, drawer.isOpen)
				}
				if (config.gestures.doubleTap.enabled) {
					attachDoubleTapGesture(term, config.gestures.doubleTap, drawer.isOpen)
				}
				selectionMode.mount()

				// Height management
				const scheduleHeightResize = initHeightManager(toolbar, micController?.preview)
				const composer = micController?.preview
				const composerOpenChange = composer?.onOpenChange(scheduleHeightResize)
				const composerHeightChange = composer?.onHeightChange(scheduleHeightResize)
				disposeComposerResize = {
					dispose() {
						composerOpenChange?.dispose()
						composerHeightChange?.dispose()
					},
				}

				await hooks.runOverlayReady({ term, config, mobile })
				if (disposed || window.innerWidth >= config.mobile.widthThreshold) return
				let pendingInitData = config.mobile.initData
				if (pendingInitData === null) return

				// Subscription immediately reports an attachment that synced during overlay setup.
				mobileInitSubscription = term.onConnectionStatusChange(({ state }) => {
					if (state !== 'synced' || pendingInitData === null) return
					const data = pendingInitData
					pendingInitData = null
					const isGenerationCurrent = createAttachmentGuard(term)
					if (!term.isConnected()) return
					const context = {
						term,
						config,
						source: 'mobile-init',
						actionType: 'send',
						kbWasOpen: false,
						data,
					} as const
					void hooks
						.runBeforeSendData(context)
						.then(async (before) => {
							if (before.blocked || disposed || !isGenerationCurrent() || !term.isConnected())
								return
							sendData(term, before.data)
							await hooks.runAfterSendData({ ...context, data: before.data })
						})
						.catch((error) => console.error('herdweb: mobile init send failed', error))
				})
			} catch (error) {
				dispose()
				throw error
			}
		})
		.catch((error) => {
			console.error('herdweb: failed to initialise overlay', error)
		})
}
