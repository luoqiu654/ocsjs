import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
	BRIDGE_HOST,
	RUNTIME_DIR,
	TMP_IMAGES_DIR,
	ensureRuntimeDirs,
	getBridgePort,
	getUserscriptPath,
	isStrictPortMode
} from './config.js';

export type TaskStatus = 'pending' | 'done' | 'error' | 'cancelled';

export interface StudyScope {
	max_major_chapter?: number;
	chapter_prefix?: string;
	current_section_only?: boolean;
	max_sections?: number;
}

export interface StudyControlState {
	paused: boolean;
	pause_reason?: string;
	scope?: StudyScope;
	updated_at: number;
}

export interface HeartbeatState {
	received: boolean;
	last_seen_at: number | null;
	script_version: string | null;
	script_handler: string | null;
	page_url: string | null;
}

export interface BridgeTask {
	task_id: string;
	status: TaskStatus;
	generation: number;
	title: string;
	options: string;
	type: string;
	suggestion_title?: string;
	suggestion_options?: string;
	page_url?: string;
	page_title?: string;
	image_files: string[];
	answer?: string;
	note?: string;
	created_at: number;
	updated_at: number;
	expires_at: number;
	last_polled_at: number;
	claimed_at?: number;
	lease_expires_at?: number;
	claim_token?: string;
	claim_count: number;
}

export interface BridgeStats {
	url: string;
	host: string;
	port: number;
	listening: boolean;
	port_fallback_used: boolean;
	pending: number;
	done: number;
	error: number;
	cancelled: number;
	total: number;
}

export interface OcsBridgeOptions {
	port?: number;
	strictPort?: boolean;
	authToken?: string;
	leaseTtlMs?: number;
	taskMaxLifetimeMs?: number;
	stalePollTtlMs?: number;
}

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES_PER_TASK = 16;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const COMPLETED_TASK_TTL_MS = 10 * 60 * 1000;
const MAX_COMPLETED_TASKS = 500;
const DEFAULT_LEASE_TTL_MS = 60_000;
const DEFAULT_TASK_MAX_LIFETIME_MS = 185_000;
const DEFAULT_STALE_POLL_TTL_MS = 30_000;
const SWEEP_INTERVAL_MS = 5_000;
const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;

const MIME_TO_EXT: Record<string, string> = {
	'image/png': 'png',
	'image/jpeg': 'jpg',
	'image/jpg': 'jpg',
	'image/gif': 'gif',
	'image/webp': 'webp',
	'image/bmp': 'bmp'
};

class HttpError extends Error {
	statusCode: number;

	constructor(statusCode: number, message: string) {
		super(message);
		this.statusCode = statusCode;
	}
}

interface QuestionWaiter {
	resolve: (task: BridgeTask | null) => void;
	timer: ReturnType<typeof setTimeout>;
}

export class OcsBridge {
	private readonly host = BRIDGE_HOST;
	private port: number;
	private readonly strictPort: boolean;
	readonly authToken: string;
	private readonly leaseTtlMs: number;
	private readonly taskMaxLifetimeMs: number;
	private readonly stalePollTtlMs: number;
	private portFallbackUsed = false;
	private trustedExtensionId: string | null = null;
	private server: http.Server | null = null;
	private sweepTimer: ReturnType<typeof setInterval> | null = null;
	private readonly leaseTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private readonly tasks = new Map<string, BridgeTask>();
	private readonly waiters: QuestionWaiter[] = [];
	private readonly bootstrapNonces = new Map<string, number>();
	private controlState: StudyControlState = {
		paused: false,
		updated_at: Date.now()
	};
	private heartbeatState: HeartbeatState = {
		received: false,
		last_seen_at: null,
		script_version: null,
		script_handler: null,
		page_url: null
	};
	private runtimeState: Record<string, unknown> = {};

	constructor(portOrOpts: number | OcsBridgeOptions = {}) {
		const opts: OcsBridgeOptions = typeof portOrOpts === 'number' ? { port: portOrOpts } : portOrOpts;
		this.port = opts.port ?? getBridgePort();
		this.strictPort = opts.strictPort ?? isStrictPortMode();
		this.authToken = opts.authToken || process.env.OCS_AGENT_TOKEN || crypto.randomBytes(32).toString('hex');
		this.leaseTtlMs = opts.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;
		this.taskMaxLifetimeMs = opts.taskMaxLifetimeMs ?? DEFAULT_TASK_MAX_LIFETIME_MS;
		this.stalePollTtlMs = opts.stalePollTtlMs ?? DEFAULT_STALE_POLL_TTL_MS;
	}

