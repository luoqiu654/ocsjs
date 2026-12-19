import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
import type { OcsBridge, StudyScope } from './bridge.js';
import {
	SCRIPTCAT_DIR,
	TMP_IMAGES_DIR,
	ensurePlaywrightEnv,
	ensureRuntimeDirs,
	sanitizeProfileName
} from './config.js';

export interface LaunchResult {
	launched: boolean;
	reused: boolean;
	profile: string;
	userDataDir: string;
	bypass_proxy: boolean;
	extension_path: string;
	extension_loaded: boolean;
	extension_id: string | null;
}

export interface BrowserStatus {
	launched: boolean;
	profile: string | null;
	userDataDir: string | null;
	bypass_proxy: boolean | null;
	extension_id: string | null;
	page_url: string | null;
	page_title: string | null;
	open_pages_count: number;
}

export interface UserscriptCapabilities {
	service_worker_active: boolean;
	allow_user_scripts_enabled: boolean;
	ocs_registered: boolean;
	ocs_v1_1_bootstrap_capable: boolean;
	registered_script_count: number;
	reason?: string;
}

const LOGIN_URL_PATTERNS = [/\/login\b/i, /passport/i, /\/auth\b/i, /signin/i, /cas\/login/i, /oauth/i];
const IGNORED_LOGIN_HOSTS = ['scriptcat.org', 'docs.scriptcat.org'];
const SECOND_LEVEL_CN_SUFFIXES = ['.edu.cn', '.org.cn', '.com.cn', '.gov.cn', '.ac.cn', '.net.cn'];
const MAX_SCREENSHOTS = 10;
const LOCK_FILENAME = '.ocs-agent.lock';

function safeParseUrl(rawUrl: string): URL | null {
	try {
		return new URL(rawUrl);
	} catch {
		return null;
	}
}

function getSiteKey(parsed: URL): string {
	const host = parsed.hostname.toLowerCase();
	if (host === 'localhost' || /^\d+\.\d+\.\d+\.\d+$/.test(host) || host.includes(':')) {
		return parsed.host.toLowerCase();
	}
	for (const suffix of SECOND_LEVEL_CN_SUFFIXES) {
		if (host.endsWith(suffix)) {
			const parts = host.split('.');
			return parts.length >= 3 ? parts.slice(-3).join('.') : host;
		}
	}
	const parts = host.split('.');
	return parts.length >= 2 ? parts.slice(-2).join('.') : host;
}

function isLoginUrl(rawUrl: string): boolean {
	return LOGIN_URL_PATTERNS.some((pattern) => pattern.test(rawUrl));
}

function isIgnoredSystemPageUrl(rawUrl: string): boolean {
	if (!rawUrl || rawUrl === 'about:blank' || rawUrl.startsWith('chrome-extension://')) {
		return true;
	}
	const parsed = safeParseUrl(rawUrl);
	if (!parsed) {
		return true;
	}
	if (parsed.pathname.startsWith('/ocs-bridge-bootstrap')) {
		return true;
	}
	const hostname = parsed.hostname.toLowerCase();
	return IGNORED_LOGIN_HOSTS.some((h) => hostname === h || hostname.endsWith('.' + h));
}

function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException)?.code;
		return code !== 'ESRCH';
	}
}

export class BrowserHost {
	private context: BrowserContext | null = null;
	private activePage: Page | null = null;
	private profile: string | null = null;
	private userDataDir: string | null = null;
	private bypassProxy: boolean | null = null;
	private extensionId: string | null = null;
	private lockFilePath: string | null = null;

	onNavigation?: (url: string, force: boolean) => void;
	testMode = false;
	private paused = false;

	async restartIdleStudy() {
		const page = await this.ensureWebPage();
		for (const frame of page.frames()) {
			if (await frame.locator('.TiMu,textarea,form input:checked,[contenteditable=true],#workpop:visible').count())
				return;
		}
		await this.reloadWorker();
	}

	async reloadWorker() {
		const page = await this.ensureWebPage();
		await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
		return { reloaded: true };
	}

	async testPage(): Promise<Page> {
		if (!this.testMode) throw new Error('Launch with mode=tests first');
		return this.ensureWebPage();
	}

