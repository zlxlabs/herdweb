import type { XTerminal } from '../types'
import { createAttachmentGuard } from './terminal'

/**
 * Activate on touchend for iOS Safari versions that drop the compatibility
 * click even on dynamically created buttons (#19, 5af6dda). Leave touchend
 * uncancelled so the browser can transfer focus on Android (d40fa46).
 *
 * Consume the next trusted click across the document: the touch action may
 * have opened an overlay at the same coordinates (e5a625d). Scripted clicks
 * (such as opening a file picker) leave the latch armed for the browser's
 * compatibility click. A new input sequence disarms it without a clock.
 */
let pendingTouchClick = false
const suppressedClicks = new WeakSet<Event>()

function consumeTouchClick(event: Event): void {
	if (!event.isTrusted || !pendingTouchClick) return
	pendingTouchClick = false
	// Keep that event suppressed along its entire path, including outer overlays.
	suppressedClicks.add(event)
}

function onPointerDown(event: PointerEvent): void {
	if (event.pointerType !== 'touch') _resetTouchGuard()
}

export function onTap(element: HTMLElement, handler: (e: Event) => void): void {
	// The DOM deduplicates these named capture listeners across registrations.
	const doc = element.ownerDocument
	doc.addEventListener('touchstart', _resetTouchGuard, { capture: true, passive: true })
	doc.addEventListener('pointerdown', onPointerDown, true)
	doc.addEventListener('keydown', _resetTouchGuard, true)
	doc.addEventListener('click', consumeTouchClick, true)

	element.addEventListener('touchend', (event) => {
		pendingTouchClick = true
		handler(event)
	})

	element.addEventListener('click', (event) => {
		// A control wired before mounting can receive a click without traversing the document.
		consumeTouchClick(event)
		if (!suppressedClicks.has(event)) handler(event)
	})
}

const forEachChangedTouch = (touches: TouchList, fn: (touch: Touch) => void): void => {
	for (let i = 0; i < touches.length; i++) {
		const touch = touches[i]
		if (touch) fn(touch)
	}
}

export function onAttachmentTap(
	term: XTerminal,
	element: HTMLElement,
	handler: (e: Event) => void,
): void {
	const touchGuards = new Map<number, () => boolean>()
	// Fail-closed: a touchend is only honoured for touches whose touchstart
	// was captured on this element. Empty changedTouches (synthetic/residual
	// sequences) and unknown identifiers find no guard and stay rejected.
	const touchendAllowed = (event: TouchEvent): boolean => {
		let allowed = false
		forEachChangedTouch(event.changedTouches, (touch) => {
			const guard = touchGuards.get(touch.identifier)
			touchGuards.delete(touch.identifier)
			if (guard?.()) allowed = true
		})
		return allowed
	}
	element.addEventListener('touchstart', (e: TouchEvent) => {
		forEachChangedTouch(e.changedTouches, (touch) => {
			touchGuards.set(touch.identifier, createAttachmentGuard(term))
		})
	})
	element.addEventListener('touchcancel', (e: TouchEvent) => {
		forEachChangedTouch(e.changedTouches, (touch) => {
			touchGuards.delete(touch.identifier)
		})
	})
	onTap(element, (event) => {
		if (event.type === 'touchend' && event instanceof TouchEvent) {
			if (!touchendAllowed(event)) return
		}
		handler(event)
	})
}

/** Reset the pending compatibility click, including between tests. */
export function _resetTouchGuard(): void {
	pendingTouchClick = false
}