	setTrustedExtensionId(extensionId: string | null): void {
		this.trustedExtensionId = extensionId;
	}

	issueBootstrapNonce(ttlMs = 30_000): string {
		const now = Date.now();
		for (const [key, exp] of this.bootstrapNonces.entries()) {
			if (exp <= now) {
				this.bootstrapNonces.delete(key);
			}
		}
		const nonce = crypto.randomBytes(16).toString('hex');
		this.bootstrapNonces.set(nonce, now + Math.max(1000, ttlMs));
		return nonce;
	}

	getControlState(): StudyControlState {
		return {
			...this.controlState,
			...(this.controlState.scope ? { scope: { ...this.controlState.scope } } : {})
		};
	}

	setControlState(patch: { paused?: boolean; pause_reason?: string; scope?: StudyScope | null }): StudyControlState {
		const next: StudyControlState = {
			paused: patch.paused ?? this.controlState.paused,
			updated_at: Math.max(Date.now(), this.controlState.updated_at + 1)
		};
		if (patch.paused === false) {
			// Clear stale pause reason on resume
		} else if (patch.pause_reason !== undefined) {
			next.pause_reason = patch.pause_reason;
		} else if (this.controlState.pause_reason !== undefined && next.paused) {
			next.pause_reason = this.controlState.pause_reason;
		}

		if (patch.scope === null) {
			// Explicit scope clear
		} else if (patch.scope !== undefined) {
			next.scope = { ...patch.scope };
		} else if (this.controlState.scope) {
			next.scope = { ...this.controlState.scope };
		}

		this.controlState = next;
		if (next.paused || patch.scope !== undefined) this.resetTasks('control_changed');
		return this.getControlState();
	}

	private activeChapter = '';
	private generation = 0;
	private readonly events: { at: number; event: string; id: string }[] = [];
	log(event: string, id = '') {
		const row = { at: Date.now(), event, id };
		this.events.push(row);
		try {
			const file = path.join(RUNTIME_DIR, 'execution-' + process.pid + '.jsonl');
			if (fs.existsSync(file) && fs.statSync(file).size > 2_000_000) fs.renameSync(file, file + '.old');
			fs.appendFileSync(file, JSON.stringify(row) + '\n');
		} catch {
			this.runtimeState.log_error = true;
		}
		if (this.events.length > 500) this.events.shift();
	}
	history() {
		return this.events.slice();
	}
	resetTasks(reason: string) {
		this.generation++;
		for (const task of this.tasks.values()) if (task.status === 'pending') this.cancelTask(task.task_id, reason);
		for (const w of this.waiters.splice(0)) {
			clearTimeout(w.timer);
			w.resolve(null);
		}
		this.runtimeState = {};
		this.log(reason);
	}
	navigate(url: string, force = false) {
		const key = this.chapter(url);
		if (force || key !== this.activeChapter) {
			this.resetTasks('navigation');
			this.activeChapter = key;
			this.heartbeatState.received = false;
		}
	}
	private chapter(url: string) {
		try {
			const p = new URL(url).searchParams;
			const id = p.get('chapterId') || p.get('knowledgeid');
			return id ? [p.get('courseId') || p.get('courseid'), p.get('clazzid'), id].join('/') : '';
		} catch {
			return '';
		}
	}

	getHeartbeat(): HeartbeatState {
		const h = this.heartbeatState;
		return { ...h, received: h.received && Date.now() - (h.last_seen_at || 0) < 30000 };
	}

	getRuntimeState(): Record<string, unknown> {
		return { ...this.runtimeState };
	}