	async launch(options?: {
		mode?: 'tests' | 'study';
		profile?: string;
		bypass_proxy?: boolean;
	}): Promise<LaunchResult> {
		ensurePlaywrightEnv();
		ensureRuntimeDirs();

		const manifestPath = path.join(SCRIPTCAT_DIR, 'manifest.json');
		const tests = options?.mode === 'tests';
		if (!tests && !fs.existsSync(manifestPath)) {
			throw new Error(`ScriptCat extension manifest not found at: ${manifestPath}`);
		}

		const bypassProxy = options?.bypass_proxy ?? true;
		const { profile, userDataDir } = sanitizeProfileName(options?.profile);

		if (this.context && this.testMode === tests && this.profile === profile && this.bypassProxy === bypassProxy) {
			await this.ensureWebPage();
			return {
				launched: true,
				reused: true,
				profile,
				userDataDir,
				bypass_proxy: bypassProxy,
				extension_path: SCRIPTCAT_DIR,
				extension_loaded: Boolean(this.extensionId || this.context.serviceWorkers().length > 0),
				extension_id: this.extensionId
			};
		}

		if (this.context) {
			await this.close();
		}

		fs.mkdirSync(userDataDir, { recursive: true });
		this.acquireProfileLock(userDataDir, profile);

		try {
			// Lazy import so PLAYWRIGHT_BROWSERS_PATH is guaranteed to be set first.
			const { chromium } = await import('playwright-core');

			this.testMode = tests;
			const args: string[] = [
				`--disable-extensions-except=${SCRIPTCAT_DIR}`,
				`--load-extension=${SCRIPTCAT_DIR}`,
				'--disable-blink-features=AutomationControlled',
				'--proxy-bypass-list=127.0.0.1;localhost;<-loopback>',
				'--no-first-run',
				'--no-default-browser-check'
			];
			if (tests) args.splice(0, 2, '--disable-extensions');
			if (bypassProxy) {
				args.push('--no-proxy-server');
			}

			const context = await chromium.launchPersistentContext(userDataDir, {
				headless: tests && process.env.OCS_TEST_HEADLESS === '1',
				...(tests ? { channel: 'chromium' } : {}),
				viewport: null,
				ignoreDefaultArgs: ['--enable-automation'],
				args
			});

			context.on('close', () => {
				if (this.context === context) {
					this.releaseProfileLock();
					this.context = null;
					this.activePage = null;
					this.profile = null;
					this.userDataDir = null;
					this.bypassProxy = null;
					this.extensionId = null;
				}
			});

			this.context = context;
			await context.addInitScript((tests) => {
				document.addEventListener(
					'play',
					(event) => {
						if ((tests || (globalThis as any).__OCS_AGENT_PAUSED__) && event.target instanceof HTMLMediaElement)
							event.target.pause();
					},
					true
				);
			}, tests);
			const observe = (p: Page) => {
				p.on('popup', (child) => {
					if (this.testMode && this.activePage === p) {
						child
							.waitForURL(/\/mycourse\/studentstudy/, { timeout: 15000 })
							.then(() => {
								if (!child.isClosed() && this.context === context) {
									this.activePage = child;
									this.onNavigation?.(child.url(), true);
								}
							})
							.catch(() => {});
					}
				});
				p.on('framenavigated', (f) => {
					if (this.paused)
						void f
							.evaluate(() => {
								(globalThis as any).__OCS_AGENT_PAUSED__ = true;
								if (document.documentElement) document.documentElement.dataset.ocsPaused = '1';
								document.querySelectorAll<HTMLMediaElement>('audio,video').forEach((el) => el.pause());
							})
							.catch(() => {});
					if (p === this.activePage && f === p.mainFrame()) this.onNavigation?.(p.url(), true);
				});
				p.on('close', () => {
					if (p === this.activePage) this.onNavigation?.('', true);
				});
			};
			context.pages().forEach(observe);
			context.on('page', observe);
			this.profile = profile;
			this.userDataDir = userDataDir;
			this.bypassProxy = bypassProxy;

			let sw: ReturnType<BrowserContext['serviceWorkers']>[number] | undefined = context.serviceWorkers()[0];
			if (!sw && !tests) {
				sw = await context.waitForEvent('serviceworker', { timeout: 5000 }).catch(() => undefined);
			}
			if (sw && !tests) {
				try {
					this.extensionId = new URL(sw.url()).hostname;
				} catch {
					this.extensionId = null;
				}
				await new Promise((resolve) => setTimeout(resolve, 1000));
			} else {
				this.extensionId = null;
			}

			await this.ensureWebPage();

			return {
				launched: true,
				reused: false,
				profile,
				userDataDir,
				bypass_proxy: bypassProxy,
				extension_path: SCRIPTCAT_DIR,
				extension_loaded: !tests && Boolean(sw),
				extension_id: this.extensionId
			};
		} catch (err) {
			this.releaseProfileLock();
			throw err;
		}
	}

