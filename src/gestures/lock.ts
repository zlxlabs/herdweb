/** Gesture types that can claim the lock */
export type GestureType = 'none' | 'pinch' | 'scroll' | 'long-press'

/** Shared lock so only one gesture owns two-finger input at a time */
export interface GestureLock {
	current: GestureType
}

/** Create a gesture lock in the unclaimed state */
export function createGestureLock(): GestureLock {
	return { current: 'none' }
}

const releaseScreens = new WeakMap<GestureLock, Element>()

/** Enforce idle on the last contact, after adapter cleanup in the capture phase. */
export function attachGestureLockRelease(screen: Element, lock: GestureLock): void {
	if (releaseScreens.get(lock) === screen) return
	releaseScreens.set(lock, screen)
	const release = (event: Event): void => {
		if (event instanceof TouchEvent && event.touches.length === 0) resetLock(lock)
	}
	screen.addEventListener('touchend', release, { passive: true })
	screen.addEventListener('touchcancel', release, { passive: true })
}

/** Try to claim the lock. Succeeds only if no gesture owns it yet. */
export function tryLock(lock: GestureLock, type: GestureType): boolean {
	if (lock.current !== 'none') return false
	lock.current = type
	return true
}

/** Release the lock back to unclaimed */
export function resetLock(lock: GestureLock): void {
	lock.current = 'none'
}
