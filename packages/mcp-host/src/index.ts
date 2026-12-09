import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { ensureRuntimeDirs, getUserscriptPath } from './config.js';
import { OcsBridge } from './bridge.js';
import { BrowserHost } from './browser.js';

function mimeFromFilePath(filePath: string): string {
	const lower = filePath.toLowerCase();
	if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
	if (lower.endsWith('.gif')) return 'image/gif';
	if (lower.endsWith('.webp')) return 'image/webp';
	if (lower.endsWith('.bmp')) return 'image/bmp';
	return 'image/png';
}

async function main(): Promise<void> {
	ensureRuntimeDirs();

	const bridge = new OcsBridge();
	const browser = new BrowserHost();

	await bridge.start();
	const stats = bridge.getStats();
	console.error(`[ocs-agent] Bridge listening on ${stats.url}`);

	const server = new McpServer({
		name: 'ocs-agent',
		version: '1.0.0'
	});

	server.tool(
		'launch_browser',
		'Launch managed D-drive Chromium with ScriptCat extension and persistent userDataDir',
		{
			profile: z.string().optional().default('default'),
			bypass_proxy: z.boolean().optional().default(true)
		},
		async ({ profile, bypass_proxy }) => {
			const result = await browser.launch({ profile, bypass_proxy });
			return {
				content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
			};
		}
	);

	server.tool(
		'open_course',
		'Navigate the managed browser to a course URL or local userscript install URL',
		{
			url: z.string().url()
		},
		async ({ url }) => {
			const result = await browser.openCourse(url);
			return {
				content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
			};
		}
	);

	server.tool(
		'take_screenshot',
		'Capture a screenshot of the active browser tab and return both saved path and image content',
		{
			full_page: z.boolean().optional().default(false)
		},
		async ({ full_page }) => {
			const shot = await browser.takeScreenshot(full_page);
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify(
							{
								path: shot.path,
								url: shot.url,
								title: shot.title
							},
							null,
							2
						)
					},
					{
						type: 'image',
						data: shot.base64,
						mimeType: shot.mimeType
					}
				]
			};
		}
	);

	server.tool(
		'wait_for_human_login',
		'Pause and wait for human login or verification until URL changes or matches target_url_contains',
		{
			timeout_sec: z.number().min(1).max(600).optional().default(180),
			target_url_contains: z.string().optional()
		},
		async ({ timeout_sec, target_url_contains }) => {
			const result = await browser.waitForHumanLogin(timeout_sec, target_url_contains);
			return {
				content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
			};
		}
	);

	server.tool(
		'wait_for_question',
		'Wait for an incoming question task from OCS script (returns {status:"idle"} on timeout)',
		{
			timeout_sec: z.number().min(1).max(180).optional().default(45)
		},
		async ({ timeout_sec }) => {
			const task = await bridge.waitForQuestion(timeout_sec);
			if (!task) {
				return {
					content: [{ type: 'text', text: JSON.stringify({ status: 'idle' }) }]
				};
			}

			const payload = {
				task_id: task.task_id,
				title: task.title,
				options: task.options,
				type: task.type,
				suggestion_title: task.suggestion_title,
				suggestion_options: task.suggestion_options,
				page_url: task.page_url,
				page_title: task.page_title,
				image_files: task.image_files
			};

			const content: Array<
				{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }
			> = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];

			for (const imgPath of task.image_files) {
				try {
					if (fs.existsSync(imgPath)) {
						const data = fs.readFileSync(imgPath).toString('base64');
						content.push({
							type: 'image',
							data,
							mimeType: mimeFromFilePath(imgPath)
						});
					}
				} catch {
					// ignore unreadable image file
				}
			}

			return { content };
		}
	);

	server.tool(
		'submit_answer',
		'Submit the final formatted answer for a pending OCS question task',
		{
			task_id: z.string().min(1),
			answer: z.string(),
			note: z.string().optional()
		},
		async ({ task_id, answer, note }) => {
			const result = bridge.submitAnswer(task_id, answer, note);
			return {
				content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
			};
		}
	);

	server.tool(
		'get_session_status',
		'Inspect local bridge queue stats, active browser session status, and userscript readiness',
		{},
		async () => {
			const userscriptPath = getUserscriptPath();
			const status = {
				bridge: bridge.getStats(),
				browser: await browser.getStatus(),
				userscript_path: userscriptPath,
				userscript_ready: Boolean(userscriptPath)
			};
			return {
				content: [{ type: 'text', text: JSON.stringify(status, null, 2) }]
			};
		}
	);

	const transport = new StdioServerTransport();
	await server.connect(transport);
	console.error('[ocs-agent] MCP stdio server connected');

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		console.error('[ocs-agent] Shutting down...');
		await browser.close();
		await bridge.stop();
		process.exit(0);
	};

	process.once('SIGINT', () => {
		void shutdown();
	});
	process.once('SIGTERM', () => {
		void shutdown();
	});
	process.stdin.once('close', () => {
		void shutdown();
	});
}

main().catch((err) => {
	console.error('[ocs-agent] Fatal startup error:', err);
	process.exit(1);
});
