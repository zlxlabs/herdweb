import { defineConfig, devices } from '@playwright/test'

const config = defineConfig({
	testDir: './tests/playwright',
	// Builds the serve bundle + browser assets once per run (see the file header):
	// per-test `tsx cli.ts serve` compilation used to dominate the 30s budget (#267).
	globalSetup: './tests/playwright/global-setup.ts',
	// The visual walkthrough spec runs only via playwright.visual.config.ts
	// (herdweb-visual.yml evidence pipeline); keep it out of this suite.
	testIgnore: ['**/herdweb-visual.spec.ts'],
	// Local request timing does not justify changing the shared suite timeout.
	timeout: 30_000,
	// Workers stay at the Playwright default (half of the logical CPUs): CI's
	// `Running 80 tests using 8 workers` IS that default on a 16-CPU runner, so the
	// job never oversubscribed the CPUs it can see. #267 was per-test serve
	// compilation (see globalSetup above), not worker count.
	retries: process.env.CI ? 2 : 0,
	// Tests rescued only via retry must fail the run, otherwise CI green cannot serve as a reliable signal.
	failOnFlakyTests: !!process.env.CI,
	projects: [
		{
			name: 'chromium-android',
			use: {
				...devices['Pixel 5'],
				launchOptions: {
					args: [
						'--use-fake-device-for-media-stream',
						'--use-fake-ui-for-media-stream',
						'--enable-features=WebPush',
					],
				},
			},
		},
		{
			name: 'webkit-iphone',
			use: { ...devices['iPhone 13'] },
		},
	],
})

const projectName = process.env.HERDWEB_PW_PROJECTS
if (projectName !== undefined) {
	const project = config.projects?.find(({ name }) => name === projectName)
	if (!project) throw new Error(`Unknown HERDWEB_PW_PROJECTS: ${JSON.stringify(projectName)}`)
	config.projects = [project]
}

export default config
