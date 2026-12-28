import pkg from '../package.json' with { type: 'json' };
import { discardReaders, endReaders } from './turn-readers.js';
import { releaseAttachments } from './attachment-inputs.js';
import { bridgeEnabled } from './compatibility.js';
import { protocolVersion, startDiscoveredBridge } from './discovery.js';

export function mountSessionBridge(ctx, config, scopedOptions) {
	let state = typeof process.getuid === 'function' ? 'unavailable' : 'unsupported';

	// This Remote is private to the configuration page.
	ctx.inject(['typertGateway'], async (remote) => {
		const { Remote, TypertRemoteService } = await import('@deepseek-ai/dsh-typert-protocol');
		class SessionBridgeStatus extends TypertRemoteService {
			constructor(context) {
				super(context, 'sessionBridge');
				Remote(this.status, { name: 'status', addInitializer: initialize => initialize.call(this) });
			}

			status() { return { state, enabled: bridgeEnabled(config), pluginVersion: pkg.version, protocolVersion }; }
		}
		await remote.plugin(SessionBridgeStatus);
	});
	if (state === 'unsupported') return;

	ctx.inject(['agentDefaultModel', 'agentPresets', 'permissionPresets', 'workspaceController',
		'fileUploads', 'attachments', 'fs', 'tools'], (scope) => {
		let pending = Promise.resolve();
		let running;
		let requested;
		let disposed = false;

		function reconcile() {
			const enabled = bridgeEnabled(config);
			if (requested === enabled && state !== 'failed') return;
			requested = enabled;
			pending = pending.then(async () => {
				if (disposed || requested !== enabled) return;
				if (running) {
					state = 'stopping';
					const previous = running;
					running = undefined;
					await previous.close();
				}
				if (disposed || requested !== enabled) return;
				if (enabled) {
					state = 'starting';
					running = await startDiscoveredBridge(scope, scope.get('profileContext'), scopedOptions);
				}
				state = enabled ? 'listening' : 'off';
			}).catch((error) => {
				state = 'failed';
				scope.logger?.error?.(`[dsh-agent-bridge] Local session bridge: ${error.message}`);
			});
		}

		scope.on('session/event', (session, event) => {
			if (event.type === 'turn/end') endReaders(session.id);
		});
		scope.on('session/disposed', (session) => {
			discardReaders(session.id);
			releaseAttachments(session.id);
		});
		scope.on('app-boot/config-reload', reconcile);
		scope.effect(() => async () => {
			disposed = true;
			await pending;
			state = 'unavailable';
			await running?.close();
		}, 'dsh-agent-bridge: local session bridge');
		reconcile();
	});
}
