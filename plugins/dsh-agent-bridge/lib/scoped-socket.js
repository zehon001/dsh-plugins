import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { chmod, lstat, mkdir, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';

const permission = 'read-only';
const sessionSuffix = /^(?:preview-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const requestLimit = 1024 * 1024;

function deny(code, message) {
	throw Object.assign(new Error(message), { code });
}

async function checkDirectory(directory) {
	const info = await lstat(directory);
	if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0
		|| await realpath(directory) !== directory) {
		deny('bridge/private-directory', 'The scoped bridge requires a canonical private directory owned by the current user');
	}
}

function scopedRequests(ctx, { workspaceRoot, preset, sessionPrefix }) {
	async function checkWorkspacePath(path) {
		if (typeof path !== 'string' || dirname(path) !== workspaceRoot) {
			deny('bridge/workspace-scope', 'Workspace is outside the configured root');
		}
		await checkDirectory(workspaceRoot);
		await checkDirectory(path);
	}

	function checkReadOnly() {
		const spec = ctx.permissionPresets.resolve(permission);
		if (spec?.sandbox !== permission || spec.approval !== 'ask') {
			deny('bridge/permission-unavailable', 'The read-only preset must use read-only sandboxing and ask approval');
		}
	}

	function checkSessionId(sessionId) {
		if (typeof sessionId !== 'string' || !sessionId.startsWith(sessionPrefix)
			|| !sessionSuffix.test(sessionId.slice(sessionPrefix.length))) {
			deny('bridge/session-scope', 'Session ID is outside the scoped bridge');
		}
	}

	async function checkSession(sessionId, signal, workspaceId) {
		checkSessionId(sessionId);
		const workspace = ctx.workspaceRegistry.list().find((entry) =>
			dirname(entry.path) === workspaceRoot && entry.sessionIds.includes(sessionId));
		if (!workspace || (workspaceId !== undefined && workspace.id !== workspaceId)) {
			deny('bridge/session-scope', 'Session is not in the requested scoped workspace');
		}
		await checkWorkspacePath(workspace.path);
		checkReadOnly();
		const projection = await ctx.sessionController.projections({ sessionId }, signal);
		if (projection?.kind !== 'sequenced'
			|| projection.values.workingDirectory !== workspace.path
			|| projection.values.agentPreset !== preset
			|| projection.values.permissions?.currentValue !== permission) {
			deny('bridge/session-scope', 'Session permission, preset or workspace does not match its scope');
		}
		return projection;
	}

	async function createSession({ sessionId, workspaceId }, signal) {
		checkSessionId(sessionId);
		const workspace = ctx.workspaceRegistry.get(workspaceId);
		if (!workspace) deny('bridge/workspace-scope', 'Workspace is missing');
		await checkWorkspacePath(workspace.path);
		checkReadOnly();
		if (workspace.sessionIds.includes(sessionId)) {
			await checkSession(sessionId, signal, workspaceId);
			return { sessionId, agentPreset: preset };
		}
		const created = await ctx.sessionController.create({ sessionId, workspaceId, agentPreset: preset });
		if (created.sessionId !== sessionId || created.agentPreset !== preset) {
			deny('bridge/session-scope', 'DSH did not create the requested scoped session');
		}
		const agent = ctx.agents.get(sessionId);
		if (!agent) deny('bridge/session-scope', 'DSH did not activate the scoped session');
		ctx.permissionPresets.set(agent.session, permission);
		await checkSession(sessionId, signal, workspaceId);
		return created;
	}

	async function selectModel({ sessionId, workspaceId, selection, followDefault = true }, signal) {
		if (typeof workspaceId !== 'string' || typeof followDefault !== 'boolean') {
			deny('bridge/session-scope', 'The scoped workspace and model selection mode are required');
		}
		await checkSession(sessionId, signal, workspaceId);
		const catalog = await ctx.sessionController.modelCatalog();
		const group = catalog.groups.find(({ id }) => id === selection?.provider && catalog.routableProviders.includes(id));
		const model = group?.models.find(({ id }) => id === selection?.model);
		const reasoningEffort = selection?.reasoning ?? undefined;
		if (!model || (reasoningEffort !== undefined && !model.reasoning?.efforts.some(({ id }) => id === reasoningEffort))) {
			deny('bridge/model-unavailable', 'The selected route is unavailable in the DSH model directory');
		}
		const resolved = await ctx.sessionController.resolveAgent(sessionId);
		if (resolved.error) throw resolved.error;
		await checkSession(sessionId, signal, workspaceId);
		const selected = { provider: group.id, model: model.id, ...(reasoningEffort !== undefined && { reasoningEffort }) };
		if (followDefault) {
			const current = ctx.agentDefaultModel.currentSelection();
			if (current?.provider !== selected.provider || current?.model !== selected.model
				|| current?.reasoningEffort !== selected.reasoningEffort) {
				deny('bridge/default-model-changed', 'The desktop DSH default model has changed');
			}
		}
		resolved.agent.model.select(selected);
		return { selected: resolved.agent.model.current() };
	}

	async function prompt(request, signal) {
		const { sessionId, requestId, content } = request;
		if (typeof requestId !== 'string' || !Array.isArray(content) || content.length !== 1
			|| content[0]?.type !== 'text' || typeof content[0].text !== 'string' || !content[0].text.trim()) {
			deny('bridge/invalid-prompt', 'A request ID and a non-empty text message are required');
		}
		await selectModel(request, signal);
		return ctx.sessionController.prompt({ sessionId, requestId, content, mode: 'queue' }, signal);
	}

	return async (method, request, signal) => {
		switch (method) {
			case 'session/modelCatalog':
				return ctx.sessionController.modelCatalog();
			case 'workspace/create':
				await checkWorkspacePath(request.path);
				return ctx.workspaceController.create({ path: request.path });
			case 'session/create':
				return createSession(request, signal);
			case 'session/rename':
				await checkSession(request.sessionId, signal);
				return ctx.sessionController.rename({ sessionId: request.sessionId, title: request.title });
			case 'session/projections':
				return checkSession(request.sessionId, signal);
			case 'session/selectModel':
				return selectModel(request, signal);
			case 'session/prompt':
				return prompt(request, signal);
			case 'session/events':
				await checkSession(request.address?.sessionId, signal);
				return ctx.sessionController.events({
					address: { kind: 'session', sessionId: request.address.sessionId }, maxMessages: 64,
				}, signal);
			case 'session/cancel':
				await checkSession(request.sessionId, signal);
				return ctx.sessionController.cancel({ sessionId: request.sessionId });
			case 'pluginManager/listBundles':
				return ctx.get('pluginManager')?.listBundles() ?? [];
			default:
				deny('bridge/unsupported-operation', 'The operation is unavailable on the scoped socket');
		}
	};
}

function send(response, result) {
	response.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
	response.end(JSON.stringify({ result }));
}

async function handle(dispatch, request, response) {
	if (request.method !== 'POST' || !request.url?.startsWith('/api/')) {
		response.writeHead(404).end();
		return;
	}
	const controller = new AbortController();
	response.on('close', () => controller.abort());
	try {
		const chunks = [];
		let bytes = 0;
		for await (const chunk of request) {
			bytes += chunk.length;
			if (bytes > requestLimit) deny('bridge/body-too-large', 'Request is too large');
			chunks.push(chunk);
		}
		const { payload } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
		const value = await dispatch(request.url.slice(5), payload?.args?.request, controller.signal);
		send(response, { ok: true, value });
	} catch (error) {
		if (!response.destroyed) {
			const code = typeof error?.code === 'string' ? error.code : 'bridge/operation-failed';
			send(response, { ok: false, error: { code } });
		}
	}
}

async function clearStaleSocket(socketPath) {
	const previous = await lstat(socketPath).catch((error) => {
		if (error.code !== 'ENOENT') throw error;
	});
	if (!previous) return;
	if (!previous.isSocket() || previous.uid !== process.getuid()) {
		deny('bridge/socket-path', 'The scoped socket path is occupied');
	}
	const active = await new Promise((resolve, reject) => {
		const client = createConnection(socketPath);
		client.once('connect', () => { client.destroy(); resolve(true); });
		client.once('error', (error) => {
			if (['ECONNREFUSED', 'ENOENT'].includes(error.code)) resolve(false);
			else reject(error);
		});
	});
	if (active) deny('bridge/socket-path', 'A scoped bridge is already running at the socket path');
	const current = await lstat(socketPath).catch((error) => {
		if (error.code !== 'ENOENT') throw error;
	});
	if (current?.ino === previous.ino) await unlink(socketPath);
}

/** Start the optional owner-only gateway for sessions with no tools and read-only permissions. */
export async function startScopedServer(ctx, { socketPath, workspaceRoot, preset, sessionPrefix }) {
	if (typeof process.getuid !== 'function' || !isAbsolute(socketPath) || !isAbsolute(workspaceRoot)
		|| !/^session-[a-z0-9-]+-$/.test(sessionPrefix)) {
		throw new Error('The scoped bridge requires Unix paths and a dedicated session prefix');
	}
	await mkdir(dirname(socketPath), { mode: 0o700, recursive: true });
	await checkDirectory(dirname(socketPath));
	await mkdir(workspaceRoot, { mode: 0o700, recursive: true });
	await checkDirectory(workspaceRoot);
	await clearStaleSocket(socketPath);
	const unregister = await ctx.agentPresets.register({
		id: preset,
		name: '桥接只读会话',
		plugins: [
			{ id: 'no-tools', name: 'dsh-agent-bridge/restrict-tools' },
			{
				id: 'persona', name: '@deepseek-ai/dsh-persona',
				config: {
					prefix: 'Use the supplied bot instructions and conversation scope to answer the latest user request. Keep filesystem locations and private host details out of replies.',
					complete: true, includeRuntimeContext: false,
				},
			},
		],
	});
	const dispatch = scopedRequests(ctx, { workspaceRoot, preset, sessionPrefix });
	const server = createServer((request, response) => { void handle(dispatch, request, response); });
	const close = async () => {
		await new Promise((resolve) => {
			server.close(resolve);
			server.closeAllConnections();
		});
		await unregister();
	};
	try {
		await new Promise((resolve, reject) => {
			server.once('error', reject);
			server.listen(socketPath, resolve);
		});
		await chmod(socketPath, 0o600);
	} catch (error) {
		await close();
		throw error;
	}
	return { close };
}
