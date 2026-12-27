import { writeSync } from 'node:fs'
import { ReadStream } from 'node:tty'
import { type IPty as NodePty, type IPtyForkOptions, spawn } from 'node-pty'
import { ensureNodePtySpawnHelperExecutable } from './util/spawn-helper'

export type IPty = Pick<
	NodePty,
	'pid' | 'cols' | 'rows' | 'write' | 'resize' | 'onData' | 'onExit' | 'pause' | 'resume' | 'kill'
>

export function spawnPty(file: string, args: readonly string[], options: IPtyForkOptions): IPty {
	ensureNodePtySpawnHelperExecutable()
	const pty = spawn(file, [...args], options)
	if (process.platform === 'win32') return pty

	// node-pty opens the Unix master O_NONBLOCK. Its async fs.write queue
	// outlives the fd owner, but tty.write can spin on EAGAIN on the JS thread.
	// Check the owner and make each nonblocking syscall in the same JS turn.
	if (
		!('_socket' in pty) ||
		!(pty._socket instanceof ReadStream) ||
		!('fd' in pty) ||
		typeof pty.fd !== 'number'
	) {
		pty.kill()
		throw new Error('Unexpected node-pty Unix TTY stream')
	}
	const tty = pty._socket
	const fd = pty.fd
	const pending: Buffer[] = []
	let scheduled: ReturnType<typeof setTimeout> | undefined

	const discardWrites = (): void => {
		clearTimeout(scheduled)
		scheduled = undefined
		pending.length = 0
	}
	tty.once('close', discardWrites)

	const requireOpenTty = (): void => {
		if (!tty.writable) {
			throw Object.assign(new Error('PTY TTY stream is closed'), { code: 'EBADF' })
		}
	}

	function drainWrites(deferred: boolean): void {
		scheduled = undefined
		const chunk = pending[0]
		if (!chunk) return
		if (!tty.writable) {
			discardWrites()
			return
		}
		let written = 0
		try {
			written = writeSync(fd, chunk)
		} catch (error) {
			const code = error instanceof Error && 'code' in error ? error.code : undefined
			if (code !== 'EAGAIN') {
				discardWrites()
				if (!deferred) throw error
				if (code !== 'EBADF' && code !== 'EIO' && code !== 'ESRCH') {
					console.error('herdweb: PTY-WRITE-ERROR', JSON.stringify({ pid: pty.pid, code }))
				}
				return
			}
		}
		if (written === chunk.length) pending.shift()
		else if (written > 0) pending[0] = chunk.subarray(written)
		// Yield between partial writes. When the kernel has no room, wait a
		// few milliseconds instead of spinning until the foreground app reads.
		if (pending.length > 0) scheduled = setTimeout(drainWrites, written === 0 ? 4 : 0, true)
	}

	// Keep the guarded methods independent of node-pty replacing its own
	// write method with a no-op during close, before notifying onExit.
	return {
		pid: pty.pid,
		get cols() {
			return pty.cols
		},
		get rows() {
			return pty.rows
		},
		onData: pty.onData,
		onExit: pty.onExit,
		pause: () => pty.pause(),
		resume: () => pty.resume(),
		kill: (signal) => pty.kill(signal),
		write(data) {
			requireOpenTty()
			if (data.length === 0) return
			pending.push(Buffer.from(data))
			if (scheduled === undefined) drainWrites(false)
		},
		resize(cols, rows) {
			requireOpenTty()
			pty.resize(cols, rows)
		},
	}
}
