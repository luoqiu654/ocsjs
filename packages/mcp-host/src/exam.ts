import type { Frame, Page } from 'playwright-core';
import { randomUUID, createHash } from 'node:crypto';
import type { OcsBridge } from './bridge.js';

export async function catalog(page: Page) {
	if (new URL(page.url()).pathname.endsWith('/mycourse/stu')) {
		const tab = page.getByText('章节', { exact: true });
		if (!page.frames().some((f) => f.url().includes('/mycourse/studentcourse')) && (await tab.count()) === 1)
			await tab.click({ timeout: 5000 });
		const deadline = Date.now() + 25000;
		while (Date.now() < deadline) {
			const home = page.frames().find((f) => f.url().includes('/mycourse/studentcourse'));
			if (home && (await home.locator('.chapter_item[id^=cur]').count())) {
				await home.waitForFunction(() => typeof (window as any).toOld === 'function', undefined, { timeout: 20000 });
				return home.evaluate(() =>
					Array.from(document.querySelectorAll<HTMLElement>('.chapter_item[id^=cur]')).map((row) => {
						const title = (row.querySelector<HTMLElement>('.catalog_name')?.innerText || row.title).trim();
						const id = row.id.slice(3);
						row.dataset.ocsCatalog = id;
						return {
							id,
							title,
							active: false,
							test: /章节(?:测试|测验)|^第.+章(?:测试|测验)/.test(title),
							completed: row.querySelector('.icon_yiwanc') ? true : row.querySelector('.catalog_state') ? false : null
						};
					})
				);
			}
			await page.waitForTimeout(400);
		}
		throw Error('Course catalog did not load');
	}
	const rows = await page.evaluate(() =>
		Array.from(document.querySelectorAll<HTMLElement>('[onclick^="getTeacherAjax"],.posCatalog_name')).flatMap((el) => {
			const parent = el.closest('[id^="cur"]');
			if (el.matches('.posCatalog_name') && el.parentElement?.closest('[onclick^="getTeacherAjax"]')) return [];
			const id =
				parent?.id.match(/^cur(\d+)$/)?.[1] ||
				el.getAttribute('onclick')?.match(/getTeacherAjax\([^,]+,[^,]+,\s*['"]?(\d+)/)?.[1];
			if (!id) return [];
			const name = el.querySelector<HTMLElement>('.posCatalog_name') || el;
			const title = (name.innerText || name.textContent || name.getAttribute('title') || '').trim();
			const row = parent || el.parentElement || el;
			return [
				{
					id,
					title,
					active: row.classList.contains('posCatalog_active'),
					test: /章节(?:测试|测验)|^第.+章(?:测试|测验)/.test(title),
					completed: row.querySelector('.icon_Completed,.icon_completed')
						? true
						: row.querySelector('.icon_Unfinished,.jobUnfinishCount[value="1"]')
						? false
						: null
				}
			];
		})
	);
	if (rows.length) return rows;
	// Course home uses a catalog iframe instead of the study sidebar.
	for (const f of page.frames()) {
		const items = await f
			.evaluate(() =>
				Array.from(
					document.querySelectorAll<HTMLElement>(
						'[data-knowledgeid], [data-chapterid], [id^="cur"] .chapterText, a[href*="chapterId="]'
					)
				).flatMap((el) => {
					const id =
						el.dataset.knowledgeid ||
						el.dataset.chapterid ||
						el.closest('[id^=cur]')?.id.match(/^cur(\d+)$/)?.[1] ||
						el.getAttribute('href')?.match(/chapterId=(\d+)/)?.[1];
					if (!id || !/^\d+$/.test(id)) return [];
					const title = (el.innerText || el.getAttribute('title') || '').trim();
					if (!title) return [];
					el.dataset.ocsCatalog = id;
					return [
						{
							id,
							title,
							active: false,
							test: /章节(?:测试|测验)|^第.+章(?:测试|测验)/.test(title),
							completed: el.querySelector('.icon_Completed') ? true : null
						}
					];
				})
			)
			.catch(() => []);
		if (items.length) return items;
	}
	return [];
}

// Read and mutate in one renderer turn. Never use retained option handles after a rerender.
function paperDOM(action?: { key: string; number: number; picks: number[]; blanks?: string[] }) {
	const images: HTMLImageElement[] = [];
	function content(el: Element | null) {
		if (!el) return '';
		const copy = el.cloneNode(true) as Element;
		const original = el.querySelectorAll('img');
		copy.querySelectorAll('img').forEach((img, i) => img.replaceWith('[图片' + images.push(original[i]) + ']'));
		return copy.textContent?.trim() || '';
	}
	const roots = Array.from(document.querySelectorAll<HTMLElement>('.TiMu'));
	const questions = roots.map((root, i) => {
		const title = content(root.querySelector('.Zy_TItle .clearfix') || root.querySelector('.Zy_TItle,.mark_name'));
		const type = root.querySelector<HTMLInputElement>('input[id^="answertype"]')?.value;
		const rows = Array.from(root.querySelectorAll<HTMLElement>('ul li')).filter(
			(li) =>
				li.querySelector('.after,label,input[type=radio],input[type=checkbox]') ||
				li.hasAttribute('aria-checked') ||
				li.matches('.Zy_ulTop > li')
		);
		const fields = Array.from(root.querySelectorAll<HTMLTextAreaElement>('textarea'));
		const options = rows.map((li) =>
			content(li.querySelector('.after') || li.querySelector('label:not(.before),a.fl') || li)
		);
		const checked = (li: HTMLElement) =>
			li.querySelector<HTMLInputElement>('input[type=radio],input[type=checkbox]')?.checked ??
			(li.getAttribute('aria-checked') === 'true' ||
				!!li.querySelector('[aria-checked=true],.check_answer,.check_answer_dx'));
		const picks = rows.flatMap((li, j) => (checked(li) ? [j + 1] : []));
		const blanks = fields.map((f) => f.value);
		const kind = fields.length
			? 'completion'
			: type === '1' || root.querySelector('input[type=checkbox]')
			? 'multiple'
			: type === '3'
			? 'judgement'
			: 'single';
		const key = JSON.stringify([
			root.id,
			title,
			options,
			kind,
			fields.length,
			Array.from(root.querySelectorAll('img'), (im) => im.src.split('?')[0])
		]);
		if (action?.number === i + 1) {
			if ((globalThis as any).__OCS_AGENT_PAUSED__) throw Error('Paused');
			if ((fields.length && action.picks.length) || (!fields.length && action.blanks?.length))
				throw Error('Answer kind mismatch');
			if (key !== action.key || document.querySelector('.testTit_status_complete')) throw Error('Paper changed');
			if (fields.length) {
				if (action.blanks?.length !== fields.length || root.querySelector('iframe')) throw Error('Unsupported editor');
				fields.forEach((f, k) => {
					f.value = action.blanks![k];
					for (const event of ['input', 'change', 'blur']) f.dispatchEvent(new Event(event, { bubbles: true }));
				});
			} else {
				if (
					!action.picks.length ||
					(kind !== 'multiple' && action.picks.length !== 1) ||
					action.picks.some((n) => !rows[n - 1])
				)
					throw Error('Invalid option positions');
				rows.forEach((li, j) => {
					if (!li.isConnected) throw Error('Options changed');
					const want = action.picks.includes(j + 1);
					if (checked(li) !== want && (want || kind === 'multiple'))
						(li.querySelector<HTMLElement>('a,label,input[type=radio],input[type=checkbox]') || li).click();
				});
			}
		}
		return { number: i + 1, title, kind, options, picks, blanks, key };
	});
	document.querySelectorAll('[data-ocs-image]').forEach((el) => el.removeAttribute('data-ocs-image'));
	images.forEach((im, i) => (im.dataset.ocsImage = String(i + 1)));
	const body = document.body.innerText;
	const score =
		body.match(/最终成绩\s*[:：]?\s*(\d+(?:\.\d+)?)/) ||
		body.match(/(?:最终成绩|本次成绩|本次得分|实际得分)\s*[:：]?\s*(\d+(?:\.\d+)?)\s*分?/);
	const complete =
		!!document.querySelector('.testTit_status_complete') ||
		(!!score && !document.querySelector('input[id^=answertype],input[type=radio],textarea'));
	const total = body.match(/共\s*(\d+)\s*题/);
	return {
		questions,
		complete,
		score: score ? Number(score[1]) : null,
		total: total ? Number(total[1]) : roots.length,
		images: images.length,
		graded: complete
			? roots.map((r, i) => ({
					number: i + 1,
					selected: r.innerText.match(/我的答案\s*[:：]\s*([^\n]+)/)?.[1]?.trim(),
					correct: r.innerText.match(/正确答案\s*[:：]\s*([^\n]+)/)?.[1]?.trim(),
					points: r.innerText.match(/我的答案[\s\S]*?(\d+(?:\.\d+)?)\s*分/)?.[1]
			  }))
			: []
	};
}

type Entry = { number: number; picks: number[]; blanks?: string[] };
function equal(a: unknown, b: unknown) {
	return JSON.stringify(a) === JSON.stringify(b);
}
export class TestSession {
	private id = '';
	private identity = '';
	private expected = new Map<number, Entry>();
	private skipped = new Set<number>();
	private submitting = false;
	private readonly recovery = new Map<
		string,
		{ expected: Map<number, Entry>; skipped: Set<number>; pending: boolean }
	>();
	private remember() {
		if (!this.identity) return;
		this.recovery.set(this.identity, {
			expected: new Map(this.expected),
			skipped: new Set(this.skipped),
			pending: this.submitting
		});
		if (this.recovery.size > 32) this.recovery.delete([...this.recovery.keys()][0]);
	}
	clearSession() {
		this.reset();
		this.recovery.clear();
		this.visited.clear();
	}
	private frame?: Frame;
	private document?: import('playwright-core').ElementHandle;
	private async bind(frame: Frame) {
		if (
			this.frame === frame &&
			(await this.document?.evaluate((el) => el === document.documentElement).catch(() => false))
		)
			return;
		await this.document?.dispose().catch(() => {});
		this.document = (await frame.locator('html').elementHandle({ timeout: 2500 })) ?? undefined;
		this.frame = frame;
		this.reset();
	}
	private busy = false;
	private visited = new Set<string>();
	private scopeKey = '';
	private checkScope(row: { id: string; title: string }) {
		const scope = this.bridge.getControlState().scope;
		const key = JSON.stringify(scope || {});
		if (this.scopeKey !== key) {
			this.visited.clear();
			this.scopeKey = key;
		}
		const label = row.title.match(/^\s*(\d+(?:\.\d+)*)/)?.[1];
		if (scope?.max_major_chapter && (!label || Number(label.split('.')[0]) > scope.max_major_chapter))
			throw Error('Chapter outside scope');
		if (
			scope?.chapter_prefix &&
			label !== scope.chapter_prefix &&
			!label?.startsWith(scope.chapter_prefix + '.') &&
			!row.title.startsWith(scope.chapter_prefix + ' ')
		)
			throw Error('Chapter outside scope');
		if (scope?.max_sections && !this.visited.has(row.id) && this.visited.size >= scope.max_sections)
			throw Error('Section limit reached');
	}
	constructor(private page: () => Promise<Page>, private bridge: OcsBridge) {}
	reset() {
		this.remember();
		this.identity = '';
		this.id = '';
		this.expected.clear();
		this.skipped.clear();
		this.submitting = false;
	}
	private guard() {
		if (this.bridge.getControlState().paused) throw Error('Paused');
	}
	async exclusive<T>(fn: () => Promise<T>) {
		if (this.busy) throw Error('Another paper operation in progress');
		this.busy = true;
		try {
			return await fn();
		} finally {
			this.busy = false;
		}
	}
	async open(id: string) {
		this.guard();
		const page = await this.page();
		const list = await catalog(page);
		const targets = list.filter((c) => c.id === id);
		if (targets.length !== 1) throw Error('Missing or ambiguous chapter');
		this.checkScope(targets[0]);
		this.guard();
		this.reset();
		this.bridge.resetTasks('chapter_change');
		if (!targets[0].active) {
			const link = page
				.locator(
					'#cur' + id + ' .posCatalog_name, #cur' + id + '.posCatalog_name, #cur' + id + ' [onclick^=getTeacherAjax]'
				)
				.first();
			if (await link.count()) {
				this.guard();
				await link.click({ timeout: 5000 });
				await page.locator('#cur' + id + '.posCatalog_active').waitFor({ state: 'attached', timeout: 15000 });
			} else {
				const links = [];
				for (const f of page.frames()) {
					const candidate = f.locator('[data-ocs-catalog="' + id + '"]');
					if (await candidate.count()) links.push(candidate);
				}
				if (links.length !== 1) throw Error('Catalog link not unique');
				this.guard();
				await links[0].click({ timeout: 5000 });
			}
		}
		if (!targets[0].test) {
			this.visited.add(id);
			return { chapter: id };
		}
		const deadline = Date.now() + 65000;
		while (Date.now() < deadline) {
			this.guard();
			const current = await this.page();
			if (!current.url().includes('/mycourse/studentstudy') && current.url().includes('/mycourse/stu')) {
				await current.waitForTimeout(500);
				continue;
			}
			const paper = await this.read().catch(() => null);
			if (paper?.chapter_id === id && (paper.complete || paper.questions.length)) return paper;
			await current.waitForTimeout(500);
		}
		throw Error('Paper not loaded; read again or reset_worker');
	}
	private async locate() {
		const page = await this.page();
		const active = (await catalog(page)).filter((c) => c.active);
		if (active.length !== 1 || !active[0].test) throw Error('Select one chapter test in the study catalog');
		this.checkScope(active[0]);
		const id = active[0].id;
		const frames: Frame[] = [];
		for (const frame of page.frames()) {
			let match = true;
			for (let f: Frame | null = frame; f; f = f.parentFrame()) {
				const p = new URL(f.url() || 'about:blank').searchParams;
				const k = p.get('knowledgeid') || p.get('chapterId');
				if (k && k !== id) match = false;
			}
			if (
				match &&
				(await frame.locator('.TiMu,.testTit_status_complete').count()) &&
				(await frame.locator('body').isVisible())
			)
				frames.push(frame);
		}
		if (frames.length !== 1) throw Error('Paper loading or ambiguous');
		return { frame: frames[0], id, page };
	}

	private async snapshot() {
		const { frame, id, page } = await this.locate();
		await this.bind(frame);
		this.visited.add(id);
		const data = await frame.evaluate(paperDOM, undefined);
		const hash = createHash('sha256')
			.update(JSON.stringify([page.url(), id, frame.url(), data.questions.map((q) => q.key)]))
			.digest('hex');
		if (hash !== this.identity) {
			this.reset();
			this.identity = hash;
			const saved = this.recovery.get(hash);
			if (saved && !data.complete) {
				// Restore intent, never replay writes. Verify against the new DOM below.
				this.expected = new Map(saved.expected);
				this.skipped = new Set(saved.skipped);
				this.submitting = saved.pending;
				this.bridge.log('recovered', id);
			}
			this.id = randomUUID();
			this.bridge.log('paper_loaded', this.id);
		}
		const missing: number[] = [],
			mismatch: number[] = [];
		for (const q of data.questions) {
			const target = this.expected.get(q.number);
			if (!target) missing.push(q.number);
			else if (!equal(q.picks, target.picks) || !equal(q.blanks, target.blanks || [])) mismatch.push(q.number);
		}
		const verified =
			!data.complete &&
			data.questions.length > 0 &&
			data.questions.length === data.total &&
			!missing.length &&
			!mismatch.length &&
			!this.skipped.size;
		return {
			frame,
			data,
			report: {
				paper_id: this.id,
				chapter_id: id,
				total: data.total,
				complete: data.complete,
				score: data.score,
				graded: data.graded,
				verified,
				missing,
				mismatch,
				skipped: [...this.skipped],
				images: data.images,
				submission_pending: this.submitting && !data.complete
			}
		};
	}
	async read() {
		const { data, report } = await this.snapshot();
		return { ...report, questions: data.questions.map(({ key, ...rest }) => rest) };
	}
	async verify() {
		return (await this.snapshot()).report;
	}
	async questionImage(id: string, number: number) {
		const { frame, report, data } = await this.snapshot();
		if (report.paper_id !== id || !data.questions[number - 1]) throw Error('Stale paper or missing question');
		const question = frame.locator('.TiMu').nth(number - 1);
		await question.scrollIntoViewIfNeeded({ timeout: 5000 });
		await frame.waitForFunction(
			(n) =>
				Array.from(document.querySelectorAll('.TiMu')[n]?.querySelectorAll('img') || []).every(
					(img) => img.complete && img.naturalWidth > 0
				),
			number - 1,
			{ timeout: 30000 }
		);
		const picture = await question.screenshot({ timeout: 6000, style: '.TiMu{background:white!important}' });
		if ((await this.verify()).paper_id !== id) throw Error('Stale question');
		return picture.toString('base64');
	}
	async preview(id: string, start: number, count: number) {
		const { frame, report } = await this.snapshot();
		if (id !== this.id) throw Error('Stale paper');
		// The quiz DOM is often available long before the formula CDN has returned pixels.
		await frame
			.waitForFunction(
				({ start, count }) =>
					Array.from(document.querySelectorAll<HTMLImageElement>('img[data-ocs-image]'))
						.filter((im) => Number(im.dataset.ocsImage) >= start && Number(im.dataset.ocsImage) < start + count)
						.every((im) => im.complete),
				{ start, count },
				{ timeout: 30000 }
			)
			.catch(() => {});
		const imgs = await frame.evaluate(
			async ({ start, count }) => {
				const all = Array.from(document.querySelectorAll<HTMLImageElement>('img[data-ocs-image]')).sort(
					(a, b) => Number(a.dataset.ocsImage) - Number(b.dataset.ocsImage)
				);
				return all.slice(start - 1, start - 1 + count).map((im, i) => {
					try {
						if (!im.naturalWidth) return null;
						const scale = Math.min(4, 1200 / im.naturalWidth, 800 / im.naturalHeight);
						const c = document.createElement('canvas');
						c.width = im.naturalWidth * scale + 12;
						c.height = im.naturalHeight * scale + 32;
						const g = c.getContext('2d')!;
						g.fillStyle = 'white';
						g.fillRect(0, 0, c.width, c.height);
						g.fillStyle = 'black';
						g.font = '16px sans-serif';
						g.fillText('#' + (start + i), 4, 18);
						g.drawImage(im, 6, 26, c.width - 12, c.height - 32);
						return c.toDataURL().split(',')[1];
					} catch {
						return null;
					}
				});
			},
			{ start, count }
		);
		const output = [];
		for (const [i, data] of imgs.entries()) {
			let png = data;
			if (!png) {
				const img = frame.locator('[data-ocs-image="' + (start + i) + '"]');
				await img.scrollIntoViewIfNeeded({ timeout: 3000 }).catch(() => {});
				const ready = await frame
					.waitForFunction(
						(n) => {
							const im = document.querySelector<HTMLImageElement>('img[data-ocs-image="' + n + '"]');
							return !!im && im.complete && im.naturalWidth > 0;
						},
						start + i,
						{ timeout: 5000 }
					)
					.catch(() => null);
				const raw = ready ? await img.screenshot({ timeout: 9000 }).catch(() => null) : null;
				if (raw)
					png = await frame
						.evaluate(
							async ({ data, index }) => {
								const im = new Image();
								im.src = 'data:image/png;base64,' + data;
								await im.decode();
								const scale = Math.min(4, 1200 / im.width, 800 / im.height);
								const c = document.createElement('canvas');
								c.width = im.width * scale + 12;
								c.height = im.height * scale + 32;
								const g = c.getContext('2d')!;
								g.fillStyle = 'white';
								g.fillRect(0, 0, c.width, c.height);
								g.fillStyle = 'black';
								g.font = '16px sans-serif';
								g.fillText('#' + index, 4, 18);
								g.drawImage(im, 6, 26, c.width - 12, c.height - 32);
								return c.toDataURL().split(',')[1];
							},
							{ data: raw.toString('base64'), index: start + i }
						)
						.catch(() => raw.toString('base64'));
			}
			output.push({ number: start + i, png });
		}
		if ((await this.verify()).paper_id !== report.paper_id) throw Error('Stale images');
		return output;
	}
	async apply(id: string, entries: Entry[], skip: number[] = []) {
		const initial = await this.snapshot();
		this.guard();
		if (id !== this.id || initial.data.complete || this.submitting) throw Error('Stale or closed paper');
		const numbers = [...skip, ...entries.map((e) => e.number)];
		if (new Set(numbers).size !== numbers.length || numbers.some((n) => !initial.data.questions[n - 1]))
			throw Error('Invalid or duplicate question');
		for (const n of skip) {
			this.expected.delete(n);
			this.skipped.add(n);
			this.bridge.log('review_required', id + '/' + n);
		}
		const failed: number[] = [];
		for (const e of entries) {
			const { frame, data } = await this.snapshot();
			this.guard();
			if (id !== this.id || data.complete) throw Error('Stale or closed paper');
			const q = data.questions[e.number - 1];
			e.picks = [...new Set(e.picks)].sort((a, b) => a - b);
			this.expected.delete(e.number);
			try {
				await frame.evaluate(paperDOM, { ...e, key: q.key });
				this.expected.set(e.number, e);
				this.skipped.delete(e.number);
				await frame.page().waitForTimeout(150);
				const check = await this.verify();
				if (check.paper_id !== id || check.mismatch.includes(e.number)) throw Error('Readback mismatch');
				this.bridge.log('selected', id + '/' + e.number);
			} catch {
				this.expected.delete(e.number);
				failed.push(e.number);
				this.bridge.log('selection_failed', id + '/' + e.number);
			}
		}
		return { ...(await this.verify()), failed };
	}
	async submit(id: string) {
		const { frame, report } = await this.snapshot();
		this.guard();
		if (id !== this.id || !report.verified || this.submitting)
			throw Error('Paper changed, incomplete, unverified or already submitting');

		const button = frame
			.getByRole('button', { name: /^提\s*交(?:作业|试卷)?$/ })
			.or(frame.locator('a[onclick*="btnBlueSubmit"]'));
		await button.click({ trial: true, timeout: 3500 });
		const check = await this.verify();
		this.guard();
		if (check.paper_id !== id || !check.verified) throw Error('Selection changed before submit');
		this.submitting = true;
		this.bridge.log('submit_requested', id);
		await button.click({ timeout: 1500 });
		for (let i = 0; i < 25; i++) {
			await frame.page().waitForTimeout(400);
			this.guard();
			const current = await this.verify().catch(() => null);
			if (current?.chapter_id !== report.chapter_id) continue;
			if (current.complete) {
				this.bridge.log('graded', id);
				return current;
			}
			if (current.paper_id !== id || !current.verified) throw Error('Paper changed before confirmation');
			let confirm = frame.locator('[onclick*="submitCheckTimes"]:visible');
			if ((await confirm.count()) === 0)
				confirm = frame.page().locator('#workpop [onclick*="submitCheckTimes"]:visible');
			if ((await confirm.count()) === 1) {
				this.guard();
				await confirm.click({ timeout: 2000 });
				break;
			}
		}
		return this.result(report.chapter_id);
	}
	async reloadResult() {
		const page = await this.page();
		const before = await this.verify();
		if (!before.complete) throw Error('Refusing to reload an unconfirmed draft');
		await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
		const result = await this.result(before.chapter_id);
		const row = (await catalog(page)).find((r) => r.id === before.chapter_id);
		return {
			...result,
			catalog_completed: row?.completed ?? null,
			confirmed_after_reload: result.complete && row?.completed === true
		};
	}
	async result(chapter?: string) {
		for (let i = 0; i < 90; i++) {
			const r = await this.verify().catch(() => null);
			if (r && !r.complete && !r.submission_pending && !chapter) return r;
			if (r && (!chapter || chapter === r.chapter_id) && r.complete) {
				this.bridge.log('platform_complete', r.chapter_id);
				return r;
			}
			await new Promise((resolve) => setTimeout(resolve, 500));
		}
		return { complete: false, status: 'unconfirmed' };
	}
}
