import assert from 'node:assert/strict';
import { createDefaultQuestionResolver } from '../packages/core/src/core/worker/question.resolver';
async function check(options: string[], answer: string, expected: number) {
	const nodes = options.map((innerText) => ({ innerText })) as HTMLElement[];
	const resolver = createDefaultQuestionResolver({ answerSeparators: ['#'] } as any);
	let index = -1;
	const r = await resolver.single(
		[{ name: 'test', homepage: '', results: [{ answer, question: 'Q' }] }],
		nodes,
		(_type, _text, el) => {
			index = nodes.indexOf(el);
		}
	);
	assert.equal(index, expected);
	assert.equal(r.finish, expected >= 0);
}
async function run() {
	await check(['', '', '', ''], 'C', 2);
	await check(['B', 'A', 'C'], 'A', 1);
	await check(['A', 'A'], 'A', -1);
	await check(['', ''], 'Z', -1);
	await check(['', ''], 'unknown', -1);
	console.log('5 agent resolver cases passed');
}
run().catch((e) => {
	console.error(e);
	process.exitCode = 1;
});
