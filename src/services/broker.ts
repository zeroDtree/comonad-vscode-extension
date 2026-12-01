// SPDX-License-Identifier: AGPL-3.0-only
import type { ChildProcess } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { Service, type Context } from 'cordis';
import {
	brokerCapabilityFor,
	brokerSocketPath,
	checkBrokerRequest,
	MAX_BROKER_DEPTH,
	type BrokerApi,
	type BrokerCapability,
	type BrokerExecRequest,
	type BrokerHandle,
	type BrokerOpenInput,
	type BrokerRequest,
	type BrokerResponse,
	type BrokerVscodeRequest,
} from '../lib/broker-protocol';
import { killProcessTree, sandboxKind, shellArgv, spawnSandboxed, warmLoginPath } from '../lib/sandbox';

declare module 'cordis' {
	interface Context {
		broker: Broker;
	}
}

interface TokenRecord {
	/** SHA-256 of the token; the token itself is never retained. */
	hash: Buffer;
	sessionId: string;
	capability: BrokerCapability;
	expiresAt: number;
}

interface SessionServer {
	scratch: string;
	sessionId: string;
	socket: string;
	server: Server;
	tokens: Set<TokenRecord>;
	children: Set<ChildProcess>;
}

function hashToken(token: string): Buffer {
	return createHash('sha256').update(token).digest();
}

function send(socket: Socket, message: BrokerResponse): void {
	if (!socket.destroyed) {
		socket.write(`${JSON.stringify(message)}\n`);
	}
}

/** Whether something is already accepting on a Unix socket; used before unlinking a stale one. */
function socketAlive(path: string): Promise<boolean> {
	return new Promise<boolean>((resolve) => {
		const client = connect(path);
		let settled = false;
		const done = (value: boolean): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			client.destroy();
			resolve(value);
		};
		const timer = setTimeout(() => done(false), 250);
		timer.unref();
		client.once('connect', () => done(true));
		client.once('error', () => done(false));
	});
}

