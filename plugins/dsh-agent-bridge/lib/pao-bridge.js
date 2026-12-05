import pkg from '../package.json' with { type: 'json' };
import { releaseAttachments } from './attachment-inputs.js';
import { protocolVersion, startDiscoveredBridge } from './discovery.js';
import { startScopedServer } from './scoped-socket.js';

export function mountPaoBridge(ctx, readEnabled, legacy) {
	let state = typeof process.getuid === 'function' ? 'unavailable' : 'unsupported';

	// The desktop Remote reports status only. All PAO operations use the private socket.
	ctx.inject(['typertGateway'], async (remote) => {
		const { Remote, TypertRemoteService } = await import('@deepseek-ai/dsh-typert-protocol');
		class PaoBridgeStatus extends TypertRemoteService {
			constructor(context) {
				super(context, 'paoBridge');
				Remote(this.status, { name: 'status', addInitializer: initialize => initialize.call(this) });
			}

			status() { return { state, pluginVersion: pkg.version, protocolVersion }; }
		}
		await remote.plugin(PaoBridgeStatus);
	});
	if (state === 'unsupported') return;

	ctx.inject(['agentDefaultModel', 'agentPresets', 'permissionPresets', 'workspaceController',
		'fileUploads', 'attachments', 'fs'], (scope) => {
		let pending = Promise.resolve();
		let running;
		let requested;
		let disposed = false;

		function reconcile() {
			const enabled = readEnabled();
			const mode = enabled === true ? 'listening' : enabled === undefined && legacy ? 'legacy' : 'off';
			if (requested === mode && state !== 'failed') return;
			requested = mode;
			pending = pending.then(async () => {
				if (disposed || requested !== mode) return;
				if (running) {
					state = 'stopping';
					const previous = running;
					running = undefined;
					await previous.close();
				}
				if (disposed || requested !== mode) return;
				if (mode !== 'off') {
					state = 'starting';
					running = mode === 'legacy'
						? await startScopedServer(scope, legacy)
						: await startDiscoveredBridge(scope, scope.get('profileContext'), legacy);
				}
				state = mode;
			}).catch((error) => {
				state = 'failed';
				scope.logger?.error?.(`[orchestrator] PAO bridge: ${error.message}`);
			});
		}

		scope.on('session/disposed', (session) => releaseAttachments(session.id));
		scope.on('app-boot/config-reload', reconcile);
		scope.effect(() => async () => {
			disposed = true;
			await pending;
			state = 'unavailable';
			await running?.close();
		}, 'orchestrator: PAO bridge');
		reconcile();
	});
}
