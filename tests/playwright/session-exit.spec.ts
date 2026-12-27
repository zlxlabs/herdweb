import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './fixtures'
import { startIsolatedServe } from './isolated-serve'
import noReconnectConfig from './session-exit.config'

const noReconnectConfigPath = join(import.meta.dirname, 'session-exit.config.ts')
void noReconnectConfig
const reconnectConfigDir = mkdtempSync(join(tmpdir(), 'herdweb-session-exit-config-'))
const reconnectConfigPath = join(reconnectConfigDir, 'herdweb.config.ts')
writeFileSync(reconnectConfigPath, 'export default { reconnect: { enabled: true } }\n')
test.afterAll(() => rmSync(reconnectConfigDir, { recursive: true, force: true }))
const naturalExitServeOptions = { detached: false, killWithParent: false }

test('isolated serve immediately diagnoses unexpected process exit after readiness', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'herdweb-serve-exit-fixture-'))
	const configPath = join(dir, 'herdweb.config.mjs')
	const trigger = join(dir, 'exit')
	writeFileSync(
		configPath,
		`
		import { watchFile, unwatchFile } from 'node:fs';
		watchFile(${JSON.stringify(trigger)}, { interval: 20 }, (stat) => {
			if (!stat.isFile()) return;
			unwatchFile(${JSON.stringify(trigger)});
			process.stderr.write('serve crash fixture\\n', () => process.exit(17));
		});
		export default {};
	`,
	)

	try {
		const serve = await startIsolatedServe({ configPath, command: ['cat'] })
		let closeFailure: unknown
		try {
			const result = serve.exited.catch((error: unknown) => error)
			writeFileSync(trigger, '')
			await expect
				.poll(() => Promise.race([result, Promise.resolve(null)]), { timeout: 2_000 })
				.toEqual(
					expect.objectContaining({
						message: expect.stringMatching(/exit code 17[\s\S]*serve crash fixture/),
					}),
				)
		} finally {
			closeFailure = await serve.close().catch((error: unknown) => error)
		}
		expect(closeFailure).toBe(await serve.exited.catch((error: unknown) => error))
		expect(existsSync(serve.home)).toBe(false)
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

test('isolated serve closes a non-detached process with SIGTERM after readiness', async () => {
	const dir = mkdtempSync(join(tmpdir(), 'herdweb-serve-signal-fixture-'))
	const configPath = join(dir, 'herdweb.config.mjs')
	const marker = join(dir, 'signal')
	writeFileSync(
		configPath,
		`
		import { writeFileSync } from 'node:fs';
		process.once('SIGTERM', () => writeFileSync(${JSON.stringify(marker)}, 'SIGTERM'));
		export default {};
	`,
	)
	try {
		const serve = await startIsolatedServe({ ...naturalExitServeOptions, configPath })
		await serve.close()
		expect(await serve.exited).toBe(0)
		expect(readFileSync(marker, 'utf8')).toBe('SIGTERM')
	} finally {
		rmSync(dir, { recursive: true, force: true })
	}
})

/** Keyboard input sent while not synced is dropped by design (with a "Not sent"
 *  notice) — marker text rendering only proves a past sync, not the state at
 *  input time. Wait for the observable ready condition so the terminating \r
 *  is guaranteed to reach the PTY and end the command. */
async function awaitSynced(page: import('@playwright/test').Page): Promise<void> {
	await expect
		.poll(() => page.evaluate(() => window.term?.getConnectionStatus().state))
		.toBe('synced')
}

const endingCommand = (marker: string): string[] => [
	'bash',
	'--norc',
	'--noprofile',
	'-lc',
	`printf "${marker}\\n"; read -r; exit 0`,
]

test.describe('session exit with reconnect', () => {
	test.use({
		serveOptions: {
			...naturalExitServeOptions,
			command: endingCommand('session-exit-e2e'),
			configPath: reconnectConfigPath,
		},
	})

	test('ended command closes the session and shows reconnect overlay', async ({ page, serve }) => {
		await page.goto(serve.url)
		await expect(page.locator('body')).toContainText('session-exit-e2e')
		await awaitSynced(page)
		await page.evaluate(() => window.term?.input('\r', true))
		await expect(page.locator('#herdweb-reconnect-overlay')).toBeVisible({ timeout: 10_000 })
		await expect(page.locator('#herdweb-reconnect-overlay')).toContainText(
			'Session ended — restart herdweb to start a new one.',
		)
		expect((await fetch(serve.url)).ok).toBe(true)
		await serve.close()
	})
})

test.describe('session exit without reconnect', () => {
	test.use({
		serveOptions: {
			...naturalExitServeOptions,
			command: endingCommand('session-exit-no-reconnect'),
			configPath: noReconnectConfigPath,
		},
	})

	test('ended command shows a status overlay when reconnect is disabled', async ({
		page,
		serve,
	}) => {
		await page.goto(serve.url)
		await expect(page.locator('body')).toContainText('session-exit-no-reconnect')
		await awaitSynced(page)
		await page.evaluate(() => window.term?.input('\r', true))
		await expect(page.locator('#herdweb-session-status')).toBeVisible({ timeout: 10_000 })
		await expect(page.locator('#herdweb-session-status')).toContainText('Session ended')
		await expect(page.locator('#herdweb-reconnect-overlay')).toHaveCount(0)
		await page.reload()
		await expect(page.locator('#herdweb-session-status')).toBeVisible({ timeout: 10_000 })
		await expect(page.locator('#herdweb-session-status')).toContainText('Session ended')
		expect((await fetch(serve.url)).ok).toBe(true)
		await serve.close()
	})
})
