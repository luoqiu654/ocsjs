import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { BRIDGE_HOST, TMP_IMAGES_DIR, ensureRuntimeDirs, getBridgePort, getUserscriptPath } from './config.js';

export type TaskStatus = 'pending' | 'done' | 'error';

export interface BridgeTask {
	task_id: string;
	status: TaskStatus;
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
	claimed_at?: number;
}

export interface BridgeStats {
	url: string;
	host: string;
	port: number;
	pending: number;
	done: number;
	error: number;
	total: number;
}

const MAX_BODY_BYTES = 20 * 1024 * 1024;
const MAX_IMAGES_PER_TASK = 16;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const COMPLETED_TASK_TTL_MS = 10 * 60 * 1000;
const MAX_COMPLETED_TASKS = 500;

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
	private server: http.Server | null = null;
	private readonly tasks = new Map<string, BridgeTask>();
	private readonly waiters: QuestionWaiter[] = [];

	constructor(port = getBridgePort()) {
		this.port = port;
	}

	async start(): Promise<void> {
		if (this.server) {
			return;
		}
		ensureRuntimeDirs();

		const server = http.createServer((req, res) => {
			void this.handleRequest(req, res);
		});

		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => {
				server.off('error', onError);
				reject(err);
			};
			server.once('error', onError);
			server.listen(this.port, this.host, () => {
				server.off('error', onError);
				const addr = server.address();
				if (addr && typeof addr === 'object') {
					this.port = addr.port;
				}
				resolve();
			});
		});

		this.server = server;
	}

	async stop(): Promise<void> {
		while (this.waiters.length > 0) {
			const waiter = this.waiters.shift()!;
			clearTimeout(waiter.timer);
			waiter.resolve(null);
		}

		for (const task of this.tasks.values()) {
			this.deleteTaskImages(task);
		}
		this.tasks.clear();

		if (this.server) {
			const activeServer = this.server;
			this.server = null;
			await new Promise<void>((resolve) => {
				activeServer.close(() => resolve());
			});
		}
	}

	async waitForQuestion(timeoutSec = 45): Promise<BridgeTask | null> {
		const nextPending = this.pickPendingTask();
		if (nextPending) {
			nextPending.claimed_at = Date.now();
			return nextPending;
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

	submitAnswer(taskId: string, answer: string, note?: string): { ok: true; task_id: string } {
		const task = this.tasks.get(taskId);
		if (!task) {
			throw new Error(`Task not found: ${taskId}`);
		}
		task.status = 'done';
		task.answer = answer;
		if (note !== undefined) {
			task.note = note;
		}
		task.updated_at = Date.now();

		this.deleteTaskImages(task);
		this.pruneCompletedTasks();

		return { ok: true, task_id: taskId };
	}

	getStats(): BridgeStats {
		let pending = 0;
		let done = 0;
		let error = 0;
		for (const task of this.tasks.values()) {
			if (task.status === 'pending') pending++;
			else if (task.status === 'done') done++;
			else if (task.status === 'error') error++;
		}
		return {
			url: `http://${this.host}:${this.port}`,
			host: this.host,
			port: this.port,
			pending,
			done,
			error,
			total: this.tasks.size
		};
	}

	private pickPendingTask(): BridgeTask | null {
		let fallbackPending: BridgeTask | null = null;
		for (const task of this.tasks.values()) {
			if (task.status !== 'pending') continue;
			if (!task.claimed_at) {
				return task;
			}
			if (!fallbackPending) {
				fallbackPending = task;
			}
		}
		return fallbackPending;
	}

	private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
		this.setCorsHeaders(res);

		if (req.method === 'OPTIONS') {
			res.writeHead(204);
			res.end();
			return;
		}

		try {
			const reqUrl = new URL(req.url || '/', `http://${this.host}:${this.port}`);
			const pathname = reqUrl.pathname;

			if (req.method === 'GET' && pathname === '/health') {
				const stats = this.getStats();
				this.sendJson(res, 200, {
					ok: true,
					pending: stats.pending,
					done: stats.done,
					error: stats.error,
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

			if (req.method === 'POST' && pathname === '/api/tasks') {
				const bodyText = await this.readBody(req);
				let payload: any;
				try {
					payload = JSON.parse(bodyText || '{}');
				} catch {
					throw new HttpError(400, 'Invalid JSON body');
				}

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
					updated_at: now
				};

				this.tasks.set(taskId, task);

				if (this.waiters.length > 0) {
					const waiter = this.waiters.shift()!;
					clearTimeout(waiter.timer);
					task.claimed_at = Date.now();
					waiter.resolve(task);
				}

				this.sendJson(res, 200, { task_id: taskId });
				return;
			}

			if (req.method === 'GET' && pathname.startsWith('/api/tasks/')) {
				const rawId = pathname.slice('/api/tasks/'.length);
				const taskId = decodeURIComponent(rawId);
				const task = this.tasks.get(taskId);
				if (!task) {
					this.sendJson(res, 404, { error: 'Task not found' });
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

	private setCorsHeaders(res: http.ServerResponse): void {
		res.setHeader('Access-Control-Allow-Origin', '*');
		res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
		res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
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

	private pruneCompletedTasks(): void {
		const now = Date.now();
		const completed: BridgeTask[] = [];
		for (const task of this.tasks.values()) {
			if (task.status === 'done' || task.status === 'error') {
				if (now - task.updated_at > COMPLETED_TASK_TTL_MS) {
					this.deleteTaskImages(task);
					this.tasks.delete(task.task_id);
				} else {
					completed.push(task);
				}
			}
		}
		if (completed.length > MAX_COMPLETED_TASKS) {
			completed.sort((a, b) => a.updated_at - b.updated_at);
			const excess = completed.length - MAX_COMPLETED_TASKS;
			for (let i = 0; i < excess; i++) {
				this.deleteTaskImages(completed[i]);
				this.tasks.delete(completed[i].task_id);
			}
		}
	}
}
