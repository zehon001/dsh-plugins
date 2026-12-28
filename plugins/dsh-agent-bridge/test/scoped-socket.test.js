import { claimReaders, endReaders, installReaders } from '../lib/turn-readers.js';
import { readHistory } from '../lib/history.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readCapabilityCatalog } from '../lib/catalog.js';
import { startScopedServer } from '../lib/scoped-socket.js';
import { readAttachment } from '../lib/attachment-inputs.js';

const defaultModel = { provider: 'desktop', model: 'flash', reasoningEffort: 'high' };
const catalog = {
	default: defaultModel,
	routableProviders: ['desktop'],
	groups: [{ id: 'desktop', name: 'Desktop', models: [
		{ id: 'flash', name: 'Flash', reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] } },
		{ id: 'pro', name: 'Pro' },
	] }, { id: 'offline', models: [{ id: 'hidden' }] }],
};

test('the REST catalog uses native models and the native default', async () => {
	const result = await readCapabilityCatalog({ sessionController: { modelCatalog: async () => catalog } });
	assert.deepEqual(result.models.map(({ id, name }) => [id, name]), [['flash', 'Flash'], ['pro', 'Pro']]);
	assert.deepEqual(result.reasoningLevels, ['high', 'low']);
	assert.equal(result.defaults.model, 'flash');
	assert.equal(result.defaults.reasoning, 'high');
});

test('DSH 0.3 reads the models service for REST and never hides a live catalog error', async () => {
	const models = { catalog: async () => catalog };
	const ctx = {
		get: name => name === 'modelController' ? models : undefined,
		sessionController: { modelCatalog: () => assert.fail('stale catalog') },
	};
	const result = await readCapabilityCatalog(ctx);
	assert.deepEqual(result.models.map(model => model.id), ['flash', 'pro']);
	assert.equal(result.defaults.reasoning, 'high');
	models.catalog = async () => { throw new Error('catalog offline'); };
	await assert.rejects(readCapabilityCatalog(ctx), /catalog offline/);
});

