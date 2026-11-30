/**
 * Touch-only interaction tests that reproduce GitHub issue #19:
 * buttons don't respond to taps on iPhone Safari.
 *
 * iOS Safari can fail to synthesise `click` after touch events on
 * dynamically created elements. We simulate this by dispatching only
 * touchend (via dispatchEvent) — no click follows. Buttons with only
 * click listeners will fail; buttons with touchend listeners will work.
 *
 * Playwright's tap() always dispatches touch + click, so it can't
 * reproduce the bug. dispatchEvent('touchend') is the key.
 */
import { expect, test } from './fixtures'

test.beforeEach(async ({ page }) => {
	await page.goto('/')
	await page.waitForSelector('#wt-toolbar', { timeout: 10_000 })
})

test('drawer toggle responds to touchend-only (no click)', async ({ page }) => {
	const toggle = page.locator('#wt-toolbar button', { hasText: '☰' })
	await expect(toggle).toBeVisible()

	// Dispatch only touchend — simulates iOS Safari not firing click
	await toggle.dispatchEvent('touchend', {
		touches: [],
		changedTouches: [],
		targetTouches: [],
	})

	const drawer = page.locator('#wt-drawer')
	await expect(drawer).toHaveClass(/open/)
})

test('drawer input button responds to touchstart + touchend', async ({ page }) => {
	// Open drawer via tap() (known working method) to set up state
	const toggle = page.locator('#wt-toolbar button', { hasText: '☰' })
	await toggle.tap()
	await expect(page.locator('#wt-drawer')).toHaveClass(/open/)

	// Drawer input buttons go through onAttachmentTap, which only honours a
	// touchend whose touchstart was captured on the same identifier — residual
	// touchend-only sequences stay rejected. tap() dispatches a real touch pair
	// (non-empty changedTouches, one identifier); the synthesised click after
	// it must not double-fire through the module-level touch guard.
	const drawerButton = page.locator('#wt-drawer-grid button').first()
	await expect(drawerButton).toBeVisible()
	await drawerButton.tap()

	await expect(page.locator('#wt-drawer')).not.toHaveClass(/open/)
})

test('backdrop responds to touchend-only', async ({ page }) => {
	const toggle = page.locator('#wt-toolbar button', { hasText: '☰' })
	await toggle.tap()
	await expect(page.locator('#wt-drawer')).toHaveClass(/open/)

	const backdrop = page.locator('#wt-backdrop')
	await backdrop.dispatchEvent('touchend', {
		touches: [],
		changedTouches: [],
		targetTouches: [],
	})

	await expect(page.locator('#wt-drawer')).not.toHaveClass(/open/)
})

test('drawer open → close → re-open cycle', async ({ page }) => {
	const toggle = page.locator('#wt-toolbar button', { hasText: '☰' })
	const drawer = page.locator('#wt-drawer')

	// Open
	await toggle.dispatchEvent('touchend', {
		touches: [],
		changedTouches: [],
		targetTouches: [],
	})
	await expect(drawer).toHaveClass(/open/)

	// Close via backdrop
	await page.locator('#wt-backdrop').dispatchEvent('touchend', {
		touches: [],
		changedTouches: [],
		targetTouches: [],
	})
	await expect(drawer).not.toHaveClass(/open/)

	// Re-open via tap — synthesised click must not re-close
	await toggle.tap()
	await expect(drawer).toHaveClass(/open/)
})