	async start(): Promise<void> {
		if (this.server) {
			return;
		}
		ensureRuntimeDirs();

		const listenOn = (targetPort: number): Promise<{ server: http.Server; boundPort: number }> => {
			return new Promise((resolve, reject) => {
				const srv = http.createServer((req, res) => {
					void this.handleRequest(req, res);
				});
				const onError = (err: NodeJS.ErrnoException) => {
					srv.off('error', onError);
					reject(err);
				};
				srv.once('error', onError);
				srv.listen(targetPort, this.host, () => {
					srv.off('error', onError);
					const addr = srv.address();
					const boundPort = addr && typeof addr === 'object' ? addr.port : targetPort;
					resolve({ server: srv, boundPort });
				});
			});
		};

		try {
			const res = await listenOn(this.port);
			this.server = res.server;
			this.port = res.boundPort;
		} catch (err) {
			const code = (err as NodeJS.ErrnoException)?.code;
			if (code === 'EADDRINUSE' && !this.strictPort && this.port !== 0) {
				const fallback = await listenOn(0);
				this.server = fallback.server;
				this.port = fallback.boundPort;
				this.portFallbackUsed = true;
			} else {
				throw err;
			}
		}

		this.sweepTimer = setInterval(() => {
			this.sweepExpiredTasks();
		}, SWEEP_INTERVAL_MS);
		this.sweepTimer.unref();
	}

	async stop(): Promise<void> {
		if (this.sweepTimer) {
			clearInterval(this.sweepTimer);
			this.sweepTimer = null;
		}
		for (const timer of this.leaseTimers.values()) {
			clearTimeout(timer);
		}
		this.leaseTimers.clear();

		while (this.waiters.length > 0) {
			const waiter = this.waiters.shift()!;
			clearTimeout(waiter.timer);
			waiter.resolve(null);
		}

		for (const task of this.tasks.values()) {
			this.deleteTaskImages(task);
		}
		this.tasks.clear();
		this.bootstrapNonces.clear();

		if (this.server) {
			const activeServer = this.server;
			this.server = null;
			await new Promise<void>((resolve) => {
				activeServer.close(() => resolve());
			});
		}
	}

	async waitForQuestion(timeoutSec = 45): Promise<BridgeTask | null> {
		const now = Date.now();
		this.sweepExpiredTasks(now);

		if (this.controlState.paused) return null;
		const nextPending = this.pickPendingTask(now);
		if (nextPending) {
			return this.claimTask(nextPending, now);
		}

		const timeoutMs = Math.max(1, timeoutSec) * 1000;
		return new Promise<BridgeTask | null>((resolve) => {
			const waiter: QuestionWaiter = {
				resolve,
				timer: setTimeout(() => {
					const idx = this.waiters.indexOf(waiter);
					if (idx !== -1) {
						this.waiters.splice(idx, 1);
					}
					resolve(null);
				}, timeoutMs)
			};
			this.waiters.push(waiter);
		});
	}

