import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { XTerminal } from '../src/types'
import { _resetTouchGuard, onAttachmentTap, onTap } from '../src/util/tap'

function touch(id: number, target: EventTarget): Touch {
	return { identifier: id, target, clientX: 0, clientY: 0 } as unknown as Touch
}

function mockAttachmentTerm(
	initial: string | null,
): XTerminal & { setAttachment(id: string | null): void } {
	let attachmentId = initial
	return {
		getAttachmentId: () => attachmentId,
		setAttachment(id: string | null) {
			attachmentId = id
		},
	} as XTerminal & { setAttachment(id: string | null): void }
}

describe('onTap', () => {
	beforeEach(() => {
		_resetTouchGuard()
	})

	afterEach(() => {
		document.body.replaceChildren()
		vi.useRealTimers()
	})

	test('fires handler on click', () => {
		const element = document.createElement('button')
		const handler = vi.fn()
		onTap(element, handler)
		element.click()
		expect(handler).toHaveBeenCalledOnce()
	})

	test('fires handler on touchend', () => {
		const element = document.createElement('button')
		const handler = vi.fn()
		onTap(element, handler)
		element.dispatchEvent(new TouchEvent('touchend'))
		expect(handler).toHaveBeenCalledOnce()
	})

	test('does not double-fire when touchend precedes click', () => {
		const element = document.createElement('button')
		const handler = vi.fn()
		onTap(element, handler)
		document.body.append(element)
		element.dispatchEvent(new TouchEvent('touchend'))
		element.click()
		expect(handler).toHaveBeenCalledOnce()
	})

	test('touchend does not call preventDefault', () => {
		const element = document.createElement('button')
		onTap(element, () => {})
		const event = new TouchEvent('touchend', { cancelable: true })
		element.dispatchEvent(event)
		expect(event.defaultPrevented).toBe(false)
	})

	test('first click is consumed even after the old timeout; second click is allowed', () => {
		vi.useFakeTimers()
		const element = document.createElement('button')
		const handler = vi.fn()
		onTap(element, handler)
		document.body.append(element)

		element.dispatchEvent(new TouchEvent('touchend'))
		vi.advanceTimersByTime(450)
		element.click()
		expect(handler).toHaveBeenCalledOnce()
		element.click()
		expect(handler).toHaveBeenCalledTimes(2)
	})

	test('touchend on element A suppresses the whole click on element B and its parent', () => {
		vi.useFakeTimers()
		const a = document.createElement('button')
		const backdrop = document.createElement('div')
		const b = document.createElement('button')
		const handlerA = vi.fn()
		const handlerB = vi.fn()
		const handlerBackdrop = vi.fn()
		onTap(a, handlerA)
		onTap(b, handlerB)
		onTap(backdrop, handlerBackdrop)
		backdrop.append(b)
		document.body.append(a, backdrop)

		a.dispatchEvent(new TouchEvent('touchend'))
		vi.advanceTimersByTime(450)
		b.click()

		expect(handlerA).toHaveBeenCalledOnce()
		expect(handlerB).not.toHaveBeenCalled()
		expect(handlerBackdrop).not.toHaveBeenCalled()
	})

	test('click outside any tap control still consumes the pending click', () => {
		const a = document.createElement('button')
		const handler = vi.fn()
		onTap(a, handler)
		document.body.append(a)
		a.dispatchEvent(new TouchEvent('touchend'))
		document.body.click()
		a.click()
		expect(handler).toHaveBeenCalledTimes(2)
	})

	test.each([
		new TouchEvent('touchstart', { bubbles: true }),
		new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' }),
		new KeyboardEvent('keydown', { bubbles: true }),
	])('a new $type clears a pending click that never arrived', (input) => {
		const a = document.createElement('button')
		const handler = vi.fn()
		onTap(a, handler)
		document.body.append(a)
		a.dispatchEvent(new TouchEvent('touchend'))
		a.dispatchEvent(input)
		a.click()
		expect(handler).toHaveBeenCalledTimes(2)
	})
})

describe('onAttachmentTap', () => {
	beforeEach(() => {
		_resetTouchGuard()
	})

	test('F1 on A then F2 on B: F1 end zero bytes, F2 end exactly one', () => {
		const term = mockAttachmentTerm('att-a')
		const button = document.createElement('button')
		const handler = vi.fn()
		onAttachmentTap(term, button, handler)
		const f1 = touch(1, button)
		const f2 = touch(2, button)
		button.dispatchEvent(new TouchEvent('touchstart', { touches: [f1], changedTouches: [f1] }))
		term.setAttachment('att-b')
		button.dispatchEvent(new TouchEvent('touchstart', { touches: [f1, f2], changedTouches: [f2] }))
		button.dispatchEvent(new TouchEvent('touchend', { touches: [f2], changedTouches: [f1] }))
		expect(handler).not.toHaveBeenCalled()
		button.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [f2] }))
		expect(handler).toHaveBeenCalledOnce()
	})

	test('touchcancel, unknown identifier, and empty changedTouches all fail closed', () => {
		const term = mockAttachmentTerm('att-a')
		const button = document.createElement('button')
		const handler = vi.fn()
		onAttachmentTap(term, button, handler)
		button.dispatchEvent(new TouchEvent('touchstart', { changedTouches: [touch(1, button)] }))
		button.dispatchEvent(new TouchEvent('touchcancel', { changedTouches: [touch(1, button)] }))
		button.dispatchEvent(new TouchEvent('touchend', { changedTouches: [touch(1, button)] }))
		button.dispatchEvent(new TouchEvent('touchend', { changedTouches: [touch(9, button)] }))
		button.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [] }))
		expect(handler).not.toHaveBeenCalled()
	})
})
