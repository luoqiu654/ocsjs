import fs from 'node:fs';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { OCS_AGENT_VERSION, ensureRuntimeDirs, getUserscriptPath } from './config.js';
import { OcsBridge, StudyScope } from './bridge.js';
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

	// Codex may start one MCP process per chat; start Bridge lazily on active usage.
	// If the default port is busy and strict mode is off, OcsBridge automatically binds an ephemeral port.
	let bridgeStart: Promise<void> | null = null;
	const ensureBridge = async (): Promise<void> => {
		if (!bridgeStart) {
			bridgeStart = bridge
				.start()
				.then(() => {
					const stats = bridge.getStats();
					console.error(
						`[ocs-agent] Bridge listening on ${stats.url}${stats.port_fallback_used ? ' (dynamic fallback port)' : ''}`
					);
				})
				.catch((error) => {
					bridgeStart = null;
					if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE') {
						throw new Error(
							'OCS bridge port is already in use by another instance under strict port mode; stop that active instance or unset OCS_AGENT_STRICT_PORT.'
						);
					}
					throw error;
				});
		}
		await bridgeStart;
	};

	const server = new McpServer({
		name: 'ocs-agent',
		version: OCS_AGENT_VERSION
	});

	server.tool(
		'launch_browser',
		'Launch managed D-drive Chromium with ScriptCat extension and persistent userDataDir',
		{
			profile: z.string().optional().default('default'),
			bypass_proxy: z.boolean().optional().default(true)
		},
		async ({ profile, bypass_proxy }) => {
			await ensureBridge();
			const result = await browser.launch({ profile, bypass_proxy });
			const syncResult = await browser.syncBridgeBootstrap(bridge);
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify(
							{
								...result,
								bridge_url: bridge.getStats().url,
								port_fallback_used: bridge.getStats().port_fallback_used,
								bootstrapped: syncResult.bootstrapped,
								userscript_capabilities: syncResult.capabilities
							},
							null,
							2
						)
					}
				]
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
			await ensureBridge();
			if (!url.endsWith('.user.js') && !bridge.getHeartbeat().received) {
				await browser.syncBridgeBootstrap(bridge);
			}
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
		'Pause and wait for human login or verification on the target course site',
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
			await ensureBridge();
			const task = await bridge.waitForQuestion(timeout_sec);
			if (!task) {
				return {
					content: [{ type: 'text', text: JSON.stringify({ status: 'idle' }) }]
				};
			}

			const payload = {
				task_id: task.task_id,
				claim_token: task.claim_token,
				claim_count: task.claim_count,
				lease_expires_at: task.lease_expires_at,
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
			note: z.string().optional(),
			claim_token: z.string().optional()
		},
		async ({ task_id, answer, note, claim_token }) => {
			const result = bridge.submitAnswer(task_id, answer, note, claim_token);
			return {
				content: [{ type: 'text', text: JSON.stringify(result, null, 2) }]
			};
		}
	);

	server.tool(
		'pause_study',
		'Pause media playback and automatic chapter progression immediately, optionally closing the browser',
		{
			reason: z.string().optional(),
			close_browser: z.boolean().optional().default(false)
		},
		async ({ reason, close_browser }) => {
			const control = bridge.setControlState({
				paused: true,
				pause_reason: reason || 'paused_by_agent'
			});
			const mediaPause = await browser.pauseAllMediaAndWorkers();
			let closed = false;
			if (close_browser) {
				await browser.close();
				closed = true;
			}
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify(
							{
								ok: true,
								control,
								...mediaPause,
								browser_closed: closed
							},
							null,
							2
						)
					}
				]
			};
		}
	);

	server.tool(
		'resume_study',
		'Clear pause state so OCS workers and media playback can resume',
		{},
		async () => {
			const control = bridge.setControlState({ paused: false });
			const mediaResume = await browser.resumeAllMediaAndWorkers();
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify(
							{
								ok: true,
								control,
								...mediaResume
							},
							null,
							2
						)
					}
				]
			};
		}
	);

	server.tool(
		'set_study_scope',
		'Restrict automated chapter progression to a chapter boundary (e.g. max_major_chapter=1) or clear restrictions',
		{
			max_major_chapter: z.number().int().min(1).optional(),
			chapter_prefix: z.string().optional(),
			current_section_only: z.boolean().optional(),
			max_sections: z.number().int().min(1).optional(),
			clear: z.boolean().optional().default(false)
		},
		async ({ max_major_chapter, chapter_prefix, current_section_only, max_sections, clear }) => {
			let nextScope: StudyScope | null = null;
			if (!clear) {
				const candidate: StudyScope = {};
				if (max_major_chapter !== undefined) candidate.max_major_chapter = max_major_chapter;
				if (chapter_prefix !== undefined && chapter_prefix.trim() !== '') {
					candidate.chapter_prefix = chapter_prefix.trim();
				}
				if (current_section_only !== undefined) candidate.current_section_only = current_section_only;
				if (max_sections !== undefined) candidate.max_sections = max_sections;
				nextScope = Object.keys(candidate).length > 0 ? candidate : null;
			}
			const control = bridge.setControlState({ scope: nextScope });
			const pushRes = await browser.pushScopeToAllFrames(control.scope ?? null);
			return {
				content: [
					{
						type: 'text',
						text: JSON.stringify(
							{
								ok: true,
								control,
								...pushRes
							},
							null,
							2
						)
					}
				]
			};
		}
	);

	server.tool(
		'close_browser',
		'Close the managed Chromium browser cleanly while keeping the MCP server available',
		{},
		async () => {
			await browser.close();
			return {
				content: [{ type: 'text', text: JSON.stringify({ ok: true, browser_closed: true }, null, 2) }]
			};
		}
	);

	server.tool(
		'get_session_status',
		'Inspect local bridge queue stats, control state, browser session, and ground-truth userscript readiness',
		{},
		async () => {
			const userscriptPath = getUserscriptPath();
			const userscriptBuildExists = Boolean(userscriptPath);
			const browserStatus = await browser.getStatus();
			let capabilities = await browser.inspectUserscriptCapabilities();

			if (
				browserStatus.launched &&
				capabilities.allow_user_scripts_enabled &&
				capabilities.ocs_v1_1_bootstrap_capable &&
				!bridge.getHeartbeat().received
			) {
				const syncRes = await browser.syncBridgeBootstrap(bridge);
				capabilities = syncRes.capabilities;
			}

			const activePageMounted = browserStatus.launched ? await browser.checkActivePageOcsMounted() : false;
			const heartbeat = bridge.getHeartbeat();

			let userscriptReadyReason = 'ready';
			if (!userscriptBuildExists) {
				userscriptReadyReason = 'userscript_not_built';
			} else if (!browserStatus.launched) {
				userscriptReadyReason = 'browser_not_launched';
			} else if (!capabilities.allow_user_scripts_enabled) {
				userscriptReadyReason = 'allow_user_scripts_disabled';
			} else if (!capabilities.ocs_registered) {
				userscriptReadyReason = 'userscript_not_installed';
			} else if (!capabilities.ocs_v1_1_bootstrap_capable) {
				userscriptReadyReason = 'userscript_outdated_reinstall_required';
			} else if (!heartbeat.received) {
				userscriptReadyReason = 'bootstrap_handshake_pending';
			}

			const userscriptReady = userscriptReadyReason === 'ready';

			const status = {
				bridge: bridge.getStats(),
				control_state: bridge.getControlState(),
				heartbeat,
				runtime_state: bridge.getRuntimeState(),
				browser: browserStatus,
				userscript_capabilities: capabilities,
				active_page_ocs_mounted: activePageMounted,
				userscript_path: userscriptPath,
				userscript_build_exists: userscriptBuildExists,
				userscript_ready: userscriptReady,
				userscript_ready_reason: userscriptReadyReason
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