test('synthesised click from tap() hits backdrop (regression guard)', async ({ page }) => {
	// Proves the mechanism that caused the open-then-close bug still exists:
	// after touchend opens the drawer, synthesised mouse/click events fire at the
	// tap coordinates now covered by the backdrop.
	// In Chromium, mousedown/mouseup/click all target #wt-backdrop.
	// In WebKit (per W3C UI Events spec LCA rule), mousedown targets the original
	// button and mouseup targets #wt-backdrop, so the click event targets <body>
	// with coordinates over #wt-backdrop.
	// In both browsers, the module-level touch guard in tap.ts suppresses the onTap
	// click handler, so the drawer stays open despite the click reaching it.
	await page.evaluate(() => {
		const w = window as unknown as {
			__synthesisedClicks: {
				isTrusted: boolean
				targetId: string
				targetTag: string
				elementIdAtPoint: string
			}[]
		}
		w.__synthesisedClicks = []
		document.addEventListener(
			'click',
			(e) => {
				const elementAtPoint = document.elementFromPoint(e.clientX, e.clientY)
				w.__synthesisedClicks.push({
					isTrusted: e.isTrusted,
					targetId: (e.target as HTMLElement)?.id ?? '',
					targetTag: (e.target as HTMLElement)?.tagName ?? '',
					elementIdAtPoint: elementAtPoint?.id ?? '',
				})
			},
			{ capture: true },
		)
	})

	const toggle = page.locator('#wt-toolbar button', { hasText: '☰' })
	await toggle.tap()
	const clicks = () =>
		page.evaluate(
			() =>
				(
					window as unknown as {
						__synthesisedClicks: {
							isTrusted: boolean
							targetId: string
							targetTag: string
							elementIdAtPoint: string
						}[]
					}
				).__synthesisedClicks,
		)
	await expect.poll(clicks).not.toHaveLength(0)
	const [click] = await clicks()
	// The first compatibility click must be trusted and over the backdrop.
	expect(click?.isTrusted).toBe(true)
	expect(click?.elementIdAtPoint).toBe('wt-backdrop')

	// But the drawer should still be open (guard blocked the close)
	await expect(page.locator('#wt-drawer')).toHaveClass(/open/)
})

test('guide button responds to touchend-only', async ({ page }) => {
	// Open the drawer via touchend (no click follows on affected iOS Safari)
	const toggle = page.locator('#wt-toolbar button', { hasText: '☰' })
	await toggle.dispatchEvent('touchend', {
		touches: [],
		changedTouches: [],
		targetTouches: [],
	})
	await expect(page.locator('#wt-drawer')).toHaveClass(/open/)

	const guideBtn = page.locator('#wt-drawer-grid button', { hasText: 'Guide' })
	await expect(guideBtn).toBeVisible()
	await guideBtn.dispatchEvent('touchend', {
		touches: [],
		changedTouches: [],
		targetTouches: [],
	})

	const overlay = page.locator('#wt-help')
	await expect(overlay).toBeVisible()
})

test('one native tap on image upload calls the action and opens the file chooser once', async ({
	page,
}) => {
	const upload = page.locator('button[data-herdweb-action="image-upload"]')
	await expect(upload).toBeVisible()
	await expect
		.poll(() => page.evaluate(() => window.term?.getConnectionStatus().state))
		.toBe('synced')
	await upload.evaluate((button) => {
		const input = document.querySelector('#wt-image-drop input[type="file"]')
		if (!input) throw new Error('missing image upload input')
		const events: string[] = []
		const record = (name: string, event: Event) => {
			events.push(`${name}:${event.isTrusted}`)
			button.dataset.uploadEvents = events.join(',')
		}
		button.addEventListener('touchend', (event) => record('touchend', event), true)
		button.addEventListener('click', (event) => record('button-click', event), true)
		// The upload action calls input.click() synchronously, once per invocation.
		input.addEventListener('click', (event) => record('file-click', event), true)
	})

	let chooserCount = 0
	page.on('filechooser', () => {
		chooserCount++
	})
	await Promise.all([page.waitForEvent('filechooser'), upload.tap()])
	await expect(upload).toHaveAttribute('data-upload-events', /button-click:true/)
	expect(await upload.getAttribute('data-upload-events')).toBe(
		'touchend:true,file-click:false,button-click:true',
	)
	expect(chooserCount).toBe(1)
})

test('scroll buttons are not rendered by default', async ({ page }) => {
	await expect(page.locator('#wt-scroll-buttons')).toHaveCount(0)
})
