import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { bridgeEnabled } from '../lib/compatibility.js';
import { startDiscoveredBridge } from '../lib/discovery.js';

const ctx = { agentPresets: { register: async () => async () => {} } };

function rpc(socketPath, method, args = {}) {
	return new Promise((resolve, reject) => {
		const call = request({ socketPath, agent: false, method: 'POST', path: `/api/${method}` }, (response) => {
			response.setEncoding('utf8');
			let body = '';
			response.on('data', (chunk) => { body += chunk; });
			response.on('end', () => resolve(JSON.parse(body).result));
		});
		call.on('error', reject);
		call.end(JSON.stringify({ payload: { args } }));
	});
}

const handshake = socketPath => rpc(socketPath, 'bridge/handshake');

test('the current switch overrides either explicit value from 0.2.1', () => {
	const volatile = value => ({ get: () => value });
	assert.equal(bridgeEnabled({}), false);
	assert.equal(bridgeEnabled({ paoEnabled: true }), true);
	assert.equal(bridgeEnabled({ paoEnabled: false, scopedSocketPath: '/a/socket' }), false);
	assert.equal(bridgeEnabled({ localBridgeEnabled: volatile(false), paoEnabled: true }), false);
	assert.equal(bridgeEnabled({ localBridgeEnabled: volatile(true), paoEnabled: false }), true);
	assert.equal(bridgeEnabled({ scopedSocketPath: '/a/socket' }), true);
});

test('discovery follows the Profile and identifies each live listener', {
	skip: typeof process.getuid !== 'function',
}, async (t) => {
	const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-discovery-')));
	t.after(() => rm(home, { recursive: true, force: true }));
	const primary = { name: 'desktop', dir: join(home, 'first', 'desktop') };
	const other = { name: primary.name, dir: join(home, 'second', 'desktop') };
	await Promise.all([primary, other].map(({ dir }) => mkdir(dir, { mode: 0o700, recursive: true })));
	const record = ({ dir }) => join(home, '.dsh-session-bridge',
		createHash('sha256').update(dir).digest('hex').slice(0, 32), 'bridge.json');
	const read = async (profile) => JSON.parse(await readFile(record(profile), 'utf8'));
	const start = (profile) => startDiscoveredBridge(ctx, profile, undefined, home);

	const server = await start(primary);
	let first;
	try {
		first = await read(primary);
		assert.deepEqual(await handshake(first.socketPath), { ok: true, value: first });
		assert.equal(first.pluginVersion, pkg.version);
		assert.equal(first.protocolVersion, 1);
		assert.equal(first.agentPreset, 'dsh-bridge-session');
		assert.equal(first.sessionPrefix, `session-bridge-${first.instanceId}-`);
		await assert.rejects(stat(join(home, '.dsh-pao-bridge')), { code: 'ENOENT' });
		assert.equal((await stat(record(primary))).mode & 0o777, 0o600);
		assert.equal((await stat(first.socketPath)).mode & 0o777, 0o600);
		await assert.rejects(start(primary), { code: 'bridge/socket-path' });
		const secondary = await start(other);
		try {
			const second = await read(other);
			assert.notEqual(second.sessionPrefix, first.sessionPrefix);
			assert.notEqual(second.workspaceRoot, first.workspaceRoot);
			assert.notEqual(second.instanceId, first.instanceId);
			assert.deepEqual(await handshake(second.socketPath), { ok: true, value: second });
		} finally { await secondary.close(); }
	} finally { await server.close(); }

	await assert.rejects(read(primary), { code: 'ENOENT' });
	await assert.rejects(handshake(first.socketPath), { code: 'ENOENT' });
	const restarted = await start(primary);
	try {
		const next = await read(primary);
		assert.equal(next.instanceId, first.instanceId);
		assert.notEqual(next.connectionId, first.connectionId);
		assert.equal(next.sessionPrefix, first.sessionPrefix);
		assert.deepEqual(await handshake(next.socketPath), { ok: true, value: next });
	} finally { await restarted.close(); }

	await chmod(join(home, '.dsh-session-bridge'), 0o755);
	await assert.rejects(start(primary), { code: 'bridge/private-directory' });
});

test('a 0.2.1 Profile keeps its workspace grant and can verify its existing session', {
	skip: typeof process.getuid !== 'function',
}, async (t) => {
	const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-upgrade-')));
	t.after(() => rm(home, { recursive: true, force: true }));
	const profile = { name: 'desktop', dir: join(home, 'desktop') };
	const instanceId = createHash('sha256').update(profile.dir).digest('hex').slice(0, 32);
	const previous = join(home, '.dsh-pao-bridge', instanceId);
	const workspaceRoot = join(previous, 'workspaces');
	const grants = join(workspaceRoot, '.targets');
	const directory = join(home, 'granted-workspace');
	await Promise.all([
		mkdir(profile.dir, { mode: 0o700 }),
		mkdir(grants, { mode: 0o700, recursive: true }),
		mkdir(directory, { mode: 0o700 }),
	]);
	await symlink(directory, join(grants, createHash('sha256').update(directory).digest('hex')));
	const sessionPrefix = `session-pao-${instanceId}-`;
	const sessionId = sessionPrefix + randomUUID();
	const host = {
		...ctx,
		workspaceRegistry: { list: () => [{ id: 'fixture', sessionIds: [sessionId], path: directory }] },
		sessionController: {
			projections: async () => ({ kind: 'sequenced',
				values: { workingDirectory: directory, agentPreset: 'pao-chat' },
			}),
		},
	};
	const currentRecord = join(home, '.dsh-session-bridge', instanceId, 'bridge.json');
	const previousRecord = join(previous, 'bridge.json');
	const bridge = await startDiscoveredBridge(host, profile, undefined, home);
	try {
		const current = JSON.parse(await readFile(currentRecord, 'utf8'));
		assert.equal(current.instanceId, instanceId);
		assert.equal(current.workspaceRoot, workspaceRoot);
		assert.equal(current.agentPreset, 'pao-chat');
		assert.equal(current.sessionPrefix, sessionPrefix);
		assert.deepEqual(JSON.parse(await readFile(previousRecord, 'utf8')), current);
		assert.deepEqual(await handshake(current.socketPath), { ok: true, value: current });
		assert.equal((await rpc(current.socketPath, 'session/projections', { request: { sessionId } })).ok, true);
	} finally {
		await bridge.close();
	}
	await assert.rejects(stat(currentRecord), { code: 'ENOENT' });
	await assert.rejects(stat(previousRecord), { code: 'ENOENT' });
	assert.equal((await stat(grants)).isDirectory(), true);
});
