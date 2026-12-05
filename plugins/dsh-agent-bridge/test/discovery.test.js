import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pkg from '../package.json' with { type: 'json' };
import { startDiscoveredBridge } from '../lib/discovery.js';

const ctx = { agentPresets: { register: async () => async () => {} } };

function handshake(socketPath) {
	return new Promise((resolve, reject) => {
		const call = request({ socketPath, method: 'POST', path: '/api/bridge/handshake' }, (response) => {
			response.setEncoding('utf8');
			let body = '';
			response.on('data', (chunk) => { body += chunk; });
			response.on('end', () => resolve(JSON.parse(body).result));
		});
		call.on('error', reject);
		call.end('{"payload":{"args":{}}}');
	});
}

test('discovery follows the Profile and identifies each live listener', {
	skip: typeof process.getuid !== 'function',
}, async (t) => {
	const home = await realpath(await mkdtemp(join(tmpdir(), 'dsh-discovery-')));
	t.after(() => rm(home, { recursive: true, force: true }));
	const primary = { name: 'desktop', dir: join(home, 'first', 'desktop') };
	const other = { name: primary.name, dir: join(home, 'second', 'desktop') };
	await Promise.all([primary, other].map(({ dir }) => mkdir(dir, { mode: 0o700, recursive: true })));
	const record = ({ dir }) => join(home, '.dsh-pao-bridge',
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

	await chmod(join(home, '.dsh-pao-bridge'), 0o755);
	await assert.rejects(start(primary), { code: 'bridge/private-directory' });
});
