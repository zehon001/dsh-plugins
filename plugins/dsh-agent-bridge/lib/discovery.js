import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { checkDirectory, startScopedServer } from './scoped-socket.js';

export const protocolVersion = 1;

async function privateDirectory(path) {
	await mkdir(path, { mode: 0o700, recursive: true });
	await checkDirectory(path);
	return path;
}

export async function startDiscoveredBridge(ctx, profile, legacy, home = homedir()) {
	if (typeof process.getuid !== 'function' || !profile) {
		throw new Error('Discovery requires a DSH Profile on a Unix host');
	}
	const profileDirectory = await realpath(profile.dir);
	const instanceId = createHash('sha256').update(profileDirectory).digest('hex').slice(0, 32);
	const root = await privateDirectory(join(await realpath(home), '.dsh-pao-bridge'));
	const state = await privateDirectory(join(root, instanceId));
	let socketPath = legacy?.socketPath ?? join(root, `${instanceId}.sock`);
	// macOS limits Unix addresses to 103 bytes before the NUL terminator.
	if (!legacy && Buffer.byteLength(socketPath) > 103) {
		const runtime = await privateDirectory(join(await realpath('/tmp'), `dsh-pao-${process.getuid()}`));
		socketPath = join(runtime, `${instanceId}.sock`);
	}
	const workspaceRoot = legacy?.workspaceRoot ?? join(state, 'workspaces');
	const agentPreset = legacy?.preset ?? 'pao-chat';
	const sessionPrefix = legacy?.sessionPrefix ?? `session-pao-${instanceId}-`;
	const handshake = {
		plugin: 'dsh-agent-bridge',
		pluginVersion: pkg.version,
		protocolVersion,
		instanceId,
		connectionId: randomUUID(),
		profile: profile.name,
		profileDirectory,
		transport: 'unix-http',
		socketPath,
		workspaceRoot,
		agentPreset,
		sessionPrefix,
	};
	const server = await startScopedServer(ctx, { socketPath, workspaceRoot, preset: agentPreset, sessionPrefix, handshake });
	const manifest = join(state, 'bridge.json');
	const next = join(state, `.${handshake.connectionId}.json`);
	try {
		await writeFile(next, JSON.stringify(handshake) + '\n', { mode: 0o600, flag: 'wx' });
		await rename(next, manifest);
	} catch (error) {
		try { await server.close(); } finally { await rm(next, { force: true }); }
		throw error;
	}
	return {
		async close() {
			try { await rm(manifest, { force: true }); } finally { await server.close(); }
		},
	};
}
