import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const REPO_ROOT = path.resolve(__dirname, '../../..');
export const RUNTIME_DIR = path.join(REPO_ROOT, '.runtime');
export const BROWSERS_DIR = path.join(RUNTIME_DIR, 'browsers');
export const SCRIPTCAT_DIR = path.join(RUNTIME_DIR, 'extensions', 'scriptcat');
export const PROFILES_DIR = path.join(RUNTIME_DIR, 'profiles');
export const TMP_IMAGES_DIR = path.join(RUNTIME_DIR, 'tmp-images');
export const DIST_DIR = path.join(REPO_ROOT, 'dist');

export const OCS_AGENT_VERSION = '1.1.0';
export const BRIDGE_HOST = '127.0.0.1';
export const DEFAULT_BRIDGE_PORT = 18432;

const PROFILE_NAME_RE = /^[a-zA-Z0-9_-]{1,64}$/;

export function isStrictPortMode(): boolean {
	return process.env.OCS_AGENT_STRICT_PORT === '1';
}

/** Force Playwright to resolve browser binaries strictly from D-drive .runtime/browsers. */
export function ensurePlaywrightEnv(): string {
	process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS_DIR;
	return BROWSERS_DIR;
}

// Apply immediately when config module is evaluated.
ensurePlaywrightEnv();

export function getBridgePort(): number {
	const raw = process.env.OCS_AGENT_PORT;
	if (raw === undefined || raw.trim() === '') {
		return DEFAULT_BRIDGE_PORT;
	}
	const parsed = Number(raw);
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
		throw new Error(`Invalid OCS_AGENT_PORT value "${raw}": expected an integer between 0 and 65535.`);
	}
	return parsed;
}

export function sanitizeProfileName(profile?: string): { profile: string; userDataDir: string } {
	const normalized = (profile ?? 'default').trim() || 'default';
	if (!PROFILE_NAME_RE.test(normalized)) {
		throw new Error(
			`Invalid profile name "${normalized}": only 1-64 characters matching [a-zA-Z0-9_-] are allowed.`
		);
	}
	const resolvedBase = path.resolve(PROFILES_DIR);
	const userDataDir = path.resolve(resolvedBase, normalized);
	const relative = path.relative(resolvedBase, userDataDir);
	if (relative.startsWith('..') || path.isAbsolute(relative) || relative === '') {
		throw new Error(`Resolved profile path escapes PROFILES_DIR: "${userDataDir}"`);
	}
	return { profile: normalized, userDataDir };
}

export function ensureRuntimeDirs(): void {
	for (const dir of [BROWSERS_DIR, SCRIPTCAT_DIR, PROFILES_DIR, TMP_IMAGES_DIR]) {
		fs.mkdirSync(dir, { recursive: true });
	}
}

export function getUserscriptPath(): string | null {
	const candidates = [path.join(DIST_DIR, 'ocs.common.user.js'), path.join(DIST_DIR, 'ocs.user.js')];
	for (const candidate of candidates) {
		if (fs.existsSync(candidate)) {
			return candidate;
		}
	}
	return null;
}
