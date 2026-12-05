#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { lstat, readdir, readFile, realpath } from 'node:fs/promises';
import { request } from 'node:http';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

const root = join(await realpath(homedir()), '.dsh-session-bridge');
const instancePattern = /^[0-9a-f]{32}$/;

async function requirePrivate(path, type, mode) {
	const info = await lstat(path);
	if (!info[type]() || info.uid !== process.getuid() || (info.mode & 0o777) !== mode) {
		throw new Error(`Unexpected owner, type or mode on ${path}`);
	}
}

function call(socketPath, method, args = {}) {
	return new Promise((resolve, reject) => {
		const req = request({
			socketPath, agent: false, method: 'POST', path: `/api/${method}`,
			headers: { 'Content-Type': 'application/json' },
		}, async (response) => {
			try {
				let body = '';
				for await (const chunk of response.setEncoding('utf8')) body += chunk;
				const { result } = JSON.parse(body);
				if (response.statusCode !== 200 || result?.ok !== true) {
					throw new Error(`${method}: ${result?.error?.code ?? response.statusCode}`);
				}
				resolve(result.value);
			} catch (error) { reject(error); }
		});
		req.on('error', reject);
		req.setTimeout(5000, () => req.destroy(new Error(`${method}: timed out`)));
		req.end(JSON.stringify({ type: 'client-request', method, rpcId: randomUUID(), payload: { args } }));
	});
}

async function connect(instanceId) {
	if (!instancePattern.test(instanceId)) throw new Error('Invalid instance ID');
	const directory = join(root, instanceId);
	const manifest = join(directory, 'bridge.json');
	await requirePrivate(directory, 'isDirectory', 0o700);
	await requirePrivate(manifest, 'isFile', 0o600);
	const bridge = JSON.parse(await readFile(manifest, 'utf8'));
	if (bridge.instanceId !== instanceId || bridge.plugin !== 'dsh-agent-bridge'
		|| bridge.protocolVersion !== 1 || bridge.transport !== 'unix-http' || !isAbsolute(bridge.socketPath)) {
		throw new Error('Unsupported discovery record');
	}
	await requirePrivate(dirname(bridge.socketPath), 'isDirectory', 0o700);
	await requirePrivate(bridge.socketPath, 'isSocket', 0o600);
	const rpc = (method, args) => call(bridge.socketPath, method, args);
	if (!isDeepStrictEqual(await rpc('bridge/handshake'), bridge)) throw new Error('Stale discovery record');
	return { bridge, rpc };
}

try {
	await requirePrivate(root, 'isDirectory', 0o700);
	const [instanceId, ...directories] = process.argv.slice(2);
	if (instanceId === undefined) {
		for (const id of (await readdir(root)).filter(name => instancePattern.test(name))) {
			try {
				const { bridge } = await connect(id);
				console.log(bridge.instanceId, bridge.profile, bridge.pluginVersion);
			} catch { /* A stopped or disconnected instance is not usable. */ }
		}
	} else {
		if (!directories.length) throw new Error('Usage: node client.mjs <instance-id> <approved-workspace> [...]');
		const { bridge, rpc } = await connect(instanceId);
		for (const directory of directories) {
			const path = await realpath(directory);
			const { workspace } = await rpc('workspace/create', { request: { path } });
			const sessionId = bridge.sessionPrefix + randomUUID();
			const created = await rpc('session/create', {
				request: { workspaceId: workspace.workspaceId, sessionId, permission: 'read-only' },
			});
			if (created.sessionId !== sessionId || created.agentPreset !== bridge.agentPreset) {
				throw new Error('Unexpected session identity or preset');
			}
			console.log(JSON.stringify({ workspaceId: workspace.workspaceId, sessionId }));
		}
	}
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
