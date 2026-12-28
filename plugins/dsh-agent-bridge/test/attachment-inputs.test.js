import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stageReaders, claimReaders, installReaders, endReaders } from '../lib/turn-readers.js';
import { admitAttachments, prepareAttachments, readAttachment, releaseAttachments, validateAttachmentPrompt } from '../lib/attachment-inputs.js';

async function fixture(t, content = '第一行\n附件校验：纸鸢七三') {
	const cwd = await realpath(await mkdtemp(join(tmpdir(), 'dsh-input-')));
	const agent = { id: 'session-bridge-' + randomUUID(), ctx: { fs: { processPathFromHostPath: path => path } } };
	const signal = new AbortController().signal;
	t.after(async () => { releaseAttachments(agent.id); await rm(cwd, { recursive: true, force: true }); });
	const messageId = randomUUID(), attachmentId = randomUUID();
	const directory = join(cwd, 'input', messageId);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	const path = `input/${messageId}/${attachmentId}.txt`;
	await writeFile(join(cwd, path), content, { mode: 0o400 });
	const files = [{ attachmentId, name: '验收.txt', mimeType: 'text/plain', path,
		bytes: Buffer.byteLength(content), sha256: createHash('sha256').update(content).digest('hex') }];
	const request = { requestId: randomUUID() + ':1', messageId, files };
	let uploads = 0;
	const ctx = { attachments: { fileHostPath: ref => '/native/attachments/' + ref.attachmentId + '/' + ref.name },
		fileUploads: { upload: async (_agent, { data, name }) => {
		uploads++;
		const bytes = Buffer.from(data, 'base64');
		return { receiptId: randomUUID(), file: { attachmentId: 'sha256:' + createHash('sha256').update(bytes).digest('hex'),
			name, bytes: bytes.length } };
	} } };
	const prepare = (body = request) => prepareAttachments(ctx, agent, cwd, body, signal);
	const execute = (args = {}, who = agent) => readAttachment({ attachment_id: attachmentId, ...args }, { agent: who, signal });
	return { cwd, agent, signal, request, path: join(cwd, path), prepare, execute, uploads: () => uploads };
}

test('native uploads are idempotent; only matching admitted receipts can be read and revoked', async (t) => {
	const f = await fixture(t);
	await assert.rejects(f.execute(), { code: 'bridge/attachment-scope' });
	const [one, two] = await Promise.all([f.prepare(), f.prepare()]);
	assert.deepEqual(one, two);
	assert.equal(f.uploads(), 1);
	await assert.rejects(f.execute(), { code: 'bridge/attachment-scope' });
	const content = one.files.map(file => ({ type: 'file', receiptId: file.receiptId }));
	await assert.rejects(validateAttachmentPrompt(f.agent.id, 'wrong-request', content, f.signal), { code: 'bridge/attachment-scope' });
	await assert.rejects(validateAttachmentPrompt('other-session', f.request.requestId, content, f.signal), { code: 'bridge/attachment-scope' });
	await assert.rejects(validateAttachmentPrompt(f.agent.id, f.request.requestId, [{ type: 'file', receiptId: 'foreign' }], f.signal), { code: 'bridge/attachment-scope' });
	await validateAttachmentPrompt(f.agent.id, f.request.requestId, content, f.signal);
	await assert.rejects(f.execute(), { code: 'bridge/attachment-scope' });
	admitAttachments(f.agent.id, f.request.requestId);
	const result = await f.execute({ offset: 2, limit: 1 });
	assert.equal(result.lines[0].text, '附件校验：纸鸢七三');
	assert.equal(result.truncated, false);
	const native = await f.execute({ attachment_id: undefined, path: one.files[0].nativePath, offset: 2 });
	assert.equal(native.lines[0].text, result.lines[0].text);
	await assert.rejects(f.execute({ attachment_id: undefined, path: '/etc/passwd' }), { code: 'bridge/attachment-scope' });
	await assert.rejects(f.execute({ path: '/another-bot/input.txt' }), { code: 'bridge/attachment-scope' });
	await assert.rejects(f.execute({}, { id: 'another-bot-session' }), { code: 'bridge/attachment-scope' });
	await assert.rejects(f.execute({ attachment_id: randomUUID() }), { code: 'bridge/attachment-scope' });
	await assert.rejects(f.execute({ limit: 201 }), { code: 'bridge/attachment-scope' });
	await assert.rejects(f.prepare({ ...f.request, requestId: 'different' }), { code: 'bridge/attachment-conflict' });
	assert.deepEqual(releaseAttachments(f.agent.id, 'wrong-request'), { released: false });
	assert.deepEqual(releaseAttachments(f.agent.id, f.request.requestId), { released: true });
	await assert.rejects(f.execute(), { code: 'bridge/attachment-scope' });
});

