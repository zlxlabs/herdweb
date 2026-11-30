import { expect, test } from './fixtures'

test.beforeEach(async ({ page, browserName }) => {
	test.skip(browserName !== 'webkit', 'iPhone WebKit compatibility-click regression')
	await page.goto('/')
})

test('one native tap toggles once even when overdue timers run before the compatibility click', async ({
	page,
}) => {
	const toggle = page.locator('#wt-toolbar button', { hasText: '✥' })
	const pad = page.locator('#wt-dpad')
	await expect(pad).not.toHaveClass(/\bopen\b/)
	await toggle.evaluate((button) => {
		const pad = document.querySelector('#wt-dpad')
		if (!(pad instanceof HTMLElement)) throw new Error('missing d-pad')
		let transitions = 0
		new MutationObserver((records) => {
			const isOpen = (classes: string | null) => classes?.split(' ').includes('open') ?? false
			transitions += records.filter((record, index) => {
				const next = records[index + 1]
				return isOpen(record.oldValue) !== isOpen(next ? next.oldValue : pad.className)
			}).length
			pad.dataset.openTransitions = String(transitions)
		}).observe(pad, { attributes: true, attributeFilter: ['class'], attributeOldValue: true })

		// Model the timer task winning after a stall. WebKit can send mousedown
		// and click in one native task, so a busy loop alone need not let due
		// timers run. Drain timeouts scheduled by this touchend at mousedown;
		// the browser still delivers the original trusted click unchanged.
		const timerHost: Window = window
		const schedule = timerHost.setTimeout.bind(timerHost)
		const due: { at: number; run: () => void }[] = []
		window.addEventListener(
			'touchend',
			() => {
				timerHost.setTimeout = (callback, delay = 0, ...args) => {
					const id = schedule(callback, delay, ...args)
					if (typeof callback === 'function') {
						due.push({
							at: performance.now() + delay,
							run: () => {
								window.clearTimeout(id)
								callback(...args)
							},
						})
					}
					return id
				}
			},
			{ capture: true, once: true },
		)
		window.addEventListener(
			'mousedown',
			() => {
				timerHost.setTimeout = schedule
				const until = performance.now() + 450
				while (performance.now() < until) {
					/* block the main thread */
				}
				for (const timer of due) if (timer.at <= performance.now()) timer.run()
			},
			{ capture: true, once: true },
		)
		window.addEventListener(
			'click',
			(event) => {
				pad.dataset.nativeClick = String(event.isTrusted && event.composedPath().includes(button))
			},
			{ capture: true, once: true },
		)
	})

	await toggle.tap()
	await expect(pad).toHaveAttribute('data-native-click', 'true')
	await expect(pad).toHaveAttribute('data-open-transitions', '1')
	await expect(pad).toHaveClass(/\bopen\b/)
})

test('mouse and keyboard can activate after a touch sequence with no compatibility click', async ({
	page,
}) => {
	const toggle = page.locator('#wt-toolbar button', { hasText: '✥' })
	const pad = page.locator('#wt-dpad')
	const swipeWithoutClick = async () => {
		// Synthetic touch events model the case where the browser skips click.
		for (const type of ['touchstart', 'touchmove', 'touchend']) {
			await toggle.dispatchEvent(type, { touches: [], changedTouches: [], targetTouches: [] })
		}
		await expect(pad).toHaveClass(/\bopen\b/)
	}
	await swipeWithoutClick()
	await toggle.click()
	await expect(pad).not.toHaveClass(/\bopen\b/)
	await swipeWithoutClick()
	await toggle.press('Space')
	await expect(pad).not.toHaveClass(/\bopen\b/)
})