	submitAnswer(taskId: string, answer: string, note?: string, claimToken?: string): { ok: true; task_id: string } {
		const now = Date.now();
		this.sweepExpiredTasks(now);

		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`Task not found: ${taskId}`);
		}
		if (task.status !== 'pending') {
			throw new Error(`Task ${taskId} is no longer pending (current status: ${task.status})`);
		}
		if (this.controlState.paused || !task.claim_token || now >= (task.lease_expires_at || 0))
			throw new Error('Inactive lease');
		if (claimToken !== task.claim_token) {
			throw new Error(`Lease token mismatch for task ${taskId}`);
		}

		this.clearLeaseTimer(taskId);
		task.status = 'done';
		this.log('answer_received', taskId);
		task.answer = answer;
		if (note !== undefined) {
			task.note = note;
		}
		task.updated_at = now;

		this.deleteTaskImages(task);
		this.pruneTerminalTasks(now);

		return { ok: true, task_id: taskId };
	}

	cancelTask(taskId: string, reason = 'cancelled_by_client'): { ok: true; task_id: string; status: TaskStatus } {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new HttpError(404, `Task not found: ${taskId}`);
		}
		if (task.status === 'pending') {
			this.clearLeaseTimer(taskId);
			task.status = 'cancelled';
			this.log(reason === 'skipped' ? 'skipped' : 'cancelled', taskId);
			task.note = reason;
			task.updated_at = Date.now();
			this.deleteTaskImages(task);
			this.pruneTerminalTasks(task.updated_at);
		}
		return { ok: true, task_id: taskId, status: task.status };
	}

	getStats(): BridgeStats {
		this.sweepExpiredTasks();
		let pending = 0;
		let done = 0;
		let error = 0;
		let cancelled = 0;
		for (const task of this.tasks.values()) {
			if (task.status === 'pending') pending++;
			else if (task.status === 'done') done++;
			else if (task.status === 'error') error++;
			else if (task.status === 'cancelled') cancelled++;
		}
		return {
			url: `http://${this.host}:${this.port}`,
			host: this.host,
			port: this.port,
			listening: this.server !== null,
			port_fallback_used: this.portFallbackUsed,
			pending,
			done,
			error,
			cancelled,
			total: this.tasks.size
		};
	}

	sweepExpiredTasks(now = Date.now()): void {
		for (const task of this.tasks.values()) {
			if (task.status !== 'pending') continue;
			const expiredByLifetime = now >= task.expires_at;
			const expiredByAbandonedPoll = now - task.last_polled_at > this.stalePollTtlMs;
			if (expiredByLifetime || expiredByAbandonedPoll) {
				this.clearLeaseTimer(task.task_id);
				task.status = 'cancelled';
				this.log('expired', task.task_id);
				task.note = expiredByLifetime ? 'task_timeout_expired' : 'client_poll_abandoned';
				task.updated_at = now;
				this.deleteTaskImages(task);
			}
		}
		this.pruneTerminalTasks(now);
	}

	private pickPendingTask(now: number): BridgeTask | null {
		for (const task of this.tasks.values()) {
			if (task.status !== 'pending') continue;
			if (task.lease_expires_at && now < task.lease_expires_at) {
				continue;
			}
			return task;
		}
		return null;
	}

	private claimTask(task: BridgeTask, now: number): BridgeTask {
		this.clearLeaseTimer(task.task_id);
		const leaseExpiresAt = Math.min(now + this.leaseTtlMs, task.expires_at);
		task.claimed_at = now;
		task.lease_expires_at = leaseExpiresAt;
		task.claim_token = crypto.randomUUID();
		task.claim_count += 1;
		this.log('claimed', task.task_id);

		const delayMs = Math.max(10, leaseExpiresAt - now);
		const timer = setTimeout(() => {
			this.leaseTimers.delete(task.task_id);
			const currentTime = Date.now();
			this.sweepExpiredTasks(currentTime);
			if (
				!this.controlState.paused &&
				task.status === 'pending' &&
				currentTime < task.expires_at &&
				this.waiters.length > 0
			) {
				const waiter = this.waiters.shift()!;
				clearTimeout(waiter.timer);
				waiter.resolve(this.claimTask(task, currentTime));
			}
		}, delayMs);
		timer.unref();
		this.leaseTimers.set(task.task_id, timer);

		return {
			...task,
			image_files: [...task.image_files]
		};
	}

	private clearLeaseTimer(taskId: string): void {
		const timer = this.leaseTimers.get(taskId);
		if (timer) {
			clearTimeout(timer);
			this.leaseTimers.delete(taskId);
		}
	}

	private isAllowedOrigin(origin: string): boolean {
		if (origin === `http://${this.host}:${this.port}`) {
			return true;
		}
		if (this.trustedExtensionId) {
			return origin === `chrome-extension://${this.trustedExtensionId}`;
		}
		return EXTENSION_ORIGIN_RE.test(origin);
	}

	private verifyToken(tokenHeader: string | string[] | undefined): boolean {
		const candidate = Array.isArray(tokenHeader) ? tokenHeader[0] : tokenHeader;
		if (!candidate) {
			return false;
		}
		const provided = Buffer.from(candidate.trim(), 'utf8');
		const expected = Buffer.from(this.authToken, 'utf8');
		if (provided.length !== expected.length) {
			return false;
		}
		return crypto.timingSafeEqual(provided, expected);
	}

	private assertApiAuthorized(req: http.IncomingMessage): void {
		const origin = req.headers.origin;
		if (origin !== undefined && !this.isAllowedOrigin(origin)) {
			throw new HttpError(403, 'Forbidden origin');
		}
		if (!this.verifyToken(req.headers['x-ocs-agent-token'])) {
			throw new HttpError(401, 'Unauthorized: invalid or missing X-OCS-Agent-Token');
		}
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		try {
			const reqUrl = new URL(req.url || '/', `http://${this.host}:${this.port}`);
			const pathname = reqUrl.pathname;

			if (pathname.startsWith('/api/')) {
				if (req.method === 'OPTIONS') {
					this.sendJson(res, 403, { error: 'CORS preflight is disabled on OCS Bridge' });
					return;
				}
				this.assertApiAuthorized(req);
			}

			if (req.method === 'GET' && pathname === '/health') {
				const stats = this.getStats();
				this.sendJson(res, 200, {
					ok: true,
					port: stats.port,
					port_fallback_used: stats.port_fallback_used,
					pending: stats.pending,
					done: stats.done,
					error: stats.error,
					cancelled: stats.cancelled,
					total: stats.total
				});
				return;
			}

			if (req.method === 'GET' && pathname === '/ocs-agent.user.js') {
				const scriptPath = getUserscriptPath();
				if (!scriptPath || !fs.existsSync(scriptPath)) {
					this.sendJson(res, 404, { error: 'Userscript build not found in dist/' });
					return;
				}
				const content = fs.readFileSync(scriptPath, 'utf8');
				res.writeHead(200, {
					'Content-Type': 'text/javascript; charset=utf-8',
					'Cache-Control': 'no-store'
				});
				res.end(content);
				return;
			}

			if (req.method === 'GET' && pathname === '/ocs-bridge-bootstrap') {
				const nonce = reqUrl.searchParams.get('nonce') || '';
				const expiresAt = this.bootstrapNonces.get(nonce);
				this.bootstrapNonces.delete(nonce);
				if (!expiresAt || Date.now() > expiresAt) {
					this.sendJson(res, 403, { error: 'Invalid or expired bootstrap nonce' });
					return;
				}
				const configJson = JSON.stringify({
					agentUrl: `http://${this.host}:${this.port}`,
					agentToken: this.authToken
				}).replace(/</g, '\\u003c');
				const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>OCS Agent Bridge Bootstrap</title>
</head>
<body>
<script id="ocs-bridge-config" type="application/json">${configJson}</script>
<p>OCS Agent Bridge Bootstrap</p>
</body>
</html>`;
				res.writeHead(200, {
					'Content-Type': 'text/html; charset=utf-8',
					'Cache-Control': 'no-store',
					'Content-Security-Policy': "default-src 'none'; script-src 'none'"
				});
				res.end(html);
				return;
			}

			if (req.method === 'POST' && pathname === '/api/heartbeat') {
				const payload = await this.parseJsonBody(req);
				if (this.activeChapter && this.chapter(payload.page_url) !== this.activeChapter) {
					this.sendJson(res, 200, { ok: false, control: this.getControlState() });
					return;
				}
				this.heartbeatState = {
					received: true,
					last_seen_at: Date.now(),
					script_version:
						typeof payload.script_version === 'string' ? payload.script_version : this.heartbeatState.script_version,
					script_handler:
						typeof payload.script_handler === 'string' ? payload.script_handler : this.heartbeatState.script_handler,
					page_url: typeof payload.page_url === 'string' ? payload.page_url : this.heartbeatState.page_url
				};
				if (payload.runtime_state && typeof payload.runtime_state === 'object') {
					this.runtimeState = {
						...this.runtimeState,
						...payload.runtime_state,
						updated_at: Date.now()
					};
				}
				this.sendJson(res, 200, {
					ok: true,
					control: this.getControlState()
				});
				return;
			}

			if (req.method === 'GET' && pathname === '/api/control') {
				this.sendJson(res, 200, {
					ok: true,
					control: this.getControlState()
				});
				return;
			}

			if (req.method === 'POST' && pathname === '/api/runtime-state') {
				const payload = await this.parseJsonBody(req);
				if (
					this.activeChapter &&
					this.chapter(payload.page_url) &&
					this.chapter(payload.page_url) !== this.activeChapter
				)
					throw new HttpError(409, 'Stale state');
				delete payload.page_url;
				this.runtimeState = {
					...this.runtimeState,
					...payload,
					updated_at: Date.now()
				};
				this.sendJson(res, 200, {
					ok: true,
					control: this.getControlState()
				});
				return;
			}

			if (req.method === 'POST' && pathname === '/api/tasks') {
				const generation = this.generation;
				const payload = await this.parseJsonBody(req);
				if (
					generation !== this.generation ||
					this.controlState.paused ||
					(this.activeChapter && this.chapter(payload.page_url) !== this.activeChapter)
				)
					throw new HttpError(409, 'Inactive chapter or paused');

				if (!payload || typeof payload.title !== 'string' || payload.title.trim() === '') {
					throw new HttpError(400, 'Field "title" must be a non-empty string');
				}

				const rawImages = Array.isArray(payload.images) ? payload.images : [];
				if (rawImages.length > MAX_IMAGES_PER_TASK) {
					throw new HttpError(400, `Too many images: maximum is ${MAX_IMAGES_PER_TASK}`);
				}

				const taskId = crypto.randomUUID();
				const imageFiles = this.persistTaskImages(taskId, rawImages);
				const now = Date.now();
				const task: BridgeTask = {
					task_id: taskId,
					generation: this.generation,
					status: 'pending',
					title: payload.title,
					options: typeof payload.options === 'string' ? payload.options : '',
					type: typeof payload.type === 'string' && payload.type ? payload.type : 'unknown',
					suggestion_title: typeof payload.suggestion_title === 'string' ? payload.suggestion_title : undefined,
					suggestion_options: typeof payload.suggestion_options === 'string' ? payload.suggestion_options : undefined,
					page_url: typeof payload.page_url === 'string' ? payload.page_url : undefined,
					page_title: typeof payload.page_title === 'string' ? payload.page_title : undefined,
					image_files: imageFiles,
					created_at: now,
					updated_at: now,
					expires_at: now + this.taskMaxLifetimeMs,
					last_polled_at: now,
					claim_count: 0
				};

				this.tasks.set(taskId, task);
				this.log('queued', taskId);

				if (this.waiters.length > 0) {
					const waiter = this.waiters.shift()!;
					clearTimeout(waiter.timer);
					waiter.resolve(this.claimTask(task, now));
				}

				this.sendJson(res, 200, { task_id: taskId });
				return;
			}

			if (req.method === 'POST' && pathname.startsWith('/api/tasks/') && pathname.endsWith('/cancel')) {
				const inner = pathname.slice('/api/tasks/'.length, pathname.length - '/cancel'.length);
				const taskId = decodeURIComponent(inner);
				const payload = await this.parseJsonBody(req);
				const reason = typeof payload.reason === 'string' && payload.reason ? payload.reason : 'cancelled_by_client';
				const result = this.cancelTask(taskId, reason);
				this.sendJson(res, 200, result);
				return;
			}

			if (req.method === 'DELETE' && pathname.startsWith('/api/tasks/')) {
				const rawId = pathname.slice('/api/tasks/'.length);
				const taskId = decodeURIComponent(rawId);
				const result = this.cancelTask(taskId, 'cancelled_by_client');
				this.sendJson(res, 200, result);
				return;
			}

			if (req.method === 'GET' && pathname.startsWith('/api/tasks/')) {
				const rawId = pathname.slice('/api/tasks/'.length);
				const taskId = decodeURIComponent(rawId);
				const now = Date.now();
				this.sweepExpiredTasks(now);

				const task = this.tasks.get(taskId);
				if (!task) {
					this.sendJson(res, 404, { error: 'Task not found' });
					return;
				}
				task.last_polled_at = now;
				if (this.controlState.paused || task.generation !== this.generation) {
					this.sendJson(res, 200, { status: 'cancelled', note: 'paused' });
					return;
				}
				const responseBody: Record<string, unknown> = { status: task.status };
				if (task.answer !== undefined) responseBody.answer = task.answer;
				if (task.note !== undefined) responseBody.note = task.note;
				this.sendJson(res, 200, responseBody);
				return;
			}

			this.sendJson(res, 404, { error: 'Not found' });
		} catch (err) {
			if (err instanceof HttpError) {
				this.sendJson(res, err.statusCode, { error: err.message });
				return;
			}
			const message = err instanceof Error ? err.message : String(err);
			this.sendJson(res, 500, { error: message });
		}
	}

	private async parseJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
		const bodyText = await this.readBody(req);
		if (!bodyText.trim()) {
			return {};
		}
		try {
			const parsed = JSON.parse(bodyText);
			if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
				throw new HttpError(400, 'JSON body must be an object');
			}
			return parsed as Record<string, any>;
		} catch (err) {
			if (err instanceof HttpError) {
				throw err;
			}
			throw new HttpError(400, 'Invalid JSON body');
		}
	}

	private sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
		res.writeHead(statusCode, {
			'Content-Type': 'application/json; charset=utf-8',
			'Cache-Control': 'no-store'
		});
		res.end(JSON.stringify(data));
	}

	private readBody(req: http.IncomingMessage): Promise<string> {
		return new Promise((resolve, reject) => {
			const chunks: Buffer[] = [];
			let totalBytes = 0;
			let aborted = false;

			req.on('data', (chunk: Buffer) => {
				if (aborted) return;
				totalBytes += chunk.length;
				if (totalBytes > MAX_BODY_BYTES) {
					aborted = true;
					reject(new HttpError(413, `Request body exceeds ${MAX_BODY_BYTES} bytes`));
					req.destroy();
					return;
				}
				chunks.push(chunk);
			});

			req.on('end', () => {
				if (!aborted) {
					resolve(Buffer.concat(chunks).toString('utf8'));
				}
			});

			req.on('error', (err) => {
				if (!aborted) {
					reject(err);
				}
			});
		});
	}

	private persistTaskImages(taskId: string, rawImages: unknown[]): string[] {
		const savedPaths: string[] = [];
		const resolvedTmpDir = path.resolve(TMP_IMAGES_DIR);
		fs.mkdirSync(resolvedTmpDir, { recursive: true });

		try {
			for (let i = 0; i < rawImages.length; i++) {
				const item = rawImages[i];
				if (typeof item !== 'string' || item.trim() === '') {
					throw new HttpError(400, `Image at index ${i} must be a non-empty base64 string`);
				}
				const decoded = this.decodeImagePayload(item.trim(), i);
				const filename = `task-${taskId}-${i + 1}.${decoded.ext}`;
				const targetPath = path.resolve(resolvedTmpDir, filename);
				const rel = path.relative(resolvedTmpDir, targetPath);
				if (rel.startsWith('..') || path.isAbsolute(rel)) {
					throw new HttpError(400, 'Invalid image output path');
				}
				fs.writeFileSync(targetPath, decoded.buffer);
				savedPaths.push(targetPath);
			}
			return savedPaths;
		} catch (err) {
			for (const filePath of savedPaths) {
				try {
					fs.unlinkSync(filePath);
				} catch {
					// ignore cleanup error
				}
			}
			throw err;
		}
	}

	private decodeImagePayload(input: string, index: number): { buffer: Buffer; ext: string } {
		let ext = 'png';
		let b64 = input;

		const dataUrlMatch = input.match(/^data:([^;,]+)(?:;[^;,]*)*;base64,([A-Za-z0-9+/=\r\n]+)$/);
		if (dataUrlMatch) {
			const mime = dataUrlMatch[1].toLowerCase();
			const mappedExt = MIME_TO_EXT[mime];
			if (!mappedExt) {
				throw new HttpError(400, `Unsupported image MIME type at index ${index}: ${mime}`);
			}
			ext = mappedExt;
			b64 = dataUrlMatch[2].replace(/\s+/g, '');
		} else {
			if (!/^[A-Za-z0-9+/=\r\n]+$/.test(input)) {
				throw new HttpError(400, `Invalid base64 image payload at index ${index}`);
			}
			b64 = input.replace(/\s+/g, '');
		}

		const buffer = Buffer.from(b64, 'base64');
		if (buffer.length === 0) {
			throw new HttpError(400, `Empty decoded image at index ${index}`);
		}
		if (buffer.length > MAX_IMAGE_BYTES) {
			throw new HttpError(400, `Decoded image at index ${index} exceeds ${MAX_IMAGE_BYTES} bytes`);
		}
		return { buffer, ext };
	}

	private deleteTaskImages(task: BridgeTask): void {
		for (const filePath of task.image_files) {
			try {
				if (fs.existsSync(filePath)) {
					fs.unlinkSync(filePath);
				}
			} catch {
				// ignore unlink error
			}
		}
		task.image_files = [];
	}

	private pruneTerminalTasks(now: number): void {
		const terminal: BridgeTask[] = [];
		for (const task of this.tasks.values()) {
			if (task.status === 'done' || task.status === 'error' || task.status === 'cancelled') {
				if (now - task.updated_at > COMPLETED_TASK_TTL_MS) {
					this.deleteTaskImages(task);
					this.tasks.delete(task.task_id);
				} else {
					terminal.push(task);
				}
			}
		}
		if (terminal.length > MAX_COMPLETED_TASKS) {
			terminal.sort((a, b) => a.updated_at - b.updated_at);
			const excess = terminal.length - MAX_COMPLETED_TASKS;
			for (let i = 0; i < excess; i++) {
				this.deleteTaskImages(terminal[i]);
				this.tasks.delete(terminal[i].task_id);
			}
		}
	}
}
