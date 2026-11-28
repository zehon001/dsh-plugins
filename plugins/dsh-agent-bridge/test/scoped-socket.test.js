import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readCapabilityCatalog } from '../lib/catalog.js';
import { startScopedServer } from '../lib/scoped-socket.js';

const defaultModel = { provider: 'desktop', model: 'flash', reasoningEffort: 'high' };
const catalog = {
	default: defaultModel,
	routableProviders: ['desktop'],
	groups: [{ id: 'desktop', name: 'Desktop', models: [
		{ id: 'flash', name: 'Flash', reasoning: { efforts: [{ id: 'high' }] } },
		{ id: 'pro', name: 'Pro' },
	] }, { id: 'offline', models: [{ id: 'hidden' }] }],
};

test('the REST catalog uses native models and the native default', async () => {
	const result = await readCapabilityCatalog({ modelCatalog: async () => catalog });
	assert.deepEqual(result.models.map(({ id, name }) => [id, name]), [['flash', 'Flash'], ['pro', 'Pro']]);
	assert.deepEqual(result.reasoningLevels, ['high']);
	assert.equal(result.defaults.model, 'flash');
	assert.equal(result.defaults.reasoning, 'high');
});

test('the scoped socket selects native models for only its read-only sessions', {
	skip: typeof process.getuid !== 'function',
}, async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-scope-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const socketPath = join(root, 'dsh.sock');
	const workspaceRoot = join(root, 'projects');
	const path = join(workspaceRoot, 'example');
	await mkdir(workspaceRoot, { mode: 0o700 });
	await mkdir(path, { mode: 0o700 });
	const workspace = { id: 'example', path, sessionIds: [] };
	const created = new Map();
	let prompts = 0;
	const ctx = {
		agentPresets: { register: async () => async () => {} },
		agentDefaultModel: { currentSelection: () => defaultModel },
		permissionPresets: {
			resolve: () => ({ sandbox: 'read-only', approval: 'ask' }),
			set: (session, value) => { session.permission = value; },
		},
		workspaceRegistry: {
			list: () => [workspace],
			get: (id) => id === workspace.id ? workspace : undefined,
		},
		workspaceController: { create: async ({ path }) => ({ workspace: { path } }) },
		agents: { get: (id) => created.get(id) },
		sessionController: {
			create: async ({ sessionId, agentPreset }) => {
				let selection = defaultModel;
				created.set(sessionId, {
					session: { agentPreset },
					model: {
						select: (value) => { selection = value; },
						current: () => selection,
					},
				});
				workspace.sessionIds.push(sessionId);
				return { sessionId, agentPreset };
			},
			projections: async ({ sessionId }) => ({ kind: 'sequenced', values: {
				workingDirectory: path,
				agentPreset: created.get(sessionId).session.agentPreset,
				permissions: { currentValue: created.get(sessionId).session.permission },
			} }),
			modelCatalog: async () => catalog,
			resolveAgent: async (id) => ({ agent: created.get(id) }),
			prompt: async () => { prompts++; return { accepted: true }; },
		},
	};
	const handler = await startScopedServer(ctx, {
		socketPath, workspaceRoot, preset: 'bridge-test', sessionPrefix: 'session-bridge-',
	});
	try {
		const rpc = (method, args) => new Promise((resolve, reject) => {
			const call = request({ socketPath, method: 'POST', path: `/api/${method}` }, (res) => {
				let body = '';
				res.on('data', (chunk) => { body += chunk; });
				res.on('end', () => resolve(JSON.parse(body).result));
			});
			call.on('error', reject);
			call.end(JSON.stringify({ payload: { args: { request: args } } }));
		});
		const sessionId = 'session-bridge-preview-a217bac5-f7ee-4c3e-a0aa-94bd110daf14';
		const session = { sessionId, workspaceId: workspace.id };
		const selectPro = { ...session, followDefault: false, selection: { provider: 'desktop', model: 'pro' } };
		assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
		assert.equal((await rpc('workspace/create', { path: root })).error.code, 'bridge/workspace-scope');
		assert.equal((await rpc('session/create', session)).ok, true);
		assert.equal(created.get(sessionId).session.permission, 'read-only');
		assert.equal((await rpc('session/selectModel', { ...selectPro, workspaceId: 'other' })).error.code, 'bridge/session-scope');
		assert.equal((await rpc('session/selectModel', { ...selectPro, followDefault: true })).error.code, 'bridge/default-model-changed');
		const content = [{ type: 'text', text: 'Fixture prompt' }];
		const prompt = { ...selectPro, requestId: 'test', content };
		assert.equal((await rpc('session/prompt', { ...prompt, selection: { provider: 'offline', model: 'hidden' } })).error.code, 'bridge/model-unavailable');
		assert.equal(prompts, 0);
		assert.equal((await rpc('session/selectModel', selectPro)).value.selected.model, 'pro');
		assert.equal((await rpc('session/prompt', prompt)).value.accepted, true);
		assert.equal(prompts, 1);
		assert.equal(ctx.agentDefaultModel.currentSelection().model, 'flash');
	} finally {
		await handler.close();
	}
});
