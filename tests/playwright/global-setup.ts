/**
 * Build the serve entry and the browser assets for Playwright and the Vitest
 * isolated-serve lifecycle test.
 *
 * Every isolated-serve spec used to spawn `tsx cli.ts serve`, paying a full cold
 * TypeScript compile (~12s) inside its own 30s test budget (#267). Building here
 * keeps the serve command line and its flags identical while the per-test cost
 * drops to a plain `node` module load.
 */
import { mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { build } from 'esbuild'
import { writeClientBundle, writeSwBundle, writeWorkletBundle } from '../../build'
import { PREBUILT_SERVE_DIR, PREBUILT_SERVE_ENTRY } from './isolated-serve'

const repoRoot = join(import.meta.dirname, '../..')

export default async function buildPrebuiltServe(): Promise<void> {
	rmSync(PREBUILT_SERVE_DIR, { recursive: true, force: true })
	mkdirSync(PREBUILT_SERVE_DIR, { recursive: true })
	// The bundle runs as a published build, so it serves these assets from its own
	// directory instead of re-bundling the client on every serve start.
	await writeClientBundle(PREBUILT_SERVE_DIR)
	await writeSwBundle(PREBUILT_SERVE_DIR)
	await writeWorkletBundle(PREBUILT_SERVE_DIR)
	await build({
		entryPoints: [join(repoRoot, 'cli.ts')],
		bundle: true,
		// Keep node_modules imports resolvable at runtime (node-pty ships native
		// prebuilds); only the herdweb source graph is bundled.
		packages: 'external',
		platform: 'node',
		format: 'esm',
		target: 'node22',
		outfile: PREBUILT_SERVE_ENTRY,
		logLevel: 'error',
	})
}
