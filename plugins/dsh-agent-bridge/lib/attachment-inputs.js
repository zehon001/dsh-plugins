import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { join } from 'node:path';

export const ATTACHMENT_VERSION = 1;
export const ATTACHMENT_LIMITS = Object.freeze({ maxFiles: 10, maxFileBytes: 65536, maxMessageBytes: 262144,
	maxReadLines: 200, maxReadBytes: 16384 });
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sessions = new Map();
const lifetime = 30 * 60 * 1000;

function service(ctx, name) {
	try { return typeof ctx?.get === 'function' ? ctx.get(name) : ctx?.[name]; }
	catch { return undefined; }
}

export function nativeFileServices(ctx, agent) {
	return { attachments: service(ctx, 'attachments'), fs: service(agent.ctx, 'fs') };
}

function deny(code, message) {
	throw Object.assign(new Error(message), { code });
}

function current(sessionId) {
	const grant = sessions.get(sessionId);
	if (grant && grant.expires <= Date.now()) {
		sessions.delete(sessionId);
		return undefined;
	}
	return grant;
}

export function releaseAttachments(sessionId, requestId) {
	const grant = sessions.get(sessionId);
	if (!grant || (requestId !== undefined && grant.requestId !== requestId)) return { released: false };
	grant.released = true;
	sessions.delete(sessionId);
	return { released: true };
}

export function clearAttachmentSessions(prefix) {
	for (const id of sessions.keys()) if (id.startsWith(prefix)) releaseAttachments(id);
}

function manifest(request) {
	if (typeof request.requestId !== 'string' || !request.requestId.trim() || request.requestId.length > 160
		|| !uuid.test(request.messageId) || !Array.isArray(request.files)
		|| !request.files.length || request.files.length > ATTACHMENT_LIMITS.maxFiles) {
		deny('bridge/invalid-attachments', 'A message and bounded attachment manifest are required');
	}
	let total = 0;
	const ids = new Set();
	const files = request.files.map((item) => {
		if (!item || typeof item !== 'object') deny('bridge/invalid-attachments', 'Attachment metadata is invalid');
		const suffix = item.mimeType === 'text/plain' ? '.txt' : item.mimeType === 'text/markdown' ? '.md' : undefined;
		if (!item || typeof item.attachmentId !== 'string' || !uuid.test(item.attachmentId)
			|| ids.has(item.attachmentId) || !suffix || typeof item.name !== 'string'
			|| item.name.length > 120 || !/^[^/\\\x00-\x1f\x7f]+\.(txt|md)$/.test(item.name)
			|| !item.name.endsWith(suffix) || !Number.isInteger(item.bytes)
			|| item.bytes < 1 || item.bytes > ATTACHMENT_LIMITS.maxFileBytes
			|| typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)
			|| item.path !== `input/${request.messageId}/${item.attachmentId}${suffix}`) {
			deny('bridge/invalid-attachments', 'Attachment metadata or input path is invalid');
		}
		ids.add(item.attachmentId);
		total += item.bytes;
		return { attachmentId: item.attachmentId, name: item.name, mimeType: item.mimeType,
			bytes: item.bytes, sha256: item.sha256, path: item.path };
	});
	if (total > ATTACHMENT_LIMITS.maxMessageBytes) deny('bridge/invalid-attachments', 'Attachments exceed message size');
	return files.sort((a, b) => a.attachmentId.localeCompare(b.attachmentId));
}

async function checkedBytes(cwd, file, signal) {
	signal?.throwIfAborted();
	const parts = file.path.split('/');
	let path = cwd;
	for (const [index, part] of parts.entries()) {
		path = join(path, part);
		const info = await lstat(path);
		if (info.isSymbolicLink() || info.uid !== process.getuid() || await realpath(path) !== path
			|| (index < parts.length - 1 ? !info.isDirectory() || (info.mode & 0o077) !== 0
				: !info.isFile() || info.nlink !== 1 || (info.mode & 0o777) !== 0o400)) {
			deny('bridge/attachment-scope', 'Attachment input is not an owned immutable regular file');
		}
	}
	const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const before = await handle.stat();
		if (!before.isFile() || before.nlink !== 1 || before.uid !== process.getuid()
			|| (before.mode & 0o777) !== 0o400 || before.size !== file.bytes) {
			deny('bridge/attachment-scope', 'Attachment input identity changed');
		}
		const bytes = await handle.readFile({ signal });
		const after = await handle.stat();
		const named = await lstat(path);
		if (bytes.length !== file.bytes || after.size !== before.size || after.mtimeMs !== before.mtimeMs
			|| after.nlink !== 1 || after.uid !== process.getuid() || (after.mode & 0o777) !== 0o400
			|| before.ino !== named.ino || before.dev !== named.dev || await realpath(path) !== path
			|| createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
			deny('bridge/attachment-scope', 'Attachment input integrity changed');
		}
		let text;
		try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
		catch { deny('bridge/invalid-attachments', 'Attachment is not UTF-8 text'); }
		if (!text || /[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) {
			deny('bridge/invalid-attachments', 'Attachment contains unsupported control characters');
		}
		return { bytes, text };
	} finally { await handle.close(); }
}