test('the scoped socket sets native model, reasoning, and permissions for registered workspaces', {
	skip: typeof process.getuid !== 'function',
}, async (t) => {
	const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-scope-')));
	t.after(() => rm(root, { recursive: true, force: true }));
	const socketPath = join(root, 'dsh.sock');
	const workspaceRoot = join(root, 'projects');
	const path = join(root, 'example');
	await mkdir(workspaceRoot, { mode: 0o700 });
	await mkdir(path, { mode: 0o700 });
	const workspace = { id: 'example', path, sessionIds: [] };
	const created = new Map();
	let prompts = 0;
	const ctx = {
		agentPresets: { register: async () => async () => {} },
		agentDefaultModel: { currentSelection: () => defaultModel },
		permissionPresets: {
			catalog: () => ({
				defaultOptions: [{ value: 'read-only' }, { value: 'workspace-write' }],
				defaultPreset: 'workspace-write',
			}),
			resolve: (permission) => ({ sandbox: permission, approval: 'ask' }),
			set: (session, value) => { session.permission = value; },
		},
		workspaceRegistry: {
			archivedSessionIds: [],
			list: () => [workspace],
			get: (id) => id === workspace.id ? workspace : undefined,
			archiveSession: async (sessionId) => {
				ctx.workspaceRegistry.archivedSessionIds.push(sessionId);
			},
		},
		workspaceController: { create: async ({ path }) => ({ workspace: { path } }) },
		agents: { get: (id) => created.get(id) },
		sessionController: {
			create: async ({ sessionId, agentPreset }) => {
				let selection = defaultModel;
				created.set(sessionId, {
					id: sessionId,
					ctx: { tools: { include: registry => { created.get(sessionId).registry = registry; } },
						fs: { processPathFromHostPath: path => path } },
					session: { agentPreset },
					model: {
						select: (value) => { selection = value; },
						current: () => selection,
					},
				});
				installReaders(created.get(sessionId), { name: 'read_message_attachment' }, { name: 'read_conversation_history' });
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
			prompt: async ({ sessionId, requestId }) => {
				prompts++;
				claimReaders({ agent: created.get(sessionId), message: { source: { kind: 'user', rpcId: requestId } } });
				return { accepted: true };
			},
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
		assert.deepEqual((await rpc('session/modelCatalog')).value, catalog);
		// DSH 0.3 moved discovery out of the session controller. Use only the new API below.
		delete ctx.sessionController.modelCatalog;
		assert.equal((await rpc('session/modelCatalog')).error.code, 'bridge/model-unavailable');
		const models = { catalog: async () => catalog };
		ctx.get = name => name === 'modelController' ? models : ctx[name];
		assert.deepEqual((await rpc('session/modelCatalog')).value, catalog);
		const sessionId = 'session-bridge-preview-a217bac5-f7ee-4c3e-a0aa-94bd110daf14';
		const readers = () => created.get(sessionId).registry.getAll(created.get(sessionId)).map(t => t.name);
		const session = { sessionId, workspaceId: workspace.id };
		const selectPro = { ...session, followDefault: false, selection: { provider: 'desktop', model: 'pro' } };
		assert.equal((await stat(socketPath)).mode & 0o777, 0o600);
		assert.equal((await rpc('workspace/create', { path: root })).error.code, 'bridge/workspace-scope');
		assert.equal((await rpc('workspace/create', { path })).error.code, 'bridge/workspace-scope');
		const grants = join(workspaceRoot, '.targets');
		await mkdir(grants, { mode: 0o700 });
		await symlink(path, join(grants, createHash('sha256').update(path).digest('hex')));
		assert.equal((await rpc('workspace/create', { path })).value.workspace.path, path);
		assert.equal((await rpc('permissionPresets/catalog')).value.defaultPreset, 'workspace-write');
		// In DSH 0.4 the registry owns an environment, not a path on the entity.
		delete workspace.path;
		workspace.defaultEnvironmentId = 'env';
		const resources = [{ kind: 'dir', path }];
		ctx.workspaceRegistry.environments = {
			mainDirectory: id => id === 'env' && resources[0].path,
			require: id => { assert.equal(id, 'env'); return { resources }; },
		};
		assert.equal((await rpc('session/create', session)).ok, true);
		assert.equal(created.get(sessionId).session.permission, 'read-only');
		assert.equal((await rpc('session/projections', session)).ok, true);
		resources.push({ kind: 'dir', path: root });
		assert.equal((await rpc('session/projections', session)).error.code, 'bridge/workspace-scope');
		resources.pop();
		workspace.path = path;
		resources[0].path = root;
		assert.equal((await rpc('session/projections', session)).error.code, 'bridge/workspace-scope');
		resources[0].path = path;
		delete workspace.path;
		assert.equal((await rpc('session/selectModel', { ...selectPro, workspaceId: 'other' })).error.code, 'bridge/session-scope');
		assert.equal((await rpc('session/selectModel', { ...selectPro, followDefault: true })).error.code, 'bridge/default-model-changed');
		const content = [{ type: 'text', text: 'Fixture prompt' }];
		const prompt = { ...selectPro, requestId: 'test', content };
		assert.equal((await rpc('session/prompt', { ...prompt, selection: { provider: 'offline', model: 'hidden' } })).error.code, 'bridge/model-unavailable');
		assert.equal(prompts, 0);
		assert.equal((await rpc('session/selectModel', selectPro)).value.selected.model, 'pro');
		assert.equal((await rpc('session/prompt', prompt)).value.accepted, true);
		assert.equal(prompts, 1);
		assert.deepEqual(readers(), []);
		assert.equal((await rpc('permissionPresets/catalog')).value.historyReader, 1);
		const exec = { agent: created.get(sessionId), callId: 'a' };
		await assert.rejects(readHistory({}, exec), { code: 'bridge/history-scope' });
		ctx.sessionController.events = async () => ({ records: [] });
		assert.equal((await rpc('session/prompt', { ...prompt, history: true, requestId: 'scope-a' })).value.accepted, true);
		await assert.rejects(readHistory({ sessionId }, exec), { code: 'bridge/history-scope' });
		await assert.rejects(readHistory({}, { ...exec, agent: { id: 'other' } }), { code: 'bridge/history-scope' });
		assert.deepEqual(readers(), ['read_conversation_history']);
		const answer = readHistory({ query: '目标' }, exec);
		const poll = requestId => rpc('session/events', { address: { sessionId }, requestId });
		assert.deepEqual((await poll('other')).value.historyRequests, []);
		assert.deepEqual((await poll('scope-a')).value.historyRequests, [{ callId: 'a', query: '目标', cursor: '' }]);
		const reply = { ...session, requestId: 'scope-a', callId: 'a', response: { messages: ['合成内容'] } };
		assert.equal((await rpc('session/historyResult', { ...reply, workspaceId: 'bad' })).ok, false);
		assert.equal((await rpc('session/historyResult', { ...reply, requestId: 'other' })).value.delivered, false);
		assert.equal((await rpc('session/historyResult', reply)).value.delivered, true);
		assert.deepEqual(await answer, reply.response);
		assert.equal((await rpc('session/historyResult', reply)).value.delivered, false);
		const revoked = assert.rejects(readHistory({}, exec), { code: 'bridge/history-scope' });
		await rpc('session/prompt', prompt);
		await revoked;
		await assert.rejects(readHistory({}, exec), { code: 'bridge/history-scope' });
		const unsupported = (await rpc('session/attachmentCapabilities', session)).value;
		assert.equal(unsupported.version, 1);
		assert.equal(unsupported.native_files, false);
		assert.equal(unsupported.native_handle_paths, false);
		assert.equal(unsupported.scoped_attachment_read, true);
		let uploads = 0;
		ctx.attachments = { fileHostPath: ref => '/native/attachments/' + ref.attachmentId + '/' + ref.name };
		ctx.fileUploads = { upload: async (agent, { data, name }) => {
			assert.equal(agent, created.get(sessionId));
			uploads++;
			const bytes = Buffer.from(data, 'base64');
			return { receiptId: randomUUID(), file: { attachmentId: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
				name, bytes: bytes.length } };
		} };
		assert.equal((await rpc('session/attachmentCapabilities', session)).value.native_files, true);
		assert.equal((await rpc('session/attachmentCapabilities', session)).value.native_handle_paths, true);
		const attachments = ctx.attachments;
		const services = { attachments, modelController: models };
		ctx.get = name => services[name];
		Object.defineProperty(ctx, 'attachments', { get() { throw new Error('undeclared attachment provider'); } });
		const scopedFs = created.get(sessionId).ctx.fs;
		created.get(sessionId).ctx.get = name => name === 'fs' ? scopedFs : undefined;
		Object.defineProperty(created.get(sessionId).ctx, 'fs', { get() { throw new Error('undeclared filesystem provider'); } });
		assert.equal((await rpc('session/attachmentCapabilities', session)).value.native_handle_paths, true);
		assert.equal((await rpc('session/attachmentCapabilities', { ...session, workspaceId: 'foreign' })).error.code, 'bridge/session-scope');
		const messageId = randomUUID(), attachmentId = randomUUID();
		const file = `input/${messageId}/${attachmentId}.txt`;
		await mkdir(join(path, 'input', messageId), { recursive: true, mode: 0o700 });
		await writeFile(join(path, file), 'native hidden nonce', { mode: 0o400 });
		const prepare = { ...session, requestId: 'attachment-request', messageId, files: [
			{ attachmentId, name: 'input.txt', mimeType: 'text/plain', bytes: 19,
				sha256: createHash('sha256').update('native hidden nonce').digest('hex'), path: file },
		] };
		const result = await rpc('session/prepareAttachments', prepare);
		assert.equal(result.ok, true, JSON.stringify(result));
		assert.deepEqual(await rpc('session/prepareAttachments', prepare), result);
		assert.equal(uploads, 1);
		assert.deepEqual(readers(), []);
		const withFiles = { ...selectPro, requestId: prepare.requestId, content: [
			...content, { type: 'file', receiptId: result.value.files[0].receiptId },
		] };
		assert.equal((await rpc('session/prompt', { ...withFiles, requestId: 'foreign' })).error.code, 'bridge/attachment-scope');
		assert.equal((await rpc('session/prompt', withFiles)).value.accepted, true);
		assert.deepEqual(readers(), ['read_message_attachment']);
		const read = () => readAttachment({ attachment_id: attachmentId }, {
			agent: created.get(sessionId), signal: new AbortController().signal,
		});
		assert.equal((await read()).lines[0].text, 'native hidden nonce');
		assert.equal((await readAttachment({ path: result.value.files[0].nativePath }, {
			agent: created.get(sessionId), signal: new AbortController().signal,
		})).lines[0].text, 'native hidden nonce');
		endReaders(sessionId);
		assert.deepEqual(readers(), []);
		await assert.rejects(read(), { code: 'bridge/attachment-scope' });
		assert.equal((await rpc('session/releaseAttachments', { ...session, requestId: prepare.requestId })).value.released, true);
		await assert.rejects(read(), { code: 'bridge/attachment-scope' });
		const writable = { ...session, permission: 'workspace-write' };
		assert.equal((await rpc('session/permission', writable)).value.values.permissions.currentValue, 'workspace-write');
		const followDefaultModel = {
			...writable,
			selection: { provider: 'desktop', model: 'flash', reasoning: 'low' },
		};
		assert.equal((await rpc('session/selectModel', followDefaultModel)).error.code, 'bridge/default-model-changed');
		assert.equal((await rpc('session/selectModel', { ...followDefaultModel, followDefaultReasoning: false })).value.selected.reasoningEffort, 'low');
		assert.equal(ctx.agentDefaultModel.currentSelection().model, 'flash');
		assert.equal((await rpc('session/archive', { ...session, workspacePath: root })).error.code, 'bridge/session-scope');
		assert.equal((await rpc('session/archive', { ...session, workspacePath: path })).value.archived, true);
		assert.equal((await rpc('session/projections', session)).error.code, 'bridge/session-scope');
		assert.equal((await rpc('session/create', session)).error.code, 'bridge/session-scope');
	} finally {
		await handler.close();
	}
});
