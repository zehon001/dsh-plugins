import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const binary = '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const sdk = '/Applications/DeepSeek Harness.app/Contents/Resources/app.asar/dsh/package.json';

test('installed DSH snapshots only the claimed prompt readers, including after late registrations', {
	skip: !existsSync(binary),
}, () => {
	const turns = fileURLToPath(new URL('../lib/turn-readers.js', import.meta.url));
	const socketModule = fileURLToPath(new URL('../lib/scoped-socket.js', import.meta.url));
	const sourcePath = fileURLToPath(new URL('../lib/restrict-tools.js', import.meta.url));
	const script = `
		const assert = require('node:assert/strict');
		const { registerHooks } = require('node:module');
		const { pathToFileURL } = require('node:url');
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
		registerHooks({ resolve(specifier, context, next) {
			if (specifier.startsWith('@deepseek-ai/') && !context.parentURL?.includes('/app.asar/')) {
				return { url: pathToFileURL(native.resolve(specifier)).href, shortCircuit: true };
			}
			return next(specifier, context);
		}});
		const { stageReaders, endReaders } = require(${JSON.stringify(turns)});
		const { ToolStep } = native('@deepseek-ai/dsh-tools/pipeline');
		const { agentEvents } = native('@deepseek-ai/dsh-agent');
		const { apply } = require(${JSON.stringify(sourcePath)});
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
				assert.deepEqual(root.tools.getAll(agent), []);
			}
			const snapshot = () => ToolStep.capture(root.tools, agent).declarations.map(tool => tool.name);
			const dispatch = agentEvents(root, agent);
			const claim = rpcId => dispatch.emit('agent/inbox/claimed', { message: { source: { kind: 'user', rpcId } }, turn: 1 });
			assert.deepEqual(snapshot(), []);
			const stage = requestId => stageReaders({ sessionId: agent.id, requestId, history: true, content: [] });
			stage('first');
			claim('unrelated');
			assert.deepEqual(snapshot(), []);
			claim('first');
			assert.deepEqual(snapshot(), ['read_conversation_history']);
			assert.ok(root.tools.get('read_conversation_history', agent));
			assert.equal(root.tools.get('read_message_attachment', agent), undefined);
			stage('queued');
			endReaders(agent.id);
			assert.deepEqual(snapshot(), []);
			claim('queued');
			assert.deepEqual(snapshot(), ['read_conversation_history']);
			claim('plain');
			assert.deepEqual(snapshot(), []);
			stage('rejected')();
			claim('rejected');
			assert.deepEqual(snapshot(), []);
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
