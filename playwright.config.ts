import { defineConfig, devices } from '@playwright/test'

const config = defineConfig({
	testDir: './tests/playwright',
	// The visual walkthrough spec runs only via playwright.visual.config.ts
	// (herdweb-visual.yml evidence pipeline); keep it out of this suite.
	testIgnore: ['**/herdweb-visual.spec.ts'],
	// Local request timing does not justify changing the shared suite timeout.
	timeout: 30_000,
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
