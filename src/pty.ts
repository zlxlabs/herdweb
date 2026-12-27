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

	// node-pty 1.1's Unix writer queues fs.write calls against a bare fd. The
	// read stream can close that fd while a write is outstanding. Use the same
	// libuv TTY handle for reads and writes so pending writes are owned by the
	// handle that closes them, not by a descriptor number that may be reused.
	if (!('_socket' in pty) || !(pty._socket instanceof ReadStream)) {
		pty.kill()
		throw new Error('Unexpected node-pty Unix TTY stream')
	}
	const tty = pty._socket
	const requireOpenTty = (): void => {
		if (!tty.writable) {
			throw Object.assign(new Error('PTY TTY stream is closed'), { code: 'EBADF' })
		}
	}

	// node-pty delegates socket errors when there is a second listener. Preserve
	// its expected read-side errors and handle the new write-side close errors;
	// unrelated errors still fail loudly as they do with node-pty alone.
	tty.on('error', (error: Error) => {
		const code = 'code' in error ? error.code : undefined
		switch (code) {
			case 'EAGAIN':
			case 'EIO':
			case 'EBADF':
			case 'EPIPE':
			case 'ECANCELED':
				return
			default:
				throw error
		}
	})

	// Keep the guarded write method independent of node-pty replacing its own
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
			tty.write(data)
		},
		resize(cols, rows) {
			requireOpenTty()
			pty.resize(cols, rows)
		},
	}
}
