import { join } from 'node:path';
import { checkDirectory } from './scoped-socket.js';

export const previousEnabledKey = 'paoEnabled';

export function bridgeEnabled(config) {
	const read = value => typeof value?.get === 'function' ? value.get() : value;
	return read(config.localBridgeEnabled) ?? read(config[previousEnabledKey]) ?? Boolean(config.scopedSocketPath);
}

async function existingPrivateDirectory(directory) {
	try {
		await checkDirectory(directory);
		return true;
	} catch (error) {
		if (error.code !== 'ENOENT') throw error;
		return false;
	}
}

/** Keep the previous discovery location and the scope recorded in 0.2.1 sessions. */
export async function previousProfile(home, instanceId) {
	const root = join(home, '.dsh-pao-bridge');
	const profile = join(root, instanceId);
	if (!await existingPrivateDirectory(profile)) return {};
	await checkDirectory(root);
	const workspaceRoot = join(profile, 'workspaces');
	return {
		manifest: join(profile, 'bridge.json'),
		scope: await existingPrivateDirectory(workspaceRoot) ? {
			workspaceRoot,
			agentPreset: 'pao-chat',
			sessionPrefix: `session-pao-${instanceId}-`,
		} : undefined,
	};
}
