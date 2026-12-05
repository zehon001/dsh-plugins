import { createHash, randomUUID } from 'node:crypto';
import { mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import pkg from '../package.json' with { type: 'json' };
import { previousProfile } from './compatibility.js';
import { checkDirectory, startScopedServer } from './scoped-socket.js';

export const protocolVersion = 1;

async function privateDirectory(path) {
	await mkdir(path, { mode: 0o700, recursive: true });
	await checkDirectory(path);
	return path;
}

export async function startDiscoveredBridge(ctx, profile, scopedOptions, home = homedir()) {
	if (typeof process.getuid !== 'function' || !profile) {
		throw new Error('Discovery requires a DSH Profile on a Unix host');
	}
	const profileDirectory = await realpath(profile.dir);
	const instanceId = createHash('sha256').update(profileDirectory).digest('hex').slice(0, 32);
	const homeDirectory = await realpath(home);
	const previous = await previousProfile(homeDirectory, instanceId);
	const root = await privateDirectory(join(homeDirectory, '.dsh-session-bridge'));
	const state = await privateDirectory(join(root, instanceId));
	let socketPath = scopedOptions?.socketPath ?? join(root, `${instanceId}.sock`);
	// macOS limits Unix addresses to 103 bytes before the NUL terminator.
	if (!scopedOptions?.socketPath && Buffer.byteLength(socketPath) > 103) {
		const runtime = await privateDirectory(join(await realpath('/tmp'), `dsh-bridge-${process.getuid()}`));
		socketPath = join(runtime, `${instanceId}.sock`);
	}
	const scope = scopedOptions ?? previous.scope;
	const workspaceRoot = scope?.workspaceRoot ?? join(state, 'workspaces');
	const agentPreset = scope?.agentPreset ?? 'dsh-bridge-session';
	const sessionPrefix = scope?.sessionPrefix ?? `session-bridge-${instanceId}-`;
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
	const manifests = [join(state, 'bridge.json')];
	if (previous.manifest) manifests.push(previous.manifest);
	const published = [];
	async function clearDiscovery() {
		try {
			await Promise.all(published.map(path => rm(path, { force: true })));
		} finally {
			await server.close();
		}
	}
	try {
		const data = JSON.stringify(handshake) + '\n';
		for (const manifest of manifests) {
			const next = join(dirname(manifest), `.${handshake.connectionId}.json`);
			try {
				await writeFile(next, data, { mode: 0o600, flag: 'wx' });
				await rename(next, manifest);
				published.push(manifest);
			} finally {
				await rm(next, { force: true });
			}
		}
	} catch (error) {
		await clearDiscovery();
		throw error;
	}
	return { close: clearDiscovery };
}
