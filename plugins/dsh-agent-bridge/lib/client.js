window.__ModuleLoader__.load({
	id: 'dsh-agent-bridge',
	factory: (require) => {
		const { createElement: h, useEffect, useState } = require('react');
		const { Button, Switch } = require('@deepseek-ai/dsh-client-ui-primitives');
		const field = 'paoEnabled';
		const en = {
			summary: 'Allow PAO to discover and use dedicated local sessions.',
			enabled: 'Allow local PAO connections',
			version: 'Bridge version {version} · Protocol {protocol}',
			save: 'Save',
			saving: 'Saving…',
			saveFailed: 'Could not save the setting. Reopen this page and try again.',
			loading: 'Reading bridge status…',
			off: 'PAO bridge stopped',
			starting: 'Starting the PAO bridge…',
			stopping: 'Stopping the PAO bridge…',
			listening: 'PAO bridge listening and discoverable',
			legacy: 'Legacy socket listening. Save to publish discovery.',
			failed: 'Could not start or stop the PAO bridge. See the DSH logs.',
			unavailable: 'Bridge status unavailable',
			unsupported: 'This platform does not support the local Unix socket.',
		};
		const zh = {
			summary: '允许本机 PAO 自动发现桥接并连接专用会话。',
			enabled: '允许本机 PAO 连接',
			version: '桥接版本 {version} · 协议 {protocol}',
			save: '保存',
			saving: '正在保存…',
			saveFailed: '保存失败。请重新打开此页后重试。',
			loading: '正在读取桥接状态…',
			off: 'PAO 桥接已停止',
			starting: '正在启动 PAO 桥接…',
			stopping: '正在停止 PAO 桥接…',
			listening: 'PAO 桥接正在监听，可被发现',
			legacy: '旧版专用通道正在监听。保存后即可自动发现。',
			failed: 'PAO 桥接启动或停止失败，请查看 DSH 日志。',
			unavailable: '无法读取桥接状态',
			unsupported: '当前平台不支持本机 Unix socket。',
		};

		function BridgeForm({ t, form, readStatus }) {
			const [draft, setDraft] = useState(undefined);
			const [status, setStatus] = useState(undefined);
			const [saving, setSaving] = useState(false);
			const [failed, setFailed] = useState(false);
			const configured = form?.state.value?.[field];
			const legacy = configured === undefined && status?.state === 'legacy';
			const enabled = draft ?? configured ?? legacy;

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

			const disabled = saving || !form?.state.writable || form.state.status !== 'ready' || status?.state === 'unsupported';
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
					disabled: disabled || (!legacy && (draft === undefined || draft === configured)),
					onClick: save,
				}, t(saving ? 'saving' : 'save'))),
			);
		}

		return {
			inject: ['slots', 'locale', 'connection'],
			apply(ctx) {
				const locale = 'paoBridge';
				ctx.effect(() => ctx.locale.register(locale, { en, zh }), 'PAO bridge settings locale');
				const readStatus = signal => ctx.connection.rpc.call('/api', 'paoBridge/status', { args: {} }, signal);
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
