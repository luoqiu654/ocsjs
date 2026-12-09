import fs from 'node:fs';
import path from 'node:path';
import type { BrowserContext, Page } from 'playwright-core';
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
	page_url: string | null;
	page_title: string | null;
	open_pages_count: number;
}

const LOGIN_URL_PATTERNS = [/\/login\b/i, /passport/i, /\/auth\b/i, /signin/i, /cas\/login/i];
const MAX_SCREENSHOTS = 10;

export class BrowserHost {
	private context: BrowserContext | null = null;
	private activePage: Page | null = null;
	private profile: string | null = null;
	private userDataDir: string | null = null;
	private bypassProxy: boolean | null = null;
	private extensionId: string | null = null;

	async launch(options?: { profile?: string; bypass_proxy?: boolean }): Promise<LaunchResult> {
		ensurePlaywrightEnv();
		ensureRuntimeDirs();

		const manifestPath = path.join(SCRIPTCAT_DIR, 'manifest.json');
		if (!fs.existsSync(manifestPath)) {
			throw new Error(`ScriptCat extension manifest not found at: ${manifestPath}`);
		}

		const bypassProxy = options?.bypass_proxy ?? true;
		const { profile, userDataDir } = sanitizeProfileName(options?.profile);

		if (this.context && this.profile === profile && this.bypassProxy === bypassProxy) {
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

		// Lazy import so PLAYWRIGHT_BROWSERS_PATH is guaranteed to be set first.
		const { chromium } = await import('playwright-core');

		const args: string[] = [
			`--disable-extensions-except=${SCRIPTCAT_DIR}`,
			`--load-extension=${SCRIPTCAT_DIR}`,
			'--disable-blink-features=AutomationControlled',
			'--proxy-bypass-list=127.0.0.1;localhost;<-loopback>',
			'--no-first-run',
			'--no-default-browser-check'
		];
		if (bypassProxy) {
			args.push('--no-proxy-server');
		}

		const context = await chromium.launchPersistentContext(userDataDir, {
			headless: false,
			viewport: null,
			ignoreDefaultArgs: ['--enable-automation'],
			args
		});

		context.on('close', () => {
			if (this.context === context) {
				this.context = null;
				this.activePage = null;
				this.profile = null;
				this.userDataDir = null;
				this.bypassProxy = null;
				this.extensionId = null;
			}
		});

		this.context = context;
		this.profile = profile;
		this.userDataDir = userDataDir;
		this.bypassProxy = bypassProxy;

		let sw: ReturnType<BrowserContext['serviceWorkers']>[number] | undefined = context.serviceWorkers()[0];
		if (!sw) {
			sw = await context.waitForEvent('serviceworker', { timeout: 5000 }).catch(() => undefined);
		}
		if (sw) {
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
			extension_loaded: Boolean(sw),
			extension_id: this.extensionId
		};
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
			await page.goto(parsed.toString(), { waitUntil: 'domcontentloaded', timeout: 30000 });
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

		const buffer = await page.screenshot({ path: outputPath, fullPage });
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
	): Promise<{ logged_in: boolean; url: string; title: string; reason?: string }> {
		const context = this.requireContext();
		const currentPage = await this.ensureWebPage();
		const startUrl = currentPage.url();
		const deadline = Date.now() + Math.max(1, timeoutSec) * 1000;

		while (Date.now() < deadline) {
			const pages = this.getWebPages(context);
			for (const page of pages) {
				const currentUrl = page.url();
				if (!currentUrl || currentUrl === 'about:blank') {
					continue;
				}
				const matched = targetUrlContains
					? currentUrl.includes(targetUrlContains)
					: currentUrl !== startUrl && !LOGIN_URL_PATTERNS.some((pattern) => pattern.test(currentUrl));

				if (matched) {
					await new Promise((resolve) => setTimeout(resolve, 1200));
					this.activePage = page;
					const title = await page.title().catch(() => '');
					return {
						logged_in: true,
						url: page.url(),
						title
					};
				}
			}
			await new Promise((resolve) => setTimeout(resolve, 1000));
		}

		const fallbackPage = this.getWebPages(context)[0] ?? currentPage;
		const title = await fallbackPage.title().catch(() => '');
		return {
			logged_in: false,
			url: fallbackPage.url(),
			title,
			reason: 'timeout'
		};
	}

	async getStatus(): Promise<BrowserStatus> {
		if (!this.context) {
			return {
				launched: false,
				profile: null,
				userDataDir: null,
				bypass_proxy: null,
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

		if (context) {
			try {
				await context.close();
			} catch {
				// ignore close errors during shutdown
			}
		}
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
