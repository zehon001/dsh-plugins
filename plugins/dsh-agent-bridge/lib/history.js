// A reverse call over the existing scoped socket. No database, paths or client URLs.
const sessions = new Map();

function denied() {
	return Object.assign(new Error('History is unavailable outside the current authorized turn'), { code: 'bridge/history-scope' });
}

export function hasHistory(sessionId) {
	return sessions.has(sessionId);
}

export function releaseHistory(sessionId) {
	const current = sessions.get(sessionId);
	if (!current) return;
	sessions.delete(sessionId);
	clearTimeout(current.timeout);
	for (const call of current.pending.values()) call.finish();
}

export function clearHistory(prefix) {
	for (const id of sessions.keys()) if (id.startsWith(prefix)) releaseHistory(id);
}

export function admitHistory(sessionId, requestId) {
	releaseHistory(sessionId);
	const timeout = setTimeout(() => releaseHistory(sessionId), 600_000);
	timeout.unref();
	sessions.set(sessionId, { requestId, pending: new Map(), timeout });
}

export async function readHistory(args, exec) {
	const current = sessions.get(exec?.agent?.id);
	const { query = '', cursor = '' } = args;
	const { callId, signal } = exec;
	if (!current || signal?.aborted || typeof callId !== 'string' || !callId || current.pending.has(callId)
		|| current.pending.size >= 4 || Object.keys(args).some(key => !['query', 'cursor'].includes(key))
		|| typeof query !== 'string' || [...query].length > 120
		|| typeof cursor !== 'string' || (cursor && !/^[1-9]\d{0,17}:\d{1,9}$/.test(cursor))) throw denied();
	return new Promise((resolve, reject) => {
		const abort = () => finish();
		const timeout = setTimeout(abort, 15_000);
		function finish(response) {
			clearTimeout(timeout);
			signal?.removeEventListener('abort', abort);
			current.pending.delete(callId);
			if (response === undefined) reject(denied());
			else resolve(response);
		}
		current.pending.set(callId, { args: { callId, query, cursor }, finish });
		signal?.addEventListener('abort', abort, { once: true });
	});
}

export function pendingHistory(sessionId, requestId) {
	const current = sessions.get(sessionId);
	if (!current || current.requestId !== requestId) return [];
	return Array.from(current.pending.values(), call => call.args);
}

export function answerHistory({ sessionId, requestId, callId, response }) {
	const current = sessions.get(sessionId);
	const call = current?.pending.get(callId);
	if (!call || current.requestId !== requestId || !response || typeof response !== 'object'
		|| Buffer.byteLength(JSON.stringify(response)) > 32768) return { delivered: false };
	call.finish(response);
	return { delivered: true };
}
