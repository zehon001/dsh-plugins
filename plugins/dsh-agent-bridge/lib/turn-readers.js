import { admitHistory, hasHistory, releaseHistory } from './history.js';
import { admitAttachments, hasAttachments, suspendAttachments } from './attachment-inputs.js';

const installed = new WeakSet();
const pending = new Map();

export function hasReaderSupport(agent) {
	return installed.has(agent);
}

// The registry is consulted for each ToolStep. Keep the same definition objects
// from declaration to execution, and never offer a parent's readers to a child.
export function installReaders(agent, attachment, history) {
	const visible = scope => {
		if (scope !== agent) return [];
		const tools = [];
		if (hasAttachments(agent.id)) tools.push(attachment);
		if (hasHistory(agent.id)) tools.push(history);
		return tools;
	};
	agent.ctx.tools.include({
		getAll: visible,
		get: (name, scope) => visible(scope).find(tool => tool.name === name),
	});
	installed.add(agent);
}

export function endReaders(sessionId) {
	releaseHistory(sessionId);
	// Keep the receipt for the client's explicit release acknowledgement.
	suspendAttachments(sessionId);
}

// DSH may capture its first ToolStep before prompt() returns, or queue this
// message behind a different turn. Stage flags only, never the message itself.
export function stageReaders({ sessionId, requestId, history, content }) {
	const files = content.some(part => part.type === 'file');
	if ((!files && history !== true) || !requestId) return () => {};
	const key = sessionId + '/' + requestId;
	if (pending.has(key)) return () => {};
	const remove = () => {
		if (pending.get(key) !== entry) return;
		pending.delete(key);
		clearTimeout(entry.timer);
	};
	const entry = { history: history === true, files, remove, timer: setTimeout(remove, 600_000) };
	entry.timer.unref();
	pending.set(key, entry);
	return remove;
}

export function claimReaders({ agent, message }) {
	const source = message.source;
	if (source?.kind !== 'user' && source?.kind !== 'retry') return;
	endReaders(agent.id);
	if (source.kind !== 'user' || !source.rpcId) return;
	const entry = pending.get(agent.id + '/' + source.rpcId);
	if (!entry) return;
	entry.remove();
	if (entry.files) admitAttachments(agent.id, source.rpcId);
	if (entry.history) admitHistory(agent.id, source.rpcId);
}

export function discardReaders(sessionId) {
	endReaders(sessionId);
	clearStagedReaders(sessionId + '/');
}

export function clearStagedReaders(prefix) {
	for (const [key, entry] of pending) if (key.startsWith(prefix)) entry.remove();
}
