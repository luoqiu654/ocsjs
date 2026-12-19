import test from 'node:test';
import assert from 'node:assert/strict';
import { OcsBridge } from '../dist/bridge.js';
import { TestSession, catalog } from '../dist/exam.js';
import { chromium } from 'playwright-core';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fileURLToPath } from 'node:url';

test('stdio capabilities and idle status', async (t) => {
	const client = new Client({ name: 'regression', version: '1' });
	await client.connect(
		new StdioClientTransport({
			command: process.execPath,
			args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))]
		})
	);
	t.after(() => client.close());
	assert.equal(client.getServerVersion().version, '1.2.0');
	const names = (await client.listTools()).tools.map((x) => x.name);
	for (const name of [
		'open_chapter',
		'get_test_questions',
		'get_test_images',
		'set_test_answers',
		'verify_answers',
		'submit_test',
		'get_test_result',
		'skip_question',
		'reset_worker',
		'cancel_question'
	])
		assert.ok(names.includes(name));
	const status = await client.callTool({ name: 'get_session_status', arguments: {} });
	assert.equal(JSON.parse(status.content[0].text).userscript_ready, false);
});
test('leases, pause, chapter binding, cancellation and stale heartbeat', async (t) => {
	const b = new OcsBridge({ port: 0, leaseTtlMs: 90 });
	await b.start();
	t.after(() => b.stop());
	const post = (path, body) =>
		fetch(b.getStats().url + '/api/' + path, {
			method: 'POST',
			headers: { 'X-OCS-Agent-Token': b.authToken, 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
	const link = 'https://mooc1.chaoxing.com/mycourse/studentstudy?courseId=2&clazzid=3&chapterId=';
	b.navigate(link + '4');
	await post('heartbeat', { page_url: link + '4' });
	assert.equal(b.getHeartbeat().received, true);
	const enqueue = () =>
		post('tasks', { title: 'Q', page_url: 'https://mooc1.chaoxing.com/cards?courseid=2&clazzid=3&knowledgeid=4' });
	assert.equal((await enqueue()).status, 200);
	const a = await b.waitForQuestion(1);
	await new Promise((r) => setTimeout(r, 110));
	const next = await b.waitForQuestion(1);
	assert.notEqual(a.claim_token, next.claim_token);
	assert.throws(() => b.submitAnswer(a.task_id, 'A', '', a.claim_token));
	b.setControlState({ paused: true });
	assert.throws(() => b.submitAnswer(next.task_id, 'A', '', next.claim_token));
	assert.equal((await enqueue()).status, 409);
	b.setControlState({ paused: false });
	await enqueue();
	b.navigate(link + '5');
	assert.equal(b.getStats().pending, 0);
	assert.equal((await enqueue()).status, 409);
	await post('heartbeat', { page_url: link + '4' });
	assert.equal(b.getHeartbeat().received, false);
});
test('Chromium nested quiz, images, skip, pause, selection drift, grading and duplicate submit', async (t) => {
	const browser = await chromium.launch({ headless: true, channel: 'chromium' });
	t.after(() => browser.close());
	const page = await browser.newPage();
	await page.setContent(
		'<div id="cur17" class="posCatalog_active"><span class="posCatalog_name">5.4 第五章章节测试2</span><i class="icon_Completed"></i></div><iframe></iframe>'
	);
	const frame = page.frames()[1];
	const b = new OcsBridge();
	const s = new TestSession(async () => page, b);
	const row = (type, text) =>
		'<li><label><input name="g" type="' + type + '"><span class="after">' + text + '</span></label></li>';
	await frame.setContent(
		'<div>满分: 100 共3题</div><div class="TiMu"><div class="Zy_TItle">Q<img src="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'20\' height=\'20\'/%3E"></div><ul>' +
			row('radio', '') +
			row('radio', '') +
			'</ul></div><div class="TiMu"><div class="Zy_TItle">Multiple</div><ul>' +
			row('checkbox', 'B') +
			row('checkbox', 'A') +
			'</ul></div><div class="TiMu"><textarea></textarea></div><button onclick="this.hidden=true;document.querySelector(\'#ok\').hidden=false">提交</button><button hidden id="ok" onclick="submitCheckTimes()">确认</button><script>function submitCheckTimes(){document.body.innerHTML="<div class=testTit_status_complete>最终成绩96.6分</div>"}</script>'
	);
	assert.equal((await catalog(page))[0].completed, true);
	const paper = await s.read(),
		id = paper.paper_id;
	assert.equal(paper.score, null);
	assert.equal(paper.questions[0].title, 'Q[图片1]');
	assert.ok((await s.preview(id, 1, 1))[0].png);
	await s.apply(
		id,
		[
			{ number: 1, picks: [2] },
			{ number: 2, picks: [1, 2] }
		],
		[3]
	);
	await assert.rejects(s.submit(id));
	b.setControlState({ paused: true });
	await assert.rejects(s.apply(id, [{ number: 3, picks: [], blanks: ['42'] }]));
	b.setControlState({ paused: false });
	assert.equal((await s.apply(id, [{ number: 3, picks: [], blanks: ['42'] }])).verified, true);
	await frame.locator('input').first().check();
	assert.deepEqual((await s.verify()).mismatch, [1]);
	await assert.rejects(s.submit(id));
	await s.apply(id, [{ number: 1, picks: [2] }]);
	assert.equal((await s.submit(id)).score, 96.6);
	await assert.rejects(s.submit(id));
});

test('slow chapter navigation, ARIA-only options, rejected clicks and changed question order', async (t) => {
	const browser = await chromium.launch({ headless: true, channel: 'chromium' });
	t.after(() => browser.close());
	const page = await browser.newPage();
	await page.setContent(
		'<div id="cur19"><span class="posCatalog_name" onclick="this.parentElement.className=\'posCatalog_active\'">6.5 第六章章节测试2</span></div><iframe></iframe>'
	);
	const f = page.frames()[1];
	const b = new OcsBridge(),
		s = new TestSession(async () => page, b);
	b.setControlState({ scope: { max_major_chapter: 5 } });
	await assert.rejects(s.open('19'), /outside scope/);
	b.setControlState({ scope: { max_major_chapter: 6 } });
	const ready = s.open('19');
	await page.waitForTimeout(200);
	await f.setContent(
		'<div class="TiMu"><div class="Zy_TItle">Question</div><ul><li aria-checked="false">ignored</li><li aria-checked="false" onclick="this.setAttribute(\'aria-checked\',\'true\')">right</li></ul></div>'
	);
	let { paper_id: id } = await ready;
	assert.deepEqual((await s.apply(id, [{ number: 1, picks: [1] }])).failed, [1]);
	assert.equal((await s.apply(id, [{ number: 1, picks: [2] }])).verified, true);
	s.reset();
	const resumed = await s.read();
	assert.notEqual(resumed.paper_id, id);
	assert.equal(resumed.verified, true);
	await assert.rejects(s.submit(id));
	id = resumed.paper_id;
	await f
		.locator('li')
		.first()
		.evaluate((e) => (e.textContent = 'changed'));
	await assert.rejects(s.apply(id, [{ number: 1, picks: [1] }]), /Stale/);
	assert.equal((await s.verify()).verified, false);
	await assert.rejects(s.reloadResult(), /unconfirmed/);
});

test('native MCP launch and stable completed result after reload', async (t) => {
	const { createServer } = await import('node:http');
	const { randomUUID } = await import('node:crypto');
	const { rmSync } = await import('node:fs');
	const { sanitizeProfileName } = await import('../dist/config.js');
	const profile = 'regression-' + randomUUID();
	const dir = sanitizeProfileName(profile).userDataDir;
	const server = createServer((req, res) => {
		res.setHeader('Content-Type', 'text/html; charset=utf-8');
		res.end(
			'<div id="cur20" class="posCatalog_active"><span class="posCatalog_name">2.7 第二章章节测试1</span><i class="icon_Completed"></i></div><div class="testTit_status_complete">本次成绩 93.2 分</div>'
		);
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	const client = new Client({ name: 'native', version: '1' });
	const transport = new StdioClientTransport({
		command: process.execPath,
		args: [fileURLToPath(new URL('../dist/index.js', import.meta.url))],
		env: { ...process.env, OCS_TEST_HEADLESS: '1', OCS_AGENT_PORT: '0' }
	});
	await client.connect(transport);
	const call = async (name, args = {}) => {
		const r = await client.callTool({ name, arguments: args });
		assert.ok(!r.isError, r.content[0].text);
		return JSON.parse(r.content[0].text);
	};
	t.after(async () => {
		try {
			await call('close_browser');
		} finally {
			await client.close();
			server.close();
			if (dir.endsWith(profile)) rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
		}
	});
	const launch = await call('launch_browser', { mode: 'tests', profile });
	assert.equal(launch.extension_loaded, false);
	await call('open_course', { url: 'http://127.0.0.1:' + server.address().port + '/' });
	const list = await call('list_chapter_tests');
	assert.equal(list[0].id, '20');
	const r = await call('get_test_result', { reload: true });
	assert.equal(r.confirmed_after_reload, true);
	assert.equal(r.score, 93.2);
});

test('graded view reads image-only choices and multiline feedback without confusing full marks with score', async (t) => {
	const browser = await chromium.launch({ headless: true, channel: 'chromium' });
	t.after(() => browser.close());
	const page = await browser.newPage();
	await page.setContent(
		'<div id="cur17" class="posCatalog_active"><span class="posCatalog_name">5.4 第五章章节测试2</span></div><div id="cur18"><span class="posCatalog_name">9.4 练习与测试</span></div><div class="testTit_status_complete">满分100 本次成绩80分 最终成绩93.2分</div><div class="TiMu"><div class="Zy_TItle">Q</div><ul class="Zy_ulTop"><li><i>A、</i><a class="fl">4</a></li><li><i>B、</i><a class="fl"><img src="data:image/svg+xml,%3Csvg xmlns=\'http://www.w3.org/2000/svg\' width=\'20\' height=\'20\'/%3E"></a></li></ul>我的答案：<br>A<br>0分<br>正确答案：<br>B<br></div>'
	);
	assert.equal((await catalog(page)).filter((c) => c.test).length, 1);
	const s = new TestSession(async () => page, new OcsBridge());
	const r = await s.read();
	assert.deepEqual(r.questions[0].options, ['4', '[图片1]']);
	assert.equal(r.graded[0].selected, 'A');
	assert.equal(r.graded[0].correct, 'B');
	assert.equal(r.score, 93.2);
	await assert.rejects(s.apply(r.paper_id, [{ number: 1, picks: [2] }]));
});
