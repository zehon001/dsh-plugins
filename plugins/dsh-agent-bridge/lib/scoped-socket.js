import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import { chmod, lstat, mkdir, readlink, realpath, unlink } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { admitHistory, answerHistory, clearHistory, pendingHistory, releaseHistory } from './history.js';
import { liveModelCatalog } from './catalog.js';
import { workspaceDirectory } from './util.js';
import { ATTACHMENT_LIMITS, ATTACHMENT_VERSION, admitAttachments, clearAttachmentSessions, prepareAttachments,
	nativeFileServices, releaseAttachments, validateAttachmentPrompt } from './attachment-inputs.js';

const defaultPermission = 'read-only';
const standardPresets = new Set(['read-only', 'workspace-write', 'danger-full-access']);
const sessionSuffix = /^(?:preview-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const requestLimit = 1024 * 1024;

function deny(code, message) {
	throw Object.assign(new Error(message), { code });
}

export async function checkDirectory(directory) {
	const info = await lstat(directory);
	if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0
		|| await realpath(directory) !== directory) {
		deny('bridge/private-directory', 'The scoped bridge requires a canonical private directory owned by the current user');
	}
}

function scopedRequests(ctx, { workspaceRoot, preset, sessionPrefix }) {
	async function checkWorkspacePath(path) {
		if (typeof path !== 'string' || !isAbsolute(path)) {
			deny('bridge/workspace-scope', 'Workspace must be an absolute path');
		}
		await checkDirectory(workspaceRoot);
		if (path === join(workspaceRoot, '.targets')) {
			deny('bridge/workspace-scope', 'Workspace is reserved for the scoped bridge');
		}
		if (dirname(path) !== workspaceRoot) {
			const grants = join(workspaceRoot, '.targets');
			const link = join(grants, createHash('sha256').update(path).digest('hex'));
			try {
				await checkDirectory(grants);
				const info = await lstat(link);
				if (!info.isSymbolicLink() || info.uid !== process.getuid() || await readlink(link) !== path) {
					deny('bridge/workspace-scope', 'Workspace is not registered');
				}
			} catch {
				deny('bridge/workspace-scope', 'Workspace is not registered');
			}
		}
		await checkDirectory(path);
	}

	async function checkedWorkspace(workspace) {
		const registry = ctx.workspaceRegistry;
		const path = workspaceDirectory(registry, workspace);
		if (workspace.defaultEnvironmentId !== undefined) {
			// A grant covers one directory. DSH can now attach more directories to a workspace.
			const { resources } = registry.environments.require(workspace.defaultEnvironmentId);
			if (resources.length !== 1 || resources[0].kind !== 'dir' || resources[0].path !== path) {
				deny('bridge/workspace-scope', 'A scoped workspace must have exactly one authorized directory');
			}
		}
		await checkWorkspacePath(path);
		return path;
	}

	async function modelCatalog() {
		const catalog = await liveModelCatalog(ctx);
		if (!catalog) deny('bridge/model-unavailable', 'The live DSH model directory is unavailable');
		return catalog;
	}

	function permissionCatalog() {
		const { defaultOptions, defaultPreset } = ctx.permissionPresets.catalog();
		return { options: defaultOptions, defaultPreset, historyReader: 1 };
	}

	function checkPermission(permission) {
		if (!permissionCatalog().options.some(({ value }) => value === permission)) {
			deny('bridge/permission-unavailable', 'Unknown DSH permission preset');
		}
		const spec = ctx.permissionPresets.resolve(permission);
		if ((standardPresets.has(permission) && spec.sandbox !== permission)
			|| (permission === 'read-only' && spec.approval !== 'ask')) {
			deny('bridge/permission-unavailable', 'The DSH permission preset no longer matches its sandbox');
		}
	}

	function checkSessionId(sessionId) {
		if (typeof sessionId !== 'string' || !sessionId.startsWith(sessionPrefix)
			|| !sessionSuffix.test(sessionId.slice(sessionPrefix.length))
			|| ctx.workspaceRegistry.archivedSessionIds?.includes(sessionId)) {
			deny('bridge/session-scope', 'Session ID is outside the scoped bridge');
		}
	}

	async function checkSession(sessionId, signal, workspaceId, permission) {
		checkSessionId(sessionId);
		const workspace = ctx.workspaceRegistry.list().find((entry) =>
			entry.sessionIds.includes(sessionId));
		if (!workspace || (workspaceId !== undefined && workspace.id !== workspaceId)) {
			deny('bridge/session-scope', 'Session is not in the requested scoped workspace');
		}
		const path = await checkedWorkspace(workspace);
		const projection = await ctx.sessionController.projections({ sessionId }, signal);
		if (projection?.kind !== 'sequenced'
			|| projection.values.workingDirectory !== path
			|| projection.values.agentPreset !== preset
			|| (permission !== undefined && projection.values.permissions?.currentValue !== permission)) {
			deny('bridge/session-scope', 'Session permission, preset or workspace does not match its scope');
		}
		if (permission !== undefined) checkPermission(permission);
		return projection;
	}

	async function applyPermission({ sessionId, workspaceId, permission = defaultPermission }, signal) {
		if (typeof workspaceId !== 'string') deny('bridge/session-scope', 'Workspace ID is required');
		checkPermission(permission);
		const projection = await checkSession(sessionId, signal, workspaceId);
		if (projection.values.permissions?.currentValue !== permission) {
			const result = await ctx.sessionController.resolveAgent(sessionId);
			if (result.error) throw result.error;
			ctx.permissionPresets.set(result.agent.session, permission);
		}
		return checkSession(sessionId, signal, workspaceId, permission);
	}

	async function createSession({ sessionId, workspaceId, permission = defaultPermission }, signal) {
		checkSessionId(sessionId);
		const workspace = ctx.workspaceRegistry.get(workspaceId);
		if (!workspace) deny('bridge/workspace-scope', 'Workspace is missing');
		await checkedWorkspace(workspace);
		checkPermission(permission);
		if (workspace.sessionIds.includes(sessionId)) {
			await applyPermission({ sessionId, workspaceId, permission }, signal);
			return { sessionId, agentPreset: preset };
		}
		const created = await ctx.sessionController.create({ sessionId, workspaceId, agentPreset: preset });
		if (created.sessionId !== sessionId || created.agentPreset !== preset) {
			deny('bridge/session-scope', 'DSH did not create the requested scoped session');
		}
		const agent = ctx.agents.get(sessionId);
		if (!agent) deny('bridge/session-scope', 'DSH did not activate the scoped session');
		ctx.permissionPresets.set(agent.session, permission);
		await checkSession(sessionId, signal, workspaceId, permission);
		return created;
	}

	async function selectModel({ sessionId, workspaceId, selection, followDefault = true,
		followDefaultReasoning = true, permission = defaultPermission }, signal) {
		if (typeof workspaceId !== 'string' || typeof followDefault !== 'boolean'
			|| typeof followDefaultReasoning !== 'boolean') {
			deny('bridge/session-scope', 'The scoped workspace and model selection mode are required');
		}
		await checkSession(sessionId, signal, workspaceId, permission);
		const catalog = await modelCatalog();
		const group = catalog.groups.find(({ id }) => id === selection?.provider && catalog.routableProviders.includes(id));
		const model = group?.models.find(({ id }) => id === selection?.model);
		const reasoningEffort = selection?.reasoning ?? undefined;
		if (!model || (reasoningEffort !== undefined && !model.reasoning?.efforts.some(({ id }) => id === reasoningEffort))) {
			deny('bridge/model-unavailable', 'The selected route is unavailable in the DSH model directory');
		}
		const resolved = await ctx.sessionController.resolveAgent(sessionId);
		if (resolved.error) throw resolved.error;
		await checkSession(sessionId, signal, workspaceId, permission);
		const selected = { provider: group.id, model: model.id, ...(reasoningEffort !== undefined && { reasoningEffort }) };
		if (followDefault) {
			const current = ctx.agentDefaultModel.currentSelection();
			if (current?.provider !== selected.provider || current?.model !== selected.model
				|| (followDefaultReasoning && current?.reasoningEffort !== selected.reasoningEffort)) {
				deny('bridge/default-model-changed', 'The desktop DSH default model has changed');
			}
		}
		resolved.agent.model.select(selected);
		return { selected: resolved.agent.model.current() };
	}

	async function prompt(request, signal) {
		const { sessionId, requestId, content } = request;
		if (typeof requestId !== 'string' || !Array.isArray(content) || !content.length || content.length > 11
			|| content.some(part => !part || (part.type === 'text'
				? typeof part.text !== 'string' || !part.text.trim()
				: part.type !== 'file' || typeof part.receiptId !== 'string'))
			|| content.filter(part => part.type === 'text').length > 1) {
			deny('bridge/invalid-prompt', 'A request ID and bounded text or scoped file receipts are required');
		}
		await selectModel(request, signal);
		await validateAttachmentPrompt(sessionId, requestId, content, signal);
		const result = await ctx.sessionController.prompt({ sessionId, requestId, content, mode: 'queue' }, signal);
		if (result?.accepted === true) {
			admitAttachments(sessionId, requestId);
			if (request.history === true && requestId) admitHistory(sessionId, requestId);
			else releaseHistory(sessionId);
		}
		return result;
	}

	async function attachmentReceiver(request, signal) {
		if (typeof request.workspaceId !== 'string') deny('bridge/session-scope', 'Workspace ID is required');
		const projection = await checkSession(request.sessionId, signal, request.workspaceId, request.permission ?? defaultPermission);
		const resolved = await ctx.sessionController.resolveAgent(request.sessionId);
		if (resolved.error) throw resolved.error;
		return { agent: resolved.agent, cwd: projection.values.workingDirectory };
	}

	function fileCapabilities(agent) {
		const providers = nativeFileServices(ctx, agent);
		const nativePaths = typeof providers.attachments?.fileHostPath === 'function'
			&& typeof providers.fs?.processPathFromHostPath === 'function';
		return { version: ATTACHMENT_VERSION,
			native_files: typeof ctx.fileUploads?.upload === 'function' && nativePaths,
			native_handle_paths: nativePaths,
			scoped_attachment_read: agent.ctx?.tools?.get('read_message_attachment', agent) !== undefined,
			limits: ATTACHMENT_LIMITS };
	}

	return async (method, request, signal) => {
		switch (method) {
			case 'session/modelCatalog':
				return modelCatalog();
			case 'permissionPresets/catalog':
				return permissionCatalog();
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
			case 'session/permission':
				return applyPermission(request, signal);
			case 'session/selectModel':
				return selectModel(request, signal);
			case 'session/prompt':
				return prompt(request, signal);
			case 'session/attachmentCapabilities': {
				const { agent } = await attachmentReceiver(request, signal);
				return fileCapabilities(agent);
			}
			case 'session/prepareAttachments': {
				const { agent, cwd } = await attachmentReceiver(request, signal);
				const capabilities = fileCapabilities(agent);
				if (!capabilities.native_files || !capabilities.scoped_attachment_read) {
					deny('bridge/attachments-unavailable', 'Native file uploads and the confined reader are required');
				}
				return prepareAttachments(ctx, agent, cwd, request, signal);
			}
			case 'session/releaseAttachments': {
				await attachmentReceiver(request, signal);
				if (typeof request.requestId !== 'string') deny('bridge/invalid-attachments', 'Request ID is required');
				return releaseAttachments(request.sessionId, request.requestId);
			}
			case 'session/events': {
				const sessionId = request.address?.sessionId;
				await checkSession(sessionId, signal);
				const page = await ctx.sessionController.events({
					address: { kind: 'session', sessionId }, maxMessages: 64,
				}, signal);
				if (!request.requestId) return page;
				return { ...page, historyRequests: pendingHistory(sessionId, request.requestId) };
			}
			case 'session/historyResult':
				if (typeof request.workspaceId !== 'string') deny('bridge/session-scope', 'Workspace ID is required');
				await checkSession(request.sessionId, signal, request.workspaceId, request.permission ?? defaultPermission);
				return answerHistory(request);
			case 'session/cancel':
				await checkSession(request.sessionId, signal);
				releaseHistory(request.sessionId);
				return ctx.sessionController.cancel({ sessionId: request.sessionId });
			case 'session/archive': {
				const projection = await checkSession(request.sessionId, signal, request.workspaceId);
				if (request.workspacePath !== undefined && request.workspacePath !== projection.values.workingDirectory) {
					deny('bridge/session-scope', 'Session is not in the requested scoped workspace');
				}
				await ctx.workspaceRegistry.archiveSession(request.sessionId, { stopActivity: true });
				releaseHistory(request.sessionId);
				releaseAttachments(request.sessionId);
				return { archived: true };
			}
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

export function bridgePreset(ctx, preset) {
	// In 0.3 a host can register tools directly on the Agent, below inherited restrictions.
	// Filter the final registry for this preset only, including tools registered later.
	const roots = typeof ctx.tools?.setRoot === 'function' ? [{
		id: 'tool-registry-native', name: '@deepseek-ai/dsh-tool-registry-native',
		config: { allow: ['read_message_attachment', 'read_conversation_history'] },
	}] : [];
	return {
		id: preset,
		name: 'Local bridge session',
		plugins: [
			...roots,
			{ id: 'no-tools', name: 'dsh-agent-bridge/restrict-tools' },
			{
				id: 'agent-instructions', name: '@deepseek-ai/dsh-agent-instructions',
				config: {
					maxBytes: 1048576, maxSourceBytes: 1048576, projectRootMarkers: [],
					instructionFileCandidates: ['AGENTS.md'], localInstructionFileCandidates: [],
				},
			},
		],
	};
}

/** Start the owner-only scoped gateway with confined attachment and history readers. */
export async function startScopedServer(ctx, { socketPath, workspaceRoot, preset, sessionPrefix, handshake }) {
	if (typeof process.getuid !== 'function' || !isAbsolute(socketPath) || !isAbsolute(workspaceRoot)
		|| !/^session-[a-z0-9-]+-$/.test(sessionPrefix)) {
		throw new Error('The scoped bridge requires Unix paths and a dedicated session prefix');
	}
	if (Buffer.byteLength(socketPath) > (process.platform === 'darwin' ? 103 : 107)) {
		throw new Error('The scoped Unix socket path is too long');
	}
	await mkdir(dirname(socketPath), { mode: 0o700, recursive: true });
	await checkDirectory(dirname(socketPath));
	await mkdir(workspaceRoot, { mode: 0o700, recursive: true });
	await checkDirectory(workspaceRoot);
	await clearStaleSocket(socketPath);
	const unregister = await ctx.agentPresets.register(bridgePreset(ctx, preset));
	const runRequest = scopedRequests(ctx, { workspaceRoot, preset, sessionPrefix });
	const dispatch = (method, request, signal) => method === 'bridge/handshake' && handshake
		? handshake
		: runRequest(method, request, signal);
	const server = createServer((request, response) => { void handle(dispatch, request, response); });
	const close = async () => {
		await new Promise((resolve) => {
			server.close(resolve);
			server.closeAllConnections();
		});
		try { await unregister(); } finally { clearAttachmentSessions(sessionPrefix); clearHistory(sessionPrefix); }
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
