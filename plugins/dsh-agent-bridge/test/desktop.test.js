import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const app = '/Applications/DeepSeek Harness.app/Contents';
const binary = app + '/MacOS/DeepSeek Harness';

test('Desktop accepts the plugin without exemptions and the bridge handles a persisted session', {
	skip: !existsSync(binary),
}, () => {
	const script = `
		const assert = require('node:assert/strict');
		const { createRequire, registerHooks } = require('node:module');
		const { pathToFileURL } = require('node:url');
		const native = createRequire(${JSON.stringify(app + '/Resources/app.asar/dsh/package.json')});
		const boot = native('@deepseek-ai/dsh-app-boot');
		const pkg = require('./package.json');
		assert.equal(boot.evaluatePluginCompatibility(pkg), undefined);
		for (const version of ['0.3.0-rc.5', '0.4.0-rc.1']) {
			assert.equal(boot.evaluatePluginCompatibility(pkg, {}, version), undefined);
		}
		registerHooks({ resolve(specifier, context, next) {
			if (specifier.startsWith('@deepseek-ai/') && !context.parentURL?.includes('/app.asar/')) {
				return { url: pathToFileURL(native.resolve(specifier)).href, shortCircuit: true };
			}
			return next(specifier, context);
		}});
		assert.equal(require('./lib/index.js').name, pkg.name);
		const { OrchestratorCore } = require('./lib/core.js');
		const ctx = {
			on: () => () => {},
			agents: { get() {} },
			sessions: { get() {} },
			sessionController: {
				list: async (_, signal) => { signal.throwIfAborted(); return { items: [] }; },
			},
			get: name => name === 'sessionQuery' && {
				readSession: async id => {
					if (id !== 'cold') throw Object.assign(new Error('missing'), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' });
					return {
						session: { id, cwd: '/workspace' },
						events: [{ type: 'assistant/message', surfaceOp: 'append', seq: 1,
							data: { turn: 1, message: { content: [{ type: 'text', text: 'Hello' }] } } }],
					};
				},
			},
			workspaceRegistry: {
				list: () => [{ id: 'w', defaultEnvironmentId: 'env', sessionIds: ['cold'] }],
				environments: { mainDirectory: id => id === 'env' && '/workspace' },
			},
		};
		const core = new OrchestratorCore(ctx, {});
		(async () => {
			assert.equal(core.listWorkspaces()[0].path, '/workspace');
			assert.deepEqual(await core.listSessions(), []);
			assert.equal((await core.sessionStatus('cold')).cwd, '/workspace');
			assert.equal(await core.lastAssistantText('cold'), 'Hello');
			assert.equal((await core.page('cold')).sessionId, 'cold');
			assert.equal(await core.sessionMessages('missing'), undefined);
		})().finally(() => core.dispose()).catch(error => { console.error(error); process.exitCode = 1; });
	`;
	const result = spawnSync(binary, ['-e', script], {
		cwd: fileURLToPath(new URL('..', import.meta.url)),
		env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 10000,
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
});