export async function prepareAttachments(ctx, agent, cwd, request, signal) {
	const files = manifest(request);
	const signature = JSON.stringify({ messageId: request.messageId, files });
	const existing = current(agent.id);
	if (existing) {
		if (existing.requestId !== request.requestId || existing.signature !== signature) {
			deny('bridge/attachment-conflict', 'A different attachment request already owns this Session');
		}
		await existing.ready;
		for (const file of files) await checkedBytes(cwd, file, signal);
		return { version: ATTACHMENT_VERSION, files: existing.receipts };
	}
	const grant = { requestId: request.requestId, signature, cwd, files, receipts: [],
		expires: Date.now() + lifetime, released: false, admitted: false };
	sessions.set(agent.id, grant);
	grant.ready = (async () => {
		for (const file of files) {
			const { bytes } = await checkedBytes(cwd, file, signal);
			if (grant.released) deny('bridge/attachment-scope', 'Attachment grant was revoked');
			const receipt = await ctx.fileUploads.upload(agent, { data: bytes.toString('base64'), name: file.name }, signal);
			if (typeof receipt?.receiptId !== 'string' || receipt.file?.attachmentId !== `sha256:${file.sha256}`
				|| receipt.file?.bytes !== file.bytes) {
				deny('bridge/invalid-attachments', 'Native upload receipt did not match the checked file');
			}
			const providers = nativeFileServices(ctx, agent);
			const hostPath = providers.attachments?.fileHostPath(receipt.file);
			const nativePath = hostPath && providers.fs?.processPathFromHostPath(hostPath);
			if (typeof nativePath !== 'string' || !nativePath) {
				deny('bridge/attachments-unavailable', 'Native attachment does not have a readable execution-world handle');
			}
			file.nativePath = nativePath;
			grant.receipts.push({ attachmentId: file.attachmentId, receiptId: receipt.receiptId,
				name: file.name, bytes: file.bytes, sha256: file.sha256, nativePath });
		}
		if (grant.released) deny('bridge/attachment-scope', 'Attachment grant was revoked');
	})();
	try {
		await grant.ready;
		return { version: ATTACHMENT_VERSION, files: grant.receipts };
	} catch (error) {
		if (sessions.get(agent.id) === grant) releaseAttachments(agent.id);
		throw error;
	}
}

export async function validateAttachmentPrompt(sessionId, requestId, content, signal) {
	const files = content.filter(part => part.type === 'file');
	const grant = current(sessionId);
	if (!files.length && grant?.requestId !== requestId) return;
	if (!grant || grant.requestId !== requestId) deny('bridge/attachment-scope', 'File receipts belong to another request');
	await grant.ready;
	if (files.length !== grant.files.length || new Set(files.map(file => file.receiptId)).size !== files.length
		|| files.some(file => !grant.receipts.some(receipt => receipt.receiptId === file.receiptId))) {
		deny('bridge/attachment-scope', 'Prompt file receipts do not match the current message');
	}
	for (const file of grant.files) await checkedBytes(grant.cwd, file, signal);
	if (grant.released) deny('bridge/attachment-scope', 'Attachment grant was revoked');
}

export function hasAttachments(sessionId) {
	return current(sessionId)?.admitted === true;
}

export function suspendAttachments(sessionId) {
	const grant = current(sessionId);
	if (grant) grant.admitted = false;
}

export function admitAttachments(sessionId, requestId) {
	const grant = current(sessionId);
	if (grant?.requestId === requestId && !grant.released) grant.admitted = true;
}

export async function readAttachment(args, exec) {
	const sessionId = exec?.agent?.id;
	const grant = sessionId && current(sessionId);
	const file = grant?.admitted && grant.files.find(item =>
		(args.attachment_id !== undefined || args.path !== undefined)
		&& (args.attachment_id === undefined || item.attachmentId === args.attachment_id)
		&& (args.path === undefined || item.nativePath === args.path));
	const offset = args.offset ?? 1;
	const limit = args.limit ?? ATTACHMENT_LIMITS.maxReadLines;
	const column = args.column ?? 0;
	if (!file || !Number.isInteger(offset) || offset < 1 || !Number.isInteger(limit)
		|| limit < 1 || limit > ATTACHMENT_LIMITS.maxReadLines || !Number.isInteger(column) || column < 0) {
		deny('bridge/attachment-scope', 'Only the current message attachment and a bounded line window may be read');
	}
	const { text } = await checkedBytes(grant.cwd, file, exec.signal);
	if (current(sessionId) !== grant || grant.released || !grant.admitted) deny('bridge/attachment-scope', 'Attachment grant was revoked');
	const all = text.split(/\r?\n/);
	const lines = [];
	let bytes = 0;
	let nextOffset = offset;
	let nextColumn = column;
	for (let index = offset - 1; index < Math.min(all.length, offset - 1 + limit); index++) {
		const characters = Array.from(all[index]);
		const start = index === offset - 1 ? column : 0;
		if (start > characters.length) deny('bridge/invalid-attachments', 'Read column is past the end of the line');
		let end = start;
		while (end < characters.length) {
			const size = Buffer.byteLength(characters[end], 'utf8');
			if (bytes + size > ATTACHMENT_LIMITS.maxReadBytes) break;
			bytes += size;
			end++;
		}
		if (end === start && start !== characters.length) break;
		lines.push({ number: index + 1, column: start, text: characters.slice(start, end).join('') });
		nextOffset = end < characters.length ? index + 1 : index + 2;
		nextColumn = end < characters.length ? end : 0;
		if (end < characters.length || bytes >= ATTACHMENT_LIMITS.maxReadBytes) break;
	}
	return { attachment_id: file.attachmentId, name: file.name, offset, lines, total_lines: all.length,
		truncated: nextOffset <= all.length, next_offset: nextOffset, next_column: nextColumn };
}