function ownedDirectory(dir: string): void {
	try {
		const stat = lstatSync(dir);
		if (stat.isSymbolicLink() || !stat.isDirectory()) {
			throw new Error(`broker directory is not a real directory: ${dir}`);
		}
		if (process.platform !== 'win32' && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
			throw new Error(`broker directory is owned by another user: ${dir}`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
			throw error;
		}
		mkdirSync(dir, { recursive: true, mode: 0o700 });
	}
	chmodSync(dir, 0o700);
}

/**
 * The capability broker. It lives in the unsandboxed extension host and is the only process that may
 * apply a new OS sandbox, so a sandboxed test shell can ask it to start a nested VS Code or a nested
 * shell command. Requests carry a tool name and arguments; the broker derives the profile from the
 * presented token and refuses anything wider than the token's capability.
 */
export class Broker extends Service implements BrokerApi {
	static inject = ['host'];

	private readonly sessions = new Map<string, SessionServer>();

	constructor(ctx: Context) {
		super(ctx, 'broker');
		ctx.effect(() => () => this.disposeAll());
	}

	async open(input: BrokerOpenInput): Promise<BrokerHandle> {
		const session = this.sessions.get(input.scratch) ?? (await this.listen(input));
		const token = randomBytes(32).toString('hex');
		session.tokens.add({
			hash: hashToken(token),
			sessionId: input.sessionId,
			capability: brokerCapabilityFor(input),
			// A test command is bounded by the shell timeout; a VS Code run can be a little longer.
			expiresAt: Date.now() + 2 * 60 * 60 * 1_000,
		});
		return { socket: session.socket, token };
	}

	private async listen(input: BrokerOpenInput): Promise<SessionServer> {
		const dir = dirname(brokerSocketPath(input.scratch));
		ownedDirectory(dir);
		const socket = brokerSocketPath(input.scratch);
		try {
			const stat = lstatSync(socket);
			if (!stat.isSocket()) {
				throw new Error(`broker socket path is not a socket: ${socket}`);
			}
			if (process.platform !== 'win32' && typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
				throw new Error(`broker socket is owned by another user: ${socket}`);
			}
			if (await socketAlive(socket)) {
				throw new Error(`broker socket is already in use: ${socket}`);
			}
			unlinkSync(socket);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
				throw error;
			}
		}
		const server = createServer();
		const session: SessionServer = {
			scratch: input.scratch,
			sessionId: input.sessionId,
			socket,
			server,
			tokens: new Set(),
			children: new Set(),
		};
		server.on('connection', (connection) => this.accept(session, connection));
		server.on('error', () => {
			// A later open() retries; a broken listener must not take the extension host down.
			this.sessions.delete(input.scratch);
		});
		await new Promise<void>((resolve, reject) => {
			server.listen(socket, () => {
				try {
					chmodSync(socket, 0o600);
				} catch {
					// The socket's own mode is a defence in depth; the 0700 directory remains.
				}
				resolve();
			});
			server.once('error', reject);
		});
		this.sessions.set(input.scratch, session);
		return session;
	}

	private accept(session: SessionServer, socket: Socket): void {
		socket.setEncoding('utf8');
		let buffer = '';
		let token: TokenRecord | undefined;
		let active: { id: string; child: ChildProcess } | undefined;
		let closed = false;
		const kill = (): void => {
			if (active) {
				killProcessTree(active.child, 'SIGTERM');
				const child = active.child;
				const timer = setTimeout(() => {
					if (child.exitCode === null && child.signalCode === null) {
						killProcessTree(child, 'SIGKILL');
					}
				}, 2_000);
				timer.unref();
			}
		};
		socket.on('close', () => {
			closed = true;
			kill();
		});
		socket.on('error', () => {
			closed = true;
			kill();
		});
		socket.on('data', (chunk: string) => {
			buffer += chunk;
			for (;;) {
				const end = buffer.indexOf('\n');
				if (end < 0) {
					break;
				}
				const line = buffer.slice(0, end).trim();
				buffer = buffer.slice(end + 1);
				if (!line) {
					continue;
				}
				let message: unknown;
				try {
					message = JSON.parse(line);
				} catch {
					send(socket, { type: 'error', code: 'BrokerRequestInvalid', message: 'request is not JSON' });
					socket.end();
					return;
				}
				if (!token) {
					const auth = message as { type?: string; token?: unknown };
					if (auth.type !== 'auth' || typeof auth.token !== 'string') {
						send(socket, { type: 'error', code: 'BrokerTokenInvalid', message: 'the first frame must authenticate' });
						socket.end();
						return;
					}
					const presented = hashToken(auth.token);
					let record: TokenRecord | undefined;
					// Compare every candidate; a hash-map lookup would leak whether a token exists.
					for (const candidate of session.tokens) {
						if (candidate.hash.length === presented.length && timingSafeEqual(candidate.hash, presented)) {
							record = candidate;
						}
					}
					if (!record || record.sessionId !== session.sessionId || record.expiresAt < Date.now()) {
						send(socket, { type: 'error', code: 'BrokerTokenInvalid', message: 'token is unknown, expired or from another session' });
						socket.end();
						return;
					}
					token = record;
					send(socket, { type: 'ready' });
					continue;
				}
				const request = message as BrokerRequest;
				if (request.type === 'cancel') {
					kill();
					active = undefined;
					continue;
				}
				const decision = checkBrokerRequest(token.capability, request);
				if (!decision.ok) {
					send(socket, { type: 'error', code: decision.code, message: decision.message });
					continue;
				}
				if (active) {
					send(socket, { type: 'error', code: 'BrokerRequestInvalid', message: 'a request is already running on this connection' });
					continue;
				}
				void this.spawn(session, socket, token, decision.options, decision.child, request, {
					get active() {
						return active;
					},
					set active(value) {
						active = value;
					},
					get closed() {
						return closed;
					},
				});
			}
		});
	}

	private async spawn(
		session: SessionServer,
		socket: Socket,
		parent: TokenRecord,
		options: import('../lib/sandbox').SandboxOptions,
		childCapability: BrokerCapability,
		request: BrokerExecRequest | BrokerVscodeRequest,
		state: { active: { id: string; child: ChildProcess } | undefined; closed: boolean },
	): Promise<void> {
		const id = randomUUID().slice(0, 8);
		if (sandboxKind() === 'none') {
			send(socket, { type: 'error', code: 'BrokerSpawnFailed', message: 'no OS sandbox is available on this host' });
			return;
		}
		const childToken = randomBytes(32).toString('hex');
		const childRecord: TokenRecord = {
			hash: hashToken(childToken),
			sessionId: session.sessionId,
			capability: childCapability,
			expiresAt: Date.now() + 2 * 60 * 60 * 1_000,
		};
		session.tokens.add(childRecord);
		options.broker = { socket: session.socket, token: childToken };
		options.extraEnv = {
			...options.extraEnv,
			COMONAD_BROKER_SOCKET: session.socket,
			COMONAD_BROKER_TOKEN: childToken,
		};
		await warmLoginPath();
		const argv =
			request.type === 'exec'
				? shellArgv(request.command)
				: [request.executable, ...request.args];
		const cwd = request.cwd;
		let child: ChildProcess;
		try {
			child = spawnSandboxed(argv, cwd, options);
		} catch (error) {
			session.tokens.delete(childRecord);
			send(socket, { type: 'error', code: 'BrokerSpawnFailed', message: (error as Error).message });
			return;
		}
		session.children.add(child);
		state.active = { id, child };
		send(socket, { type: 'started', id });
		let timedOut = false;
		let aborted = false;
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		const finish = (code: number): void => {
			if (settled) {
				return;
			}
			settled = true;
			clearTimeout(timer);
			session.children.delete(child);
			session.tokens.delete(childRecord);
			state.active = undefined;
			send(socket, { type: 'exit', id, code, timedOut, aborted });
		};
		child.stdout?.setEncoding('utf8');
		child.stderr?.setEncoding('utf8');
		child.stdout?.on('data', (data: string) => send(socket, { type: 'stdout', id, data }));
		child.stderr?.on('data', (data: string) => send(socket, { type: 'stderr', id, data }));
		child.on('error', (error) => {
			send(socket, { type: 'error', code: 'BrokerSpawnFailed', message: error.message });
			finish(1);
		});
		child.on('exit', (code) => finish(code ?? 1));
		child.on('close', (code) => finish(code ?? 1));
		if (options.timeoutMs > 0) {
			timer = setTimeout(() => {
				timedOut = true;
				killProcessTree(child, 'SIGTERM');
				const hard = setTimeout(() => killProcessTree(child, 'SIGKILL'), 2_000);
				hard.unref();
			}, options.timeoutMs);
			timer.unref();
		}
		const onClose = (): void => {
			if (!settled) {
				aborted = true;
				killProcessTree(child, 'SIGTERM');
			}
		};
		socket.once('close', onClose);
		if (state.closed) {
			onClose();
		}
	}

	/** Closes one session's listener, kills its children and forgets every token it issued. */
	close(scratch: string): void {
		const session = this.sessions.get(scratch);
		if (!session) {
			return;
		}
		for (const child of session.children) {
			killProcessTree(child, 'SIGKILL');
		}
		session.children.clear();
		session.tokens.clear();
		try {
			session.server.close();
		} catch {
			// Already closed.
		}
		try {
			unlinkSync(session.socket);
		} catch {
			// Already gone.
		}
		this.sessions.delete(scratch);
	}

	/** Closes the listener a session opened, if it has one. */
	closeSession(sessionId: string): void {
		for (const [scratch, session] of [...this.sessions]) {
			if (session.sessionId === sessionId) {
				this.close(scratch);
			}
		}
	}

	private disposeAll(): void {
		for (const scratch of [...this.sessions.keys()]) {
			this.close(scratch);
		}
	}
}

export const brokerPlugin = Broker;

export { MAX_BROKER_DEPTH };
