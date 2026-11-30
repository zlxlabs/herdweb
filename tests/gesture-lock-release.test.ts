import { afterEach, expect, test, vi } from 'vitest'
import { FONT_SIZE_STORAGE_KEY } from '../src/actions/registry'
import { defaultConfig } from '../src/config'
import { createGestureLock } from '../src/gestures/lock'
import { LONG_PRESS_MS, attachLongPressGesture } from '../src/gestures/long-press'
import { attachPinchGestures } from '../src/gestures/pinch'
import { attachScrollGesture } from '../src/gestures/scroll'
import { mockTerminalWithSent } from './fixtures'

function setupScreen() {
	vi.useFakeTimers({
		toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'],
	})
	const screen = document.createElement('div')
	screen.className = 'xterm-screen'
	vi.spyOn(screen, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, 480))
	document.body.append(screen)
	const term = { ...mockTerminalWithSent(), isMouseReportingActive: true }
	const lock = createGestureLock()
	// Same screen, shared lock, and production installation order.
	attachLongPressGesture(term, lock, () => false)
	attachPinchGestures(term, defaultConfig.font, lock)
	attachScrollGesture(
		term,
		{ ...defaultConfig.gestures.scroll, strategy: 'keys' },
		lock,
		() => false,
	)
	const touch = (identifier: number, clientX: number, clientY: number): Touch =>
		({ identifier, clientX, clientY, target: screen }) as Touch
	const dispatch = (type: string, touches: Touch[]) =>
		screen.dispatchEvent(new TouchEvent(type, { touches, bubbles: true, cancelable: true }))
	return { term, lock, touch, dispatch }
}

afterEach(() => {
	vi.useRealTimers()
	document.body.replaceChildren()
	localStorage.clear()
})

test.each(['touchcancel', 'touchend'])('pinch %s hands off to scroll and long-press', (end) => {
	const { term, lock, touch, dispatch } = setupScreen()
	const first = touch(1, 15, 25)
	dispatch('touchstart', [first, touch(2, 115, 25)])
	dispatch('touchmove', [first, touch(2, 165, 25)])
	expect(term.options.fontSize).toBe(21)
	expect(lock.current).toBe('pinch')

	dispatch(end, [])
	expect(lock.current).toBe('none')
	expect(localStorage.getItem(FONT_SIZE_STORAGE_KEY)).toBe('21')

	dispatch('touchstart', [first])
	dispatch('touchmove', [touch(1, 15, 50)])
	expect(lock.current).toBe('scroll')
	vi.advanceTimersToNextFrame()
	expect(term.sent).toEqual(['\x1b[5~'])
	dispatch('touchend', [])
	expect(lock.current).toBe('none')

	dispatch('touchstart', [first])
	vi.advanceTimersByTime(LONG_PRESS_MS)
	expect(lock.current).toBe('long-press')
	expect(term.sent).toEqual(['\x1b[5~', '\x1b[<2;2;2M', '\x1b[<2;2;2m'])
	dispatch('touchcancel', [])
	expect(lock.current).toBe('none')
})

test.each(['touchend', 'touchcancel'])('%s clears orphaned ownership at zero contacts', (end) => {
	const { lock, touch, dispatch } = setupScreen()
	// Model an adapter that forgot to release: long-press has no local claim.
	lock.current = 'long-press'
	dispatch(end, [touch(1, 15, 25)])
	expect(lock.current).toBe('long-press')
	dispatch(end, [])
	expect(lock.current).toBe('none')
})
