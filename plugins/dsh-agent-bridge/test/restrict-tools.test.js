import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const binary = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const sdk = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json';

test('installed DSH exposes only the attachment and history readers on bridge sessions, including after late registrations', {
	skip: !existsSync(binary),
}, () => {
	const socketModule = fileURLToPath(new URL('../lib/scoped-socket.js', import.meta.url));
	const sourcePath = fileURLToPath(new URL('../lib/restrict-tools.js', import.meta.url));
	const script = `
		const assert = require('node:assert/strict');
		const fs = require('node:fs');
		const native = require('node:module').createRequire(${JSON.stringify(sdk)});
		const { Context, Service } = native('@deepseek-ai/cordis');
		const { ToolsService, defineTool } = native('@deepseek-ai/dsh-tools');
		const { createScope, scopeTarget } = native('@deepseek-ai/dsh-scope');
		const root = new Context();
		class Prompt extends Service { constructor(ctx) { super(ctx, 'systemPrompt'); } tools() {} }
		new Prompt(root);
		new ToolsService(root);
		// DSH 0.3 composes the registry separately from ToolsService.
		if (typeof root.tools.setRoot === 'function') native('@deepseek-ai/dsh-tool-registry-native').apply(root);
		root.tools.register(defineTool({ name: 'global_secret', parameters: {},
			output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
			execute: async () => ({}) }));
		const key = {};
		const scope = createScope(root, key);
		const { bridgePreset } = require(${JSON.stringify(socketModule)});
		const preset = bridgePreset(root, 'test-bridge');
		for (const { name, config } of preset.plugins) {
			if (name === '@deepseek-ai/dsh-tool-registry-native') native(name).apply(scope.ctx, config);
		}
		const source = fs.readFileSync(${JSON.stringify(sourcePath)}, 'utf8')
			.replace(/^import .*;\\n/gm, '').replace(/export /g, '');
		const apply = new Function('defineTool', 'readAttachment', 'readHistory', source + ';return apply;')(defineTool, async () => ({}), async () => ({}));
		apply(scope.ctx);
		(async () => {
			const agent = { id: 'fixture-agent' };
			const child = createScope(root, agent, { parent: key });
			agent.ctx = child.ctx;
			await root.serial(scopeTarget(agent, agent), 'agent/created', { agent });
			// DSH 0.3 can add tools directly to an Agent after the preset has mounted.
			if (typeof root.tools.setRoot === 'function') {
				child.ctx.tools.register(defineTool({ name: 'late_agent_tool', parameters: {},
					output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
					execute: async () => ({}) }));
				assert.equal(root.tools.get('late_agent_tool', agent), undefined);
				assert.deepEqual(root.tools.getAll(agent).map(tool => tool.name), ['read_message_attachment', 'read_conversation_history']);
			}
			assert.ok(root.tools.get('read_message_attachment', agent));
			assert.equal(root.tools.get('global_secret', agent), undefined);
			assert.equal(root.tools.get('read_message_attachment'), undefined);
			assert.ok(root.tools.get('global_secret'));
			const other = { id: 'other-bot-agent' };
			const unrelated = createScope(root, other);
			other.ctx = unrelated.ctx;
			await root.serial(scopeTarget(other, other), 'agent/created', { agent: other });
			assert.equal(root.tools.get('read_message_attachment', other), undefined);
			assert.equal(root.tools.get('read_conversation_history', other), undefined);
			assert.equal(root.tools.get('read_conversation_history'), undefined);
			await unrelated.dispose();
			await child.dispose();
			await scope.dispose();
		})().catch(error => { console.error(error); process.exitCode = 1; });
	`;
	const result = spawnSync(binary, ['-e', script], {
		env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 10000,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
});
