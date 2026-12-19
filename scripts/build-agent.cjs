// Use local locked tooling only. No package manager, implicit install or global PATH changes.
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const root = path.resolve(__dirname, '..');
function run(...args) {
	const child = spawnSync(process.execPath, args, { cwd: root, stdio: 'inherit' });
	if (child.error) throw child.error;
	if (child.status !== 0) process.exit(child.status ?? 1);
}
run('packages/mcp-host/node_modules/typescript/bin/tsc', '-p', 'packages/mcp-host', '--noEmitOnError');
run('--import', 'tsx', 'tests/agent-resolver.test.ts');
run('--test', 'packages/mcp-host/test/agent.test.mjs');
run('node_modules/gulp/bin/gulp.js', '-f', 'scripts/build-core.js');
