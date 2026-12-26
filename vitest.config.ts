import { defineConfig } from 'vitest/config'

const DOM_TESTS = [
	'tests/asr-engine.test.ts',
	'tests/attach-rejected-reconnect.test.ts',
	'tests/client-connection.test.ts',
	'tests/client-send-backlog.test.ts',
	'tests/client-targets.test.ts',
	'tests/composer-send-claim.test.ts',
	'tests/gesture-lock-release.test.ts',
	'tests/gestures.test.ts',
	'tests/notify-push.test.ts',
	'tests/tap.test.ts',
	'tests/target-restore.test.ts',
]

export default defineConfig({
	test: {
		testTimeout: 30_000,
		projects: [
			{
				extends: true,
				test: {
					name: { label: 'node', color: 'green' },
					include: ['tests/**/*.test.ts'],
					exclude: DOM_TESTS,
					environment: 'node',
				},
			},
			{
				extends: true,
				test: {
					name: { label: 'dom', color: 'blue' },
					include: DOM_TESTS,
					environment: 'happy-dom',
				},
			},
		],
		coverage: {
			provider: 'v8',
			reporter: ['text-summary', 'html', 'json-summary'],
			reportsDirectory: 'coverage',
			all: true,
			excludeAfterRemap: true,
			thresholds: {
				statements: 70,
				branches: 82,
				functions: 78,
				lines: 70,
			},
			include: ['src/**/*.ts', 'build.ts'],
			exclude: [
				'**/*.d.ts',
				'**/node_modules/**',
				'coverage/**',
				'dist/**',
				'tests/**',
				'demo/**',
				'scripts/**',
				'playwright.config.ts',
				'tsdown.config.ts',
				'vitest.config.ts',
				'src/client-entry.ts',
				'src/index.ts',
				'src/types.ts',
			],
		},
	},
})
