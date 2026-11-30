import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { XTerminal } from '../src/types'
import { _resetTouchGuard, onAttachmentTap, onTap } from '../src/util/tap'

function touch(id: number, target: EventTarget): Touch {
	return { identifier: id, target, clientX: 0, clientY: 0 } as unknown as Touch
}

// Happy DOM cannot produce native input. Mark only the browser click under test.
function dispatchTrustedClick(target: HTMLElement): void {
	const click = new MouseEvent('click', { bubbles: true })
	Object.defineProperty(click, 'isTrusted', { value: true })
	target.dispatchEvent(click)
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
		element.dispatchEvent(new TouchEvent('touchend'))
		dispatchTrustedClick(element)
		expect(handler).toHaveBeenCalledOnce()
	})

	test('a scripted click runs normally without consuming the pending compatibility click', () => {
		const source = document.createElement('button')
		const target = document.createElement('button')
		const scriptedClick = new MouseEvent('click', { bubbles: true })
		Object.defineProperty(scriptedClick, 'isTrusted', { value: false })
		const sourceHandler = vi.fn((event: Event) => {
			if (event.type === 'touchend') target.dispatchEvent(scriptedClick)
		})
		const targetHandler = vi.fn()
		document.body.append(source, target)
		onTap(source, sourceHandler)
		onTap(target, targetHandler)

		source.dispatchEvent(new TouchEvent('touchend'))
		expect(targetHandler).toHaveBeenCalledExactlyOnceWith(scriptedClick)
		dispatchTrustedClick(source)
		expect(sourceHandler).toHaveBeenCalledOnce()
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
		dispatchTrustedClick(element)
		expect(handler).toHaveBeenCalledOnce()
		dispatchTrustedClick(element)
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
		dispatchTrustedClick(b)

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
		dispatchTrustedClick(document.body)
		dispatchTrustedClick(a)
		expect(handler).toHaveBeenCalledTimes(2)
	})

	test.each([
		['touchstart', new TouchEvent('touchstart', { bubbles: true })],
		['mouse down', new PointerEvent('pointerdown', { bubbles: true, pointerType: 'mouse' })],
		['pen down', new PointerEvent('pointerdown', { bubbles: true, pointerType: 'pen' })],
		['keydown', new KeyboardEvent('keydown', { bubbles: true })],
	])('a new %s clears a pending click that never arrived', (_inputName, input) => {
		const a = document.createElement('button')
		const handler = vi.fn()
		onTap(a, handler)
		document.body.append(a)
		a.dispatchEvent(new TouchEvent('touchend'))
		a.dispatchEvent(input)
		dispatchTrustedClick(a)
		expect(handler).toHaveBeenCalledTimes(2)
	})

	test('touch pointerdown does not disarm the pending compatibility click', () => {
		const button = document.createElement('button')
		const handler = vi.fn()
		document.body.append(button)
		onTap(button, handler)
		button.dispatchEvent(new TouchEvent('touchend'))
		button.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerType: 'touch' }))
		dispatchTrustedClick(button)
		expect(handler).toHaveBeenCalledOnce()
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
