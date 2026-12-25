// ---------------------------------------------------------------------------
// dsh-agent-bridge/lib/catalog.js
//
// DSH 本机能力目录（模型 / 思考强度 / 权限预设）——HTTP GET /capabilities 的
// 数据源。优先使用 DSH 的实时模型目录；旧版宿主回退到 settings.yaml。
//   - ~/.dsh/profiles/<profile>/cordis.patch.yml
//                                     dsh-permission-presets（权限预设 + 默认值）
//
// 零依赖低配 YAML 行解析；解析失败各自兜底为空表（链路不因此报错）。
// ---------------------------------------------------------------------------

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** DSH 根目录（DSH_HOME 覆盖；缺省 ~/.dsh） */
function dshHome() {
	return process.env.DSH_HOME?.trim() || path.join(os.homedir(), '.dsh');
}

/**
 * 解析 settings.yaml 的模型目录（llm-pi-ai.providers.*.models[]）：
 * 逐行缩进扫描——`models:` 开块，`- id:` 开新条目，条目内收集 name 与
 * reasoningEfforts 的键（低配 YAML，无依赖；解析失败返回空表由调用方兜底）。
 */
export function parseDshModelCatalog(text) {
	const out = [];
	let provider = '';
	let modelsIndent = null;
	let current = null;
	let inEfforts = false;
	for (const raw of text.split(/\r?\n/)) {
		if (!raw.trim() || raw.trim().startsWith('#')) continue;
		const indent = raw.length - raw.trimStart().length;
		const line = raw.trim();
		const isBareKey = /^([A-Za-z][\w-]*):\s*$/.exec(line);
		const bareKey = isBareKey ? isBareKey[1] : '';
		const isProviderKey = bareKey !== '' && modelsIndent === null && !['llm-pi-ai', 'providers', 'models'].includes(bareKey);
		if (isProviderKey) provider = bareKey;
		if (modelsIndent === null) {
			if (/^models:\s*$/.test(line)) modelsIndent = indent;
			continue;
		}
		if (/^-\s+id:\s*(.+)$/.test(line) && indent === modelsIndent + 2) {
			const id = /-\s+id:\s*(.+)$/.exec(line)[1].trim();
			current = { id, name: '', efforts: [], provider };
			inEfforts = false;
			out.push(current);
			continue;
		}
		if (indent <= modelsIndent) {
			if (/^models:\s*$/.test(line)) continue;
			modelsIndent = null;
			current = null;
			inEfforts = false;
			continue;
		}
		if (!current) continue;
		const nameMatch = /^name:\s*(.+)$/.exec(line);
		if (nameMatch && !inEfforts) {
			current.name = nameMatch[1].trim();
			continue;
		}
		if (/^reasoningEfforts:\s*$/.test(line)) {
			inEfforts = true;
			continue;
		}
		if (inEfforts) {
			const effortMatch = /^"?([A-Za-z][\w-]*)"?:\s/.exec(line);
			if (effortMatch) {
				current.efforts.push(effortMatch[1]);
				continue;
			}
			inEfforts = false;
		}
	}
	return out;
}

/**
 * 解析 profile cordis.patch.yml 的权限预设（dsh-permission-presets 条目的
 * presets 键列表 + defaultPreset）。
 */
export function parseDshPermissionConfig(text) {
	const lines = text.split(/\r?\n/);
	let scope = false;
	let pendingName = false;
	let presetsIndent = null;
	const presets = [];
	let defaultPreset = '';
	for (const raw of lines) {
		const indent = raw.length - raw.trimStart().length;
		const line = raw.trim();
		if (!scope) {
			if (/^-\s+id:\s*@deepseek-ai\/dsh-permission-presets\s*$/.test(line)) scope = true;
			else if (/^-\s+id:/.test(line)) pendingName = true;
			else if (pendingName && /^name:\s*"?.*dsh-permission-presets/.test(line)) scope = true;
			else if (line !== '') pendingName = false;
			continue;
		}
		if (/^-\s+id:/.test(line)) break;
		if (presetsIndent === null) {
			if (/^presets:\s*$/.test(line)) presetsIndent = indent;
			continue;
		}
		if (/^defaultPreset:/.test(line)) break;
		const key = /^([\w-]+):\s*$/.exec(line);
		if (key && indent === presetsIndent + 2) presets.push(key[1]);
		else if (indent <= presetsIndent) break;
	}
	for (const raw of lines) {
		const m = /^defaultPreset:\s*(.+)$/.exec(raw.trim());
		if (m) {
			defaultPreset = m[1].trim().replace(/^['"]|['"]$/g, '');
			break;
		}
	}
	return { presets, defaultPreset };
}

function legacyModels(home) {
	try {
		return parseDshModelCatalog(
			fs.readFileSync(path.join(home, 'settings.yaml'), 'utf8'),
		).map((model) => ({ ...model, name: model.name || model.id }));
	} catch {
		return [];
	}
}

// DSH 0.3 moved the live catalog to the models service. Never replace a failed lookup with stale routes.
export async function liveModelCatalog(ctx) {
	const models = ctx.get?.('modelController');
	if (models) return models.catalog();
	if (typeof ctx.sessionController.modelCatalog === 'function') return ctx.sessionController.modelCatalog();
	return null;
}

/** 模型列表与默认值取自同一份宿主目录。 */
export async function readCapabilityCatalog(ctx) {
	const profile = ctx.get?.('profileContext');
	const home = profile?.home ?? dshHome();
	const live = await liveModelCatalog(ctx);
	const models = live === null
		? legacyModels(home)
		: live.groups.filter(({ id }) => live.routableProviders.includes(id))
			.flatMap(({ id: provider, models: entries }) => entries.map((model) => ({
				id: model.id,
				name: model.name || model.id,
				provider,
				efforts: model.reasoning?.efforts.map(({ id }) => id) ?? [],
			})));
	let permissions = [];
	let defaultPreset = '';
	try {
		const patch = profile?.patchPath ?? path.join(home, 'profiles', 'desktop', 'cordis.patch.yml');
		const perm = parseDshPermissionConfig(fs.readFileSync(patch, 'utf8'));
		permissions = perm.presets;
		defaultPreset = perm.defaultPreset;
	} catch {
		/* profile 不可读：权限预设留空 */
	}
	return {
		at: Date.now(),
		models,
		reasoningLevels: [...new Set(models.flatMap(({ efforts }) => efforts))],
		permissions,
		defaults: {
			model: (live === null ? models[0]?.id : live.default?.model) ?? '',
			reasoning: (live === null ? models[0]?.efforts[0] : live.default?.reasoningEffort) ?? '',
			permission: defaultPreset,
		},
	};
}