	async inspectUserscriptCapabilities(): Promise<UserscriptCapabilities> {
		if (!this.context) {
			return {
				service_worker_active: false,
				allow_user_scripts_enabled: false,
				ocs_registered: false,
				ocs_v1_1_bootstrap_capable: false,
				registered_script_count: 0,
				reason: 'browser_not_launched'
			};
		}

		const sw = this.context.serviceWorkers()[0];
		if (!sw) {
			return {
				service_worker_active: false,
				allow_user_scripts_enabled: false,
				ocs_registered: false,
				ocs_v1_1_bootstrap_capable: false,
				registered_script_count: 0,
				reason: 'scriptcat_service_worker_missing'
			};
		}

		let capabilityTimer: ReturnType<typeof setTimeout> | undefined;
		try {
			return await Promise.race([
				sw.evaluate(async () => {
					const chromeApi = (globalThis as any).chrome;
					if (!chromeApi?.userScripts || typeof chromeApi.userScripts.getScripts !== 'function') {
						return {
							service_worker_active: true,
							allow_user_scripts_enabled: false,
							ocs_registered: false,
							ocs_v1_1_bootstrap_capable: false,
							registered_script_count: 0,
							reason: 'allow_user_scripts_disabled'
						};
					}
					try {
						const scripts = await chromeApi.userScripts.getScripts();
						if (!Array.isArray(scripts)) {
							return {
								service_worker_active: true,
								allow_user_scripts_enabled: false,
								ocs_registered: false,
								ocs_v1_1_bootstrap_capable: false,
								registered_script_count: 0,
								reason: 'allow_user_scripts_disabled'
							};
						}
						const userScripts = scripts.filter(
							(s: any) => s && typeof s.id === 'string' && !s.id.startsWith('scriptcat-')
						);
						const ocsRegistered = userScripts.some((s: any) => {
							const matches: string[] = Array.isArray(s.matches) ? s.matches : [];
							return matches.some(
								(m) => m.includes('chaoxing.com') || m.includes('zhihuishu.com') || m.includes('ocs-bridge-bootstrap')
							);
						});
						const bootstrapCapable = userScripts.some((s: any) => {
							const matches: string[] = Array.isArray(s.matches) ? s.matches : [];
							return matches.some((m) => m.includes('ocs-bridge-bootstrap'));
						});
						return {
							service_worker_active: true,
							allow_user_scripts_enabled: true,
							ocs_registered: ocsRegistered,
							ocs_v1_1_bootstrap_capable: bootstrapCapable,
							registered_script_count: userScripts.length
						};
					} catch (err) {
						return {
							service_worker_active: true,
							allow_user_scripts_enabled: false,
							ocs_registered: false,
							ocs_v1_1_bootstrap_capable: false,
							registered_script_count: 0,
							reason: String(err)
						};
					}
				}),
				new Promise<UserscriptCapabilities>((resolve) => {
					capabilityTimer = setTimeout(
						() =>
							resolve({
								service_worker_active: true,
								allow_user_scripts_enabled: false,
								ocs_registered: false,
								ocs_v1_1_bootstrap_capable: false,
								registered_script_count: 0,
								reason: 'scriptcat_service_worker_unresponsive'
							}),
						8000
					);
				})
			]);
		} catch (err) {
			return {
				service_worker_active: true,
				allow_user_scripts_enabled: false,
				ocs_registered: false,
				ocs_v1_1_bootstrap_capable: false,
				registered_script_count: 0,
				reason: String(err)
			};
		} finally {
			if (capabilityTimer !== undefined) clearTimeout(capabilityTimer);
		}
	}

