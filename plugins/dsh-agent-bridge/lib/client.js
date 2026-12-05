window.__ModuleLoader__.load({
	id: 'dsh-agent-bridge',
	factory: (require) => {
		const { createElement: h, useEffect, useState } = require('react');
		const { Button, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
		const field = 'localBridgeEnabled';
		const en = {
			summary: 'Let local applications discover the bridge and connect to scoped sessions.',
			enabled: 'Enable local session bridge',
			version: 'Bridge version {version} · Protocol {protocol}',
			save: 'Save',
			saving: 'Saving…',
			saveFailed: 'Could not save the setting. Reopen this page and try again.',
			loading: 'Reading bridge status…',
			off: 'Session bridge stopped',
			starting: 'Starting the session bridge…',
			stopping: 'Stopping the session bridge…',
			listening: 'Session bridge listening and discoverable',
			failed: 'Could not start or stop the session bridge. See the DSH logs.',
			unavailable: 'Bridge status unavailable',
			unsupported: 'This platform does not support the local Unix socket.',
		};
		const zh = {
			summary: '允许本机应用发现桥接并连接授权范围内的会话。',
			enabled: '启用本机会话桥接',
			version: '桥接版本 {version} · 协议 {protocol}',
			save: '保存',
			saving: '正在保存…',
			saveFailed: '保存失败。请重新打开此页后重试。',
			loading: '正在读取桥接状态…',
			off: '会话桥接已停止',
			starting: '正在启动会话桥接…',
			stopping: '正在停止会话桥接…',
			listening: '会话桥接正在监听，可被发现',
			failed: '会话桥接启动或停止失败，请查看 DSH 日志。',
			unavailable: '无法读取桥接状态',
			unsupported: '当前平台不支持本机 Unix socket。',
		};

		function BridgeForm({ t, form, readStatus }) {
			const [draft, setDraft] = useState(undefined);
			const [status, setStatus] = useState(undefined);
			const [saving, setSaving] = useState(false);
			const [failed, setFailed] = useState(false);
			const configured = form?.state.value?.[field];
			const saved = configured ?? status?.enabled;
			const enabled = draft ?? saved ?? false;

			useEffect(() => {
				const lifetime = new AbortController();
				let timer;
				async function refresh() {
					try {
						const result = await readStatus(AbortSignal.any([lifetime.signal, AbortSignal.timeout(2500)]));
						if (!lifetime.signal.aborted) setStatus(result.ok ? result.value : { state: 'unavailable' });
					} catch {
						if (!lifetime.signal.aborted) setStatus({ state: 'unavailable' });
					}
					if (!lifetime.signal.aborted) timer = setTimeout(refresh, 1500);
				}
				void refresh();
				return () => {
					lifetime.abort();
					clearTimeout(timer);
				};
			}, [readStatus, configured]);

			async function save() {
				setSaving(true);
				setFailed(false);
				try {
					if (await form.mutate([{ op: 'set', path: [field], value: enabled }], form.state.revision)) {
						setDraft(undefined);
					} else setFailed(true);
				} catch {
					setFailed(true);
				} finally {
					setSaving(false);
				}
			}

			const disabled = saving || !form?.state.writable || form.state.status !== 'ready'
				|| saved === undefined || status?.state === 'unsupported';
			return h('div', { style: { display: 'grid', gap: 16, maxWidth: 640 } },
				h('div', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 } },
					h('strong', null, t('enabled')),
					h(Switch, {
						label: t('enabled'),
						checked: enabled,
						disabled,
						onChange: (next) => { setDraft(next); setFailed(false); },
					}),
				),
				h('div', { role: 'status' },
					status?.pluginVersion && h('div', null, t('version', {
						version: status.pluginVersion, protocol: status.protocolVersion,
					})),
					h('div', null, t(status?.state ?? 'loading')),
				),
				failed && h('div', { role: 'alert' }, t('saveFailed')),
				h('div', null, h(Button, {
					disabled: disabled || draft === undefined || draft === saved,
					onClick: save,
				}, t(saving ? 'saving' : 'save'))),
			);
		}

		return {
			inject: ['slots', 'locale', 'connection'],
			apply(ctx) {
				const locale = 'sessionBridge';
				ctx.effect(() => ctx.locale.register(locale, { en, zh }), 'Local session bridge settings locale');
				const readStatus = signal => ctx.connection.rpc.call('/api', 'sessionBridge/status', { args: {} }, signal);
				ctx.slots.inject('plugins.row.config', () => ctx.slots.register({
					name: 'plugins.row.config',
					key: 'dsh-agent-bridge#dsh-agent-bridge',
					locale,
				}, ({ view, ...props }) => view === 'summary'
					? props.t('summary')
					: h(BridgeForm, { ...props, readStatus })));
			},
		};
	},
});