test('reject traversal, wrong MIME, size, hashes, symlinks, hardlinks and mutable inputs', async (t) => {
	for (const mutation of [
		file => ({ ...file, path: '../outside.txt' }),
		file => ({ ...file, name: '../验收.txt' }),
		file => ({ ...file, mimeType: 'text/markdown' }),
		file => ({ ...file, bytes: 65537 }),
		file => ({ ...file, sha256: '0'.repeat(64) }),
	]) {
		const f = await fixture(t);
		await assert.rejects(f.prepare({ ...f.request, files: f.request.files.map(mutation) }));
		assert.equal(f.uploads(), 0);
	}
	for (const kind of ['symlink', 'hardlink', 'mutable', 'parent-symlink']) {
		const f = await fixture(t);
		if (kind === 'mutable') await chmod(f.path, 0o600);
		else if (kind === 'hardlink') await link(f.path, join(f.cwd, 'other.txt'));
		else if (kind === 'symlink') {
			await rm(f.path);
			await writeFile(join(f.cwd, 'other.txt'), 'secret', { mode: 0o400 });
			await symlink(join(f.cwd, 'other.txt'), f.path);
		} else {
			const parent = join(f.cwd, 'input', f.request.messageId);
			await rm(parent, { recursive: true });
			await mkdir(join(f.cwd, 'other'), { mode: 0o700 });
			await symlink(join(f.cwd, 'other'), parent);
		}
		await assert.rejects(f.prepare(), { code: 'bridge/attachment-scope' });
		assert.equal(f.uploads(), 0);
	}
});

test('recheck immutable content on every tool call and fail on changed bytes', async (t) => {
	const f = await fixture(t);
	const prepared = await f.prepare();
	await validateAttachmentPrompt(f.agent.id, f.request.requestId,
		prepared.files.map(file => ({ type: 'file', receiptId: file.receiptId })), f.signal);
	admitAttachments(f.agent.id, f.request.requestId);
	await chmod(f.path, 0o600);
	await writeFile(f.path, 'tampered data');
	await chmod(f.path, 0o400);
	await assert.rejects(f.execute(), { code: 'bridge/attachment-scope' });
});

test('single long UTF-8 lines can be continued through bounded windows without data loss', async (t) => {
	const text = '汉字🙂'.repeat(4000);
	const f = await fixture(t, text);
	const prepared = await f.prepare();
	await validateAttachmentPrompt(f.agent.id, f.request.requestId,
		prepared.files.map(file => ({ type: 'file', receiptId: file.receiptId })), f.signal);
	admitAttachments(f.agent.id, f.request.requestId);
	let offset = 1, column = 0, restored = '';
	for (let calls = 0; calls < 10; calls++) {
		const part = await f.execute({ offset, column });
		const value = part.lines.map(line => line.text).join('');
		assert.ok(Buffer.byteLength(value) <= 16384);
		restored += value;
		if (!part.truncated) break;
		offset = part.next_offset;
		column = part.next_column;
	}
	assert.equal(restored, text);
});

test('native provider lookup uses Cordis get instead of undeclared service property getters', async (t) => {
	const f = await fixture(t);
	const fs = f.agent.ctx.fs;
	f.agent.ctx.get = name => name === 'fs' ? fs : undefined;
	Object.defineProperty(f.agent.ctx, 'fs', { get() { throw new Error('undeclared provider getter'); } });
	// The normal prepare closure retains its host Context; the receiver must resolve the Agent provider safely.
	const result = await f.prepare();
	assert.ok(result.files[0].nativePath.startsWith('/native/attachments/'));
});

test('a prompt can expose both readers, scoped to the matching agent and request only', async t => {
	const f = await fixture(t);
	const { agent, request } = f;
	const { requestId } = request;
	const { files } = await f.prepare();
	const content = files.map(({ receiptId }) => ({ type: 'file', receiptId }));
	await validateAttachmentPrompt(agent.id, requestId, content, f.signal);
	let registry;
	agent.ctx.tools = { include: source => { registry = source; } };
	installReaders(agent, 'attachment', 'history');
	stageReaders({ sessionId: agent.id, requestId, content, history: true });
	assert.deepEqual(registry.getAll(agent), []);
	const message = { source: { kind: 'user', rpcId: requestId } };
	claimReaders({ agent: { id: 'different' }, message });
	assert.deepEqual(registry.getAll(agent), []);
	claimReaders({ agent, message });
	assert.deepEqual(registry.getAll(agent), ['attachment', 'history']);
	assert.deepEqual(registry.getAll({ id: agent.id }), []);
	assert.equal(releaseAttachments(agent.id, requestId).released, true);
	assert.deepEqual(registry.getAll(agent), ['history']);
	endReaders(agent.id);
	assert.deepEqual(registry.getAll(agent), []);
});