	async syncBridgeBootstrap(bridge: OcsBridge): Promise<{
		bootstrapped: boolean;
		capabilities: UserscriptCapabilities;
	}> {
		bridge.setTrustedExtensionId(this.extensionId);
		if (!this.context) {
			return {
				bootstrapped: false,
				capabilities: await this.inspectUserscriptCapabilities()
			};
		}

		// Close ScriptCat first-install celebratory documentation tab so it cannot interfere with login detection.
		for (const page of this.context.pages()) {
			const pageUrl = page.url();
			if (pageUrl.includes('docs.scriptcat.org/docs/use/install_comple')) {
				await page.close().catch(() => undefined);
			}
		}

		let capabilities = await this.inspectUserscriptCapabilities();
		if (capabilities.reason === 'scriptcat_service_worker_unresponsive') {
			const restarted = await this.restartUnresponsiveScriptCat();
			if (restarted) capabilities = await this.inspectUserscriptCapabilities();
		}
		if (!capabilities.allow_user_scripts_enabled || !capabilities.ocs_v1_1_bootstrap_capable) {
			return {
				bootstrapped: false,
				capabilities
			};
		}

		const stats = bridge.getStats();
		if (!stats.listening) {
			return {
				bootstrapped: false,
				capabilities
			};
		}

		const nonce = bridge.issueBootstrapNonce(30_000);
		const bootstrapUrl = `${stats.url}/ocs-bridge-bootstrap?nonce=${encodeURIComponent(nonce)}`;
		const previousActive = this.activePage;
		const bootstrapPage = await this.context.newPage();

		try {
			await bootstrapPage.goto(bootstrapUrl, { waitUntil: 'domcontentloaded', timeout: 10000 });
			const deadline = Date.now() + 2500;
			let ok = false;
			while (Date.now() < deadline) {
				if (bridge.getHeartbeat().received) {
					ok = true;
					break;
				}
				const flag = await bootstrapPage
					.evaluate(() => document.documentElement?.dataset?.ocsAgentBootstrapped === '1')
					.catch(() => false);
				if (flag) {
					ok = true;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 150));
			}
			return {
				bootstrapped: ok || bridge.getHeartbeat().received,
				capabilities
			};
		} catch {
			return {
				bootstrapped: bridge.getHeartbeat().received,
				capabilities
			};
		} finally {
			await bootstrapPage.close().catch(() => undefined);
			if (previousActive && !previousActive.isClosed()) {
				this.activePage = previousActive;
			}
		}
	}

	/** Restart only an enabled, unpacked ScriptCat when its worker cannot answer. */
	private async restartUnresponsiveScriptCat(): Promise<boolean> {
		if (!this.context || !this.extensionId) return false;
		const page = await this.context.newPage();
		const url = `chrome://extensions/?id=${this.extensionId}`;
		let wasEnabled = false;
		try {
			await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 });
			const devMode = page.locator('#devMode');
			if (!(await devMode.evaluate((el: any) => el.checked))) return false;
			const toggle = page.locator('extensions-detail-view #enableToggle');
			await toggle.waitFor({ state: 'visible', timeout: 5000 });
			wasEnabled = await toggle.evaluate((el: any) => Boolean(el.checked));
			if (!wasEnabled) return false;
			await toggle.click({ timeout: 5000 });
			return true;
		} catch {
			return false;
		} finally {
			if (wasEnabled) {
				try {
					await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 10000 });
					const toggle = page.locator('extensions-detail-view #enableToggle');
					await toggle.waitFor({ state: 'visible', timeout: 5000 });
					if (!(await toggle.evaluate((el: any) => el.checked))) await toggle.click({ timeout: 5000 });
				} catch (error) {
					console.error('[ocs-agent] Failed to restore ScriptCat after restart:', error);
				}
			}
			await page.close().catch(() => undefined);
		}
	}

	async checkActivePageOcsMounted(): Promise<boolean> {
		if (!this.context) {
			return false;
		}
		const page = this.activePage && !this.activePage.isClosed() ? this.activePage : this.getWebPages(this.context)[0];
		if (!page) {
			return false;
		}
		for (const frame of page.frames()) {
			const mounted = await frame
				.evaluate(() => {
					return (
						document.documentElement?.dataset?.ocsAgentMounted === '1' || Boolean(document.querySelector('#ocsjs'))
					);
				})
				.catch(() => false);
			if (mounted) {
				return true;
			}
		}
		return false;
	}

	private async findInstallPage(timeoutMs: number): Promise<Page | undefined> {
		const context = this.requireContext();
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const installPage = context
				.pages()
				.find((p) => !p.isClosed() && p.url().startsWith('chrome-extension://') && p.url().includes('install.html'));
			if (installPage) {
				return installPage;
			}
			await new Promise((resolve) => setTimeout(resolve, 250));
		}
		return undefined;
	}

	async openCourse(url: string): Promise<{ url: string; title: string; intercepted?: boolean }> {
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			throw new Error(`Invalid URL: "${url}"`);
		}
		if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
			throw new Error(`Unsupported URL protocol "${parsed.protocol}": only http: and https: are allowed.`);
		}

		const page = await this.ensureWebPage();
		let intercepted = false;
		try {
			await page.goto(parsed.toString(), { waitUntil: 'domcontentloaded', timeout: 60000 });
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			if (!msg.includes('Download is starting')) {
				throw err;
			}
			intercepted = true;
		}

		if (intercepted || parsed.pathname.endsWith('.user.js')) {
			const installPage = await this.findInstallPage(intercepted ? 4000 : 1000);
			if (installPage) {
				this.activePage = installPage;
				await installPage.bringToFront().catch(() => undefined);
				const installTitle = await installPage.title().catch(() => '');
				return {
					url: installPage.url(),
					title: installTitle,
					intercepted: true
				};
			}
		}

		this.activePage = page;
		await page.bringToFront().catch(() => undefined);

		const title = await page.title().catch(() => '');
		const currentUrl = page.url();
		return {
			url: !currentUrl || currentUrl === 'about:blank' ? parsed.toString() : currentUrl,
			title,
			...(intercepted ? { intercepted: true } : {})
		};
	}

	async takeScreenshot(fullPage = false): Promise<{
		path: string;
		mimeType: 'image/png';
		base64: string;
		url: string;
		title: string;
	}> {
		const page = await this.ensureInspectablePage();
		fs.mkdirSync(TMP_IMAGES_DIR, { recursive: true });

		const filename = `screenshot-${Date.now()}.png`;
		const outputPath = path.join(TMP_IMAGES_DIR, filename);

		const buffer = await page.screenshot({ path: outputPath, fullPage, style: '#ocsjs {visibility:hidden!important}' });
		this.pruneOldScreenshots();

		const title = await page.title().catch(() => '');
		return {
			path: outputPath,
			mimeType: 'image/png',
			base64: buffer.toString('base64'),
			url: page.url(),
			title
		};
	}

	async waitForHumanLogin(
		timeoutSec = 180,
		targetUrlContains?: string
	): Promise<{
		logged_in: boolean;
		url: string;
		title: string;
		reason?: string;
		verified?: {
			same_site: boolean;
			no_password_input: boolean;
			has_cookies: boolean;
		};
	}> {
		const context = this.requireContext();
		const loginPage = await this.ensureWebPage();
		const startUrl = loginPage.url();
		const startParsed = safeParseUrl(startUrl);
		const targetSiteKey = startParsed && !isIgnoredSystemPageUrl(startUrl) ? getSiteKey(startParsed) : '';

		const initialOtherPages = new Map<Page, string>();
		for (const p of this.getWebPages(context)) {
			if (p !== loginPage) {
				initialOtherPages.set(p, p.url());
			}
		}

		const allowLoginPatternInTarget = Boolean(targetUrlContains && isLoginUrl(targetUrlContains));
		const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;

		while (Date.now() < deadline) {
			const pages = this.getWebPages(context);
			for (const page of pages) {
				const currentUrl = page.url();
				if (isIgnoredSystemPageUrl(currentUrl)) {
					continue;
				}
				const initialUrlOfOther = initialOtherPages.get(page);
				if (initialUrlOfOther !== undefined && currentUrl === initialUrlOfOther) {
					continue;
				}

				const parsed = safeParseUrl(currentUrl);
				if (!parsed) {
					continue;
				}

				let urlMatched = false;
				let sameSite = false;
				if (targetUrlContains) {
					urlMatched = currentUrl.includes(targetUrlContains) && (allowLoginPatternInTarget || !isLoginUrl(currentUrl));
					sameSite = targetSiteKey ? getSiteKey(parsed) === targetSiteKey : true;
				} else if (targetSiteKey) {
					sameSite = getSiteKey(parsed) === targetSiteKey;
					urlMatched = sameSite && currentUrl !== startUrl && !isLoginUrl(currentUrl);
				}

				if (!urlMatched) {
					continue;
				}

				await new Promise((resolve) => setTimeout(resolve, 1200));
				const settledUrl = page.url();
				if (isIgnoredSystemPageUrl(settledUrl)) {
					continue;
				}
				const settledParsed = safeParseUrl(settledUrl);
				if (!settledParsed) {
					continue;
				}
				if (targetUrlContains) {
					if (!settledUrl.includes(targetUrlContains) || (!allowLoginPatternInTarget && isLoginUrl(settledUrl))) {
						continue;
					}
				} else if (
					!targetSiteKey ||
					getSiteKey(settledParsed) !== targetSiteKey ||
					settledUrl === startUrl ||
					isLoginUrl(settledUrl)
				) {
					continue;
				}

				const hasVisiblePasswordInput = await page
					.evaluate(() => {
						const inputs = Array.from(document.querySelectorAll('input[type="password"]'));
						return inputs.some((el) => {
							const style = window.getComputedStyle(el);
							if (style.display === 'none' || style.visibility === 'hidden') return false;
							const rect = el.getBoundingClientRect();
							return rect.width > 0 && rect.height > 0;
						});
					})
					.catch(() => false);
				if (hasVisiblePasswordInput) {
					continue;
				}

				const cookies = await context.cookies(settledUrl).catch(() => []);
				const hasCookies = cookies.length > 0;
				if (!targetUrlContains && !hasCookies) {
					continue;
				}

				this.activePage = page;
				const title = await page.title().catch(() => '');
				return {
					logged_in: true,
					url: settledUrl,
					title,
					verified: {
						same_site: sameSite,
						no_password_input: true,
						has_cookies: hasCookies
					}
				};
			}
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}

		const fallbackPage = !loginPage.isClosed() ? loginPage : this.getWebPages(context)[0] ?? loginPage;
		const title = await fallbackPage.title().catch(() => '');
		return {
			logged_in: false,
			url: fallbackPage.url(),
			title,
			reason: targetSiteKey || targetUrlContains ? 'timeout' : 'no_target_login_page_bound'
		};
	}

	async pauseAllMediaAndWorkers(): Promise<{ paused_media_count: number; frames_updated: number }> {
		this.paused = true;
		if (!this.context) {
			return { paused_media_count: 0, frames_updated: 0 };
		}
		let pausedMediaCount = 0;
		let framesUpdated = 0;
		for (const page of this.getWebPages(this.context)) {
			for (const frame of page.frames()) {
				const count = await frame
					.evaluate(() => {
						(globalThis as any).__OCS_AGENT_PAUSED__ = true;
						if (document.documentElement) document.documentElement.dataset.ocsPaused = '1';
						let mediaCount = 0;
						document.querySelectorAll('video, audio').forEach((el) => {
							const media = el as HTMLMediaElement;
							media.pause();
							if (!media.dataset.ocsPauseGuard) {
								media.dataset.ocsPauseGuard = '1';
								media.addEventListener('play', () => {
									if ((globalThis as any).__OCS_AGENT_PAUSED__) media.pause();
								});
							}
							mediaCount++;
						});
						return mediaCount;
					})
					.catch(() => -1);
				if (count >= 0) {
					framesUpdated++;
					pausedMediaCount += count;
				}
			}
		}
		return { paused_media_count: pausedMediaCount, frames_updated: framesUpdated };
	}

	async resumeAllMediaAndWorkers(): Promise<{ frames_updated: number }> {
		this.paused = false;
		if (!this.context) {
			return { frames_updated: 0 };
		}
		let framesUpdated = 0;
		for (const page of this.getWebPages(this.context)) {
			for (const frame of page.frames()) {
				const ok = await frame
					.evaluate(() => {
						(globalThis as any).__OCS_AGENT_PAUSED__ = false;
						if (document.documentElement) delete document.documentElement.dataset.ocsPaused;
						return true;
					})
					.catch(() => false);
				if (ok) {
					framesUpdated++;
				}
			}
		}
		return { frames_updated: framesUpdated };
	}

	async pushScopeToAllFrames(scope: StudyScope | null): Promise<{ frames_updated: number }> {
		if (!this.context) {
			return { frames_updated: 0 };
		}
		let framesUpdated = 0;
		for (const page of this.getWebPages(this.context)) {
			for (const frame of page.frames()) {
				const ok = await frame
					.evaluate((nextScope) => {
						(globalThis as any).__OCS_AGENT_SCOPE__ = nextScope ?? undefined;
						return true;
					}, scope)
					.catch(() => false);
				if (ok) {
					framesUpdated++;
				}
			}
		}
		return { frames_updated: framesUpdated };
	}

	async getStatus(): Promise<BrowserStatus> {
		if (!this.context) {
			return {
				launched: false,
				profile: null,
				userDataDir: null,
				bypass_proxy: null,
				extension_id: null,
				page_url: null,
				page_title: null,
				open_pages_count: 0
			};
		}

		const pages = this.getWebPages(this.context);
		const page = this.activePage && !this.activePage.isClosed() ? this.activePage : pages[0] ?? null;
		const pageUrl = page ? page.url() : null;
		const pageTitle = page ? await page.title().catch(() => null) : null;

		return {
			launched: true,
			profile: this.profile,
			userDataDir: this.userDataDir,
			bypass_proxy: this.bypassProxy,
			extension_id: this.extensionId,
			page_url: pageUrl,
			page_title: pageTitle,
			open_pages_count: pages.length
		};
	}

	async close(): Promise<void> {
		const context = this.context;
		this.context = null;
		this.activePage = null;
		this.profile = null;
		this.userDataDir = null;
		this.bypassProxy = null;
		this.extensionId = null;

		if (context) {
			try {
				await context.close();
			} catch {
				// ignore close errors during shutdown
			}
		}
		this.releaseProfileLock();
	}

	private acquireProfileLock(userDataDir: string, profile: string): void {
		const lockPath = path.join(userDataDir, LOCK_FILENAME);
		if (fs.existsSync(lockPath)) {
			try {
				const raw = fs.readFileSync(lockPath, 'utf8');
				const parsed = JSON.parse(raw);
				const existingPid = Number(parsed?.pid);
				if (existingPid && existingPid !== process.pid && isProcessAlive(existingPid)) {
					throw new Error(
						`Profile "${profile}" is already in use by PID ${existingPid}. Stop that session or pass a different profile name.`
					);
				}
			} catch (err) {
				if (err instanceof Error && err.message.includes('is already in use by PID')) {
					throw err;
				}
				// Ignore malformed/stale lockfile
			}
		}
		fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, started_at: Date.now() }), 'utf8');
		this.lockFilePath = lockPath;
	}

	private releaseProfileLock(): void {
		if (!this.lockFilePath) {
			return;
		}
		try {
			if (fs.existsSync(this.lockFilePath)) {
				fs.unlinkSync(this.lockFilePath);
			}
		} catch {
			// ignore unlock error
		}
		this.lockFilePath = null;
	}

	private requireContext(): BrowserContext {
		if (!this.context) {
			throw new Error('Browser is not launched yet. Call launch_browser first.');
		}
		return this.context;
	}

	private getWebPages(context: BrowserContext): Page[] {
		return context.pages().filter((page) => !page.isClosed() && !page.url().startsWith('chrome-extension://'));
	}

	private async ensureWebPage(): Promise<Page> {
		const context = this.requireContext();
		if (this.activePage && !this.activePage.isClosed() && !this.activePage.url().startsWith('chrome-extension://')) {
			return this.activePage;
		}
		const webPages = this.getWebPages(context);
		if (webPages.length > 0) {
			this.activePage = webPages[0];
			return this.activePage;
		}
		this.activePage = await context.newPage();
		return this.activePage;
	}

	private async ensureInspectablePage(): Promise<Page> {
		if (this.activePage && !this.activePage.isClosed()) {
			return this.activePage;
		}
		return this.ensureWebPage();
	}

	private pruneOldScreenshots(): void {
		try {
			const files = fs
				.readdirSync(TMP_IMAGES_DIR)
				.filter((name) => /^screenshot-\d+\.png$/.test(name))
				.sort();
			if (files.length <= MAX_SCREENSHOTS) {
				return;
			}
			const toDelete = files.slice(0, files.length - MAX_SCREENSHOTS);
			for (const name of toDelete) {
				try {
					fs.unlinkSync(path.join(TMP_IMAGES_DIR, name));
				} catch {
					// ignore unlink failure
				}
			}
		} catch {
			// ignore readdir failure
		}
	}
}
