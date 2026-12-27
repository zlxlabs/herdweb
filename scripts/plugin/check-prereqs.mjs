#!/usr/bin/env node
/**
 * Manifest build step 1: fail fast with a short, specific message.
 * Output is capped at 10 lines so herdr truncation still shows the cause.
 * Checked tools must match what the runner actually needs at runtime.
 */
import { spawnSync } from 'node:child_process'

const INSTALL_HINTS = [
	'Debian/Ubuntu:  sudo apt install python3 make g++',
	'Fedora:         sudo dnf install python3 make gcc-c++',
	'Arch:           sudo pacman -S python make gcc',
	'Alpine:         sudo apk add python3 make g++',
]

function canRun(cmd) {
	const result = spawnSync(cmd, ['--version'], {
		encoding: 'utf8',
		timeout: 8_000,
		stdio: ['ignore', 'pipe', 'pipe'],
	})
	return result.status === 0
}

function canFlockHelper() {
	const py = spawnSync('python3', ['-c', 'import fcntl'], {
		timeout: 8_000,
		stdio: 'ignore',
	})
	if (py.status === 0) return true
	const pl = spawnSync('perl', ['-e', 'use Fcntl qw(:flock)'], {
		timeout: 8_000,
		stdio: 'ignore',
	})
	return pl.status === 0
}

function missingToolchain() {
	const missing = []
	if (!canRun('python3')) missing.push('python3')
	if (!canRun('make')) missing.push('make')
	if (!(canRun('c++') || canRun('g++'))) missing.push('g++')
	return missing
}

function printAndFail(lines) {
	const capped = lines.filter((line) => line !== undefined).slice(0, 10)
	for (const line of capped) console.error(line)
	process.exit(1)
}

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 18) || (major === 23 && minor < 6)) {
	printAndFail([
		`原生加载 herdweb.config.ts 需要 Node.js >= 22.18.0（23.x 需 >= 23.6.0；当前: v${process.versions.node}）。`,
		'例如用 fnm 升级：fnm install 24 && fnm use 24',
		'升级后重跑：herdr plugin install zlxlabs/herdweb',
	])
}

const checkToolchain = process.platform === 'linux'
const missing = checkToolchain ? missingToolchain() : []
const flockMissing = !canFlockHelper()

if (missing.length === 0 && !flockMissing) {
	const extra = checkToolchain ? ', linux toolchain present' : ', flock helper present'
	console.log(`herdweb plugin prerequisites ok (node v${process.versions.node}${extra})`)
	process.exit(0)
}

const lines = []
if (missing.length === 0) {
	lines.push('herdweb plugin 需要 python3 或 perl 才能持 flock 锁。')
	lines.push('macOS 通常自带 /usr/bin/perl。Linux 装 python3 即可（编译 node-pty 也需要）。')
	lines.push('装好后重跑：herdr plugin install zlxlabs/herdweb')
} else {
	lines.push('herdweb 在 Linux 上需要本地编译 node-pty（npm 包不带 Linux 预编译）。')
	const items = [...missing, ...(flockMissing ? ['python3|perl'] : [])]
	lines.push(`缺少：${items.join(', ')}`)
	lines.push('')
	lines.push(...INSTALL_HINTS)
	lines.push('')
	lines.push('macOS 不需要 C++ 工具链（包内已有预编译），但需要 python3 或 perl。')
	lines.push('装好后重跑：herdr plugin install zlxlabs/herdweb')
}

printAndFail(lines)
