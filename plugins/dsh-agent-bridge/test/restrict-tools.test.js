import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const binary = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const sdk = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json';

test('installed DSH tools registry mounts the scoped reader while masking all global tools', {
	skip: !existsSync(binary),
}, () => {
	const sourcePath = fileURLToPath(new URL('../lib/restrict-tools.js', import.meta.url));
	const script = `
		const assert = require('node:assert/strict');
		const fs = require('node:fs');
		const native = require('node:module').createRequire(${JSON.stringify(sdk)});
		const { Context, Service } = native('@deepseek-ai/cordis');
		const { ToolsService, defineTool } = native('@deepseek-ai/dsh-tools');
		const { createScope } = native('@deepseek-ai/dsh-scope');
		const root = new Context();
		class Prompt extends Service { constructor(ctx) { super(ctx, 'systemPrompt'); } tools() {} }
		new Prompt(root);
		new ToolsService(root);
		root.tools.register(defineTool({ name: 'global_secret', parameters: {},
			output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
			execute: async () => ({}) }));
		const key = {};
		const scope = createScope(root, key);
		const source = fs.readFileSync(${JSON.stringify(sourcePath)}, 'utf8')
			.replace(/^import .*;\\n/gm, '').replace(/export /g, '');
		const apply = new Function('defineTool', 'readAttachment', source + ';return apply;')(defineTool, async () => ({}));
		apply(scope.ctx);
		assert.ok(root.tools.get('read_message_attachment', key));
		assert.equal(root.tools.get('global_secret', key), undefined);
		assert.equal(root.tools.get('read_message_attachment'), undefined);
		assert.ok(root.tools.get('global_secret'));
		scope.dispose();
	`;
	const result = spawnSync(binary, ['-e', script], {
		env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 10000,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
});
