/* ============================================================
 * API 地址切换（SillyTavern 扩展）
 * 保存多个主聊天 API 地址并一键切换：只改地址，不改预设。
 * 切换预设后自动恢复用户选中的地址（可关闭）。
 * 适配 SillyTavern 1.15.0 / 1.19.x，桌面端与移动端自适应。
 * ============================================================ */

const MODULE_NAME = 'api-url-switcher';
const SETTINGS_KEY = 'apiUrlSwitcher';
const FALLBACK_STORAGE_KEY = 'st-api-url-switcher-state-v1';
const WAND_ITEM_ID = 'st_api_url_switcher_wand_item';
const OVERLAY_ID = 'st_api_url_switcher_overlay';

// 1.15.0 中支持反向代理的聊天补全来源；优先从页面 data-source 自动识别，兼容后续版本新增来源
const REVERSE_PROXY_FALLBACK_SOURCES = ['openai', 'claude', 'mistralai', 'makersuite', 'vertexai', 'deepseek', 'xai'];
const MODEL_SETTING_CONFIG = {
    custom: { setting: 'custom_model', selector: '#custom_model_id' },
    openai: { setting: 'openai_model', selector: '#model_openai_select' },
    claude: { setting: 'claude_model', selector: '#model_claude_select' },
    makersuite: { setting: 'google_model', selector: '#model_google_select' },
    vertexai: { setting: 'vertexai_model', selector: '#model_vertexai_select' },
    deepseek: { setting: 'deepseek_model', selector: '#model_deepseek_select' },
    xai: { setting: 'xai_model', selector: '#model_xai_select' },
    mistralai: { setting: 'mistralai_model', selector: '#model_mistralai_select' },
};
// 酒馆状态检查接口能返回模型列表的反向代理来源（Claude / Vertex AI 在酒馆里本身不提供模型拉取）
const FETCHABLE_REVERSE_PROXY_SOURCES = ['openai', 'mistralai', 'makersuite', 'deepseek', 'xai'];
const CUSTOM_SECRET_KEY = 'api_key_custom';
// 1.15.0 使用 #openai_proxy_password，1.19.x 改为 #openai_proxy_access_key
const PROXY_PASSWORD_SELECTORS = ['#openai_proxy_password', '#openai_proxy_access_key'];

let initialized = false;
let isApplying = false;
let formModels = [];
let formModelFetching = false;
let formFetchSeq = 0;
let restoreTimer = null;
let refreshTimer = null;
let wandRetryTimer = null;
let pendingDeleteId = null;
let pendingDeleteTimer = null;
let formMode = 'add';
let editingId = null;
let bodyOverflowBeforeOpen = '';
let previousFocus = null;

/* ---------------------------- 基础工具 ---------------------------- */

function getContext() {
    try {
        return globalThis.SillyTavern?.getContext?.() ?? null;
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 获取 SillyTavern 上下文失败`, error);
        return null;
    }
}

function getOaiSettings(ctx) {
    return ctx?.chatCompletionSettings ?? ctx?.oai_settings ?? ctx?.chat_completion_settings ?? null;
}

function getMainApi(ctx) {
    const fromContext = ctx?.mainApi;
    if (typeof fromContext === 'string' && fromContext) {
        return fromContext;
    }
    const select = document.getElementById('main_api');
    return select && typeof select.value === 'string' ? select.value : '';
}

function getChatSource(ctx) {
    const oai = getOaiSettings(ctx);
    const fromSettings = oai && typeof oai.chat_completion_source === 'string' ? oai.chat_completion_source : '';
    if (fromSettings) {
        return fromSettings;
    }
    const select = document.getElementById('chat_completion_source');
    return select && typeof select.value === 'string' ? select.value : '';
}

function getSourceLabel(source) {
    if (!source) {
        return '未知';
    }
    try {
        const select = document.getElementById('chat_completion_source');
        const option = select ? Array.from(select.options).find(item => item.value === source) : null;
        const text = option?.textContent?.trim();
        if (text) {
            return text;
        }
    } catch {
        // 忽略读取失败，使用原始值
    }
    return source;
}

function detectReverseProxySourcesFromDom() {
    const input = document.getElementById('openai_reverse_proxy');
    const holder = input?.closest?.('[data-source]');
    const attr = holder?.getAttribute?.('data-source');
    if (!attr) {
        return null;
    }
    const list = attr.split(',').map(item => item.trim()).filter(Boolean);
    return list.length ? list : null;
}

function getUrlTarget(ctx = getContext()) {
    const source = getChatSource(ctx);
    const sourceLabel = getSourceLabel(source);

    if (source === 'custom') {
        return {
            source,
            sourceLabel,
            supported: true,
            field: 'custom_url',
            selector: '#custom_api_url_text',
        };
    }

    const proxySources = detectReverseProxySourcesFromDom() || REVERSE_PROXY_FALLBACK_SOURCES;
    if (source && proxySources.includes(source)) {
        return {
            source,
            sourceLabel,
            supported: true,
            field: 'reverse_proxy',
            selector: '#openai_reverse_proxy',
        };
    }

    return {
        source,
        sourceLabel,
        supported: false,
        field: '',
        selector: '',
    };
}

function getCurrentUrl(ctx, target = getUrlTarget(ctx)) {
    if (!target || !target.supported) {
        return '';
    }
    const input = document.querySelector(target.selector);
    if (input && typeof input.value === 'string') {
        return normalizeUrl(input.value);
    }
    const oai = getOaiSettings(ctx);
    return normalizeUrl(oai?.[target.field]);
}

function getPresetName(ctx) {
    const select = document.getElementById('settings_preset_openai');
    const text = select?.selectedOptions?.[0]?.textContent?.trim();
    if (text) {
        return text;
    }
    const name = getOaiSettings(ctx)?.preset_settings_openai;
    return name ? String(name) : '—';
}

function normalizeUrl(url) {
    return String(url ?? '').trim();
}

function isValidHttpUrl(url) {
    try {
        const parsed = new URL(url);
        return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && !!parsed.hostname;
    } catch {
        return false;
    }
}

function hostLabel(url) {
    try {
        const parsed = new URL(url);
        return parsed.hostname + (parsed.port ? `:${parsed.port}` : '');
    } catch {
        return '';
    }
}

function createId() {
    try {
        if (globalThis.crypto?.randomUUID) {
            return globalThis.crypto.randomUUID();
        }
    } catch {
        // 忽略，走兜底
    }
    return `entry-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

function toast(kind, message) {
    const toastr = globalThis.toastr;
    if (toastr && typeof toastr[kind] === 'function') {
        toastr[kind](message);
        return;
    }
    if (kind === 'error' || kind === 'warning') {
        console.warn(`[${MODULE_NAME}] ${message}`);
    } else {
        console.log(`[${MODULE_NAME}] ${message}`);
    }
}

/* ---------------------------- 数据存储 ---------------------------- */

function createDefaultState() {
    return {
        entries: [],
        activeId: null,
        restoreOnPresetChange: true,
    };
}

function normalizeEntry(raw) {
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const id = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : '';
    const url = typeof raw.url === 'string' ? raw.url.trim() : '';
    if (!id || !url) {
        return null;
    }
    const rawName = typeof raw.name === 'string' ? raw.name.trim() : '';
    const name = rawName || hostLabel(url) || '未命名地址';
    const entry = { id, name, url };

    if (raw.field === 'custom_url' || raw.field === 'reverse_proxy') {
        entry.field = raw.field;
    }
    if (typeof raw.source === 'string' && raw.source.trim()) {
        entry.source = raw.source.trim();
    }
    // 反向代理的 KEY 与酒馆一致，保存在 Proxy Password 设置里
    if (typeof raw.apiKey === 'string' && raw.apiKey) {
        entry.apiKey = raw.apiKey;
    }
    // 自定义 API 的 KEY 保存在酒馆后端密钥里，这里只记录密钥 ID
    if (typeof raw.secretId === 'string' && raw.secretId) {
        entry.secretId = raw.secretId;
    }
    if (typeof raw.keyHint === 'string' && raw.keyHint) {
        entry.keyHint = raw.keyHint;
    }
    if (Array.isArray(raw.models)) {
        entry.models = Array.from(new Set(
            raw.models
                .filter(model => typeof model === 'string' && model.trim())
                .map(model => model.trim()),
        )).sort((a, b) => a.localeCompare(b));
    }
    if (typeof raw.model === 'string' && raw.model.trim()) {
        entry.model = raw.model.trim();
    }
    if (typeof raw.modelsFetchedAt === 'number' && Number.isFinite(raw.modelsFetchedAt)) {
        entry.modelsFetchedAt = raw.modelsFetchedAt;
    }

    return entry;
}

function normalizeStateObject(raw) {
    const state = raw && typeof raw === 'object' ? raw : createDefaultState();
    state.entries = Array.isArray(state.entries) ? state.entries.map(normalizeEntry).filter(Boolean) : [];
    state.activeId = typeof state.activeId === 'string' && state.activeId ? state.activeId : null;
    if (state.activeId && !state.entries.some(entry => entry.id === state.activeId)) {
        state.activeId = null;
    }
    state.restoreOnPresetChange = typeof state.restoreOnPresetChange === 'boolean' ? state.restoreOnPresetChange : true;
    return state;
}

function getState(ctx = getContext()) {
    const ext = ctx?.extensionSettings;
    if (ext && typeof ext === 'object') {
        if (!ext[SETTINGS_KEY] || typeof ext[SETTINGS_KEY] !== 'object') {
            ext[SETTINGS_KEY] = createDefaultState();
        }
        return normalizeStateObject(ext[SETTINGS_KEY]);
    }

    // 兜底：若某个版本未提供 extensionSettings，则退回 localStorage/内存
    if (!globalThis.__stUasMemoryState) {
        try {
            const parsed = JSON.parse(globalThis.localStorage?.getItem(FALLBACK_STORAGE_KEY) || 'null');
            globalThis.__stUasMemoryState = parsed && typeof parsed === 'object' ? parsed : createDefaultState();
        } catch {
            globalThis.__stUasMemoryState = createDefaultState();
        }
    }
    return normalizeStateObject(globalThis.__stUasMemoryState);
}

function saveState(ctx = getContext()) {
    const ext = ctx?.extensionSettings;
    if (ext) {
        try {
            if (typeof ctx?.saveSettingsDebounced === 'function') {
                ctx.saveSettingsDebounced();
            } else if (typeof ctx?.saveSettings === 'function') {
                ctx.saveSettings();
            }
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 保存设置失败`, error);
        }
        return;
    }
    try {
        globalThis.localStorage?.setItem(FALLBACK_STORAGE_KEY, JSON.stringify(globalThis.__stUasMemoryState));
    } catch {
        // 忽略
    }
}

/* ---------------------------- KEY 与模型 ---------------------------- */

function getApiRequestHeaders(ctx = getContext()) {
    try {
        if (ctx && typeof ctx.getRequestHeaders === 'function') {
            return ctx.getRequestHeaders();
        }
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 获取请求头失败`, error);
    }
    return { 'Content-Type': 'application/json' };
}

function makeKeyHint(key) {
    const value = String(key ?? '').trim();
    if (!value) {
        return '';
    }
    return value.length <= 4 ? value : value.slice(-4);
}

function entryHasBoundKey(entry) {
    return !!(entry && (entry.apiKey || entry.secretId));
}

function getEntryModelName(entry) {
    if (!entry) {
        return '';
    }
    const models = Array.isArray(entry.models) ? entry.models : [];
    if (typeof entry.model === 'string' && entry.model.trim()) {
        return entry.model.trim();
    }
    return models[0] || '';
}

function getEntrySource(entry) {
    if (entry?.source) {
        return entry.source;
    }
    return entry?.field === 'custom_url' ? 'custom' : '';
}

function getModelConfigForTarget(entry, target) {
    if (!target?.supported) {
        return null;
    }
    const entrySource = getEntrySource(entry);
    if (entrySource && target.source && entrySource !== target.source) {
        return null;
    }
    return MODEL_SETTING_CONFIG[entrySource || target.source] || null;
}

function getCurrentModelForTarget(ctx, target) {
    const config = MODEL_SETTING_CONFIG[target?.source] || null;
    if (!config) {
        return '';
    }
    const input = document.querySelector(config.selector);
    if (input && typeof input.value === 'string' && input.value.trim()) {
        return input.value.trim();
    }
    const value = getOaiSettings(ctx)?.[config.setting];
    return typeof value === 'string' ? value.trim() : '';
}

function applyEntryModel(ctx, entry, target) {
    const model = getEntryModelName(entry);
    if (!model) {
        return { ok: true, skipped: true };
    }
    const config = getModelConfigForTarget(entry, target);
    if (!config) {
        return { ok: true, skipped: true };
    }
    const oai = getOaiSettings(ctx);
    if (oai) {
        oai[config.setting] = model;
    }
    const input = document.querySelector(config.selector);
    if (input) {
        if (input instanceof HTMLSelectElement && !Array.from(input.options).some(option => option.value === model)) {
            const option = document.createElement('option');
            option.value = model;
            option.textContent = model;
            input.appendChild(option);
        }
        if ('value' in input && input.value !== model) {
            input.value = model;
        }
        try {
            input.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {
            // 忽略
        }
        try {
            input.dispatchEvent(new Event('change', { bubbles: true }));
        } catch {
            // 忽略
        }
    }
    if (config.setting === 'custom_model') {
        const select = document.getElementById('model_custom_select');
        if (select instanceof HTMLSelectElement
            && select.value !== model
            && Array.from(select.options).some(option => option.value === model)) {
            select.value = model;
            try {
                select.dispatchEvent(new Event('change', { bubbles: true }));
            } catch {
                // 忽略
            }
        }
    }
    return { ok: true, applied: true };
}

async function readCustomSecretState(ctx) {
    try {
        const response = await fetch('/api/secrets/read', {
            method: 'POST',
            headers: getApiRequestHeaders(ctx),
            cache: 'no-store',
        });
        if (!response.ok) {
            return null;
        }
        return await response.json();
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 读取酒馆密钥状态失败`, error);
        return null;
    }
}

async function writeCustomSecret(ctx, value, label) {
    const response = await fetch('/api/secrets/write', {
        method: 'POST',
        headers: getApiRequestHeaders(ctx),
        body: JSON.stringify({ key: CUSTOM_SECRET_KEY, value, label }),
    });
    if (!response.ok) {
        throw new Error(`保存 KEY 失败（HTTP ${response.status}）`);
    }
    const data = await response.json();
    if (!data?.id) {
        throw new Error('保存 KEY 失败：酒馆没有返回密钥 ID');
    }
    return data.id;
}

async function rotateCustomSecret(ctx, id) {
    try {
        const response = await fetch('/api/secrets/rotate', {
            method: 'POST',
            headers: getApiRequestHeaders(ctx),
            body: JSON.stringify({ key: CUSTOM_SECRET_KEY, id }),
        });
        return response.ok;
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 切换自定义 API KEY 失败`, error);
        return false;
    }
}

async function deleteCustomSecret(ctx, id) {
    if (!id) {
        return;
    }
    try {
        await fetch('/api/secrets/delete', {
            method: 'POST',
            headers: getApiRequestHeaders(ctx),
            body: JSON.stringify({ key: CUSTOM_SECRET_KEY, id }),
        });
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 删除临时 KEY 失败`, error);
    }
}

async function deleteInactiveCustomSecret(ctx, id) {
    if (!id) {
        return;
    }
    try {
        const state = await readCustomSecretState(ctx);
        const list = state?.[CUSTOM_SECRET_KEY];
        const secret = Array.isArray(list) ? list.find(item => item.id === id) : null;
        if (!secret || secret.active) {
            return;
        }
        await deleteCustomSecret(ctx, id);
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 清理旧 KEY 失败`, error);
    }
}

function applyProxyPassword(ctx, value) {
    const next = String(value ?? '');
    const oai = getOaiSettings(ctx);
    if (oai) {
        oai.proxy_password = next;
    }
    for (const selector of PROXY_PASSWORD_SELECTORS) {
        const input = document.querySelector(selector);
        if (!input || input.value === next) {
            continue;
        }
        input.value = next;
        try {
            input.dispatchEvent(new Event('input', { bubbles: true }));
        } catch {
            // 忽略
        }
    }
}

async function applyEntryKey(ctx, entry, target) {
    if (!entry || !target?.supported) {
        return { ok: true, skipped: true };
    }
    if (entry.field && entry.field !== target.field) {
        return { ok: true, skipped: true };
    }
    const keyKind = entry.field || target.field;

    if (keyKind === 'custom_url') {
        if (!entry.secretId) {
            return { ok: true, skipped: true };
        }
        const secretState = await readCustomSecretState(ctx);
        const list = secretState?.[CUSTOM_SECRET_KEY];
        if (!Array.isArray(list) || !list.some(secret => secret.id === entry.secretId)) {
            return { ok: false, reason: 'missing' };
        }
        const ok = await rotateCustomSecret(ctx, entry.secretId);
        return ok ? { ok: true } : { ok: false, reason: 'rotate' };
    }

    if (keyKind === 'reverse_proxy') {
        if (typeof entry.apiKey === 'string' && entry.apiKey) {
            applyProxyPassword(ctx, entry.apiKey);
            return { ok: true };
        }
    }

    return { ok: true, skipped: true };
}

function extractModelIds(payload) {
    let raw = [];
    if (Array.isArray(payload?.data)) {
        raw = payload.data;
    } else if (Array.isArray(payload?.data?.data)) {
        raw = payload.data.data;
    } else if (Array.isArray(payload)) {
        raw = payload;
    }
    const ids = [];
    for (const item of raw) {
        const id = typeof item === 'string' ? item : item?.id;
        if (typeof id === 'string' && id.trim()) {
            ids.push(id.trim());
        }
    }
    return Array.from(new Set(ids)).sort((a, b) => a.localeCompare(b));
}

function resolveEntryFetchContext(ctx, entry) {
    const currentTarget = getUrlTarget(ctx);
    let field = entry.field || (currentTarget.supported ? currentTarget.field : '');
    let source = entry.source || (currentTarget.supported ? currentTarget.source : '');
    if (!field) {
        if (source === 'custom') {
            field = 'custom_url';
        } else if (source) {
            field = 'reverse_proxy';
        }
    }
    if (field === 'custom_url') {
        source = 'custom';
    }
    return { field, source };
}

function canFetchModelsForContext(field, source) {
    if (field === 'custom_url' || source === 'custom') {
        return true;
    }
    return FETCHABLE_REVERSE_PROXY_SOURCES.includes(source);
}

async function fetchModelsForEntry(ctx, entry) {
    const { field, source } = resolveEntryFetchContext(ctx, entry);
    if (!entry?.url) {
        throw new Error('请先填写 API 地址');
    }
    if (!isValidHttpUrl(entry.url)) {
        throw new Error('地址格式不正确，需要以 http:// 或 https:// 开头');
    }
    const oai = getOaiSettings(ctx);
    const isCustom = field === 'custom_url' || source === 'custom';
    if (!isCustom && !canFetchModelsForContext(field, source)) {
        throw new Error(`当前 API 类型「${getSourceLabel(source)}」不支持自动拉取模型`);
    }

    const body = {
        chat_completion_source: isCustom ? 'custom' : source,
        reverse_proxy: '',
        proxy_password: '',
    };
    if (isCustom) {
        body.custom_url = entry.url;
        if (oai && oai.custom_include_headers !== undefined) {
            body.custom_include_headers = oai.custom_include_headers;
        }
        if (!entry.secretId) {
            throw new Error('该条目未绑定 KEY，请先填写 API Key 后再拉取模型');
        }
        body.secret_id = entry.secretId;
    } else {
        body.reverse_proxy = entry.url;
        // 不使用酒馆当前生效的 Proxy Password，未绑定时按空 KEY 请求该条目自己的地址
        body.proxy_password = entry.apiKey || '';
    }

    let previousActiveId = null;
    let rotated = false;
    if (isCustom && entry.secretId) {
        const secretState = await readCustomSecretState(ctx);
        const list = secretState?.[CUSTOM_SECRET_KEY];
        if (!Array.isArray(list) || !list.some(secret => secret.id === entry.secretId)) {
            throw new Error('绑定的 KEY 在酒馆里不存在了，请重新编辑绑定');
        }
        const active = list.find(secret => secret.active);
        previousActiveId = active?.id || null;
        if (previousActiveId !== entry.secretId) {
            const ok = await rotateCustomSecret(ctx, entry.secretId);
            if (!ok) {
                throw new Error('切换 KEY 失败');
            }
            rotated = true;
        }
    }

    try {
        const response = await fetch('/api/backends/chat-completions/status', {
            method: 'POST',
            headers: getApiRequestHeaders(ctx),
            body: JSON.stringify(body),
            cache: 'no-cache',
        });
        if (!response.ok) {
            throw new Error(`接口返回 HTTP ${response.status}（请检查地址、KEY 或网络）`);
        }
        const payload = await response.json();
        if (payload?.error) {
            throw new Error('接口没有返回模型列表（请检查 KEY、地址或该 API 类型是否支持）');
        }
        const ids = extractModelIds(payload);
        if (!ids.length) {
            throw new Error('接口返回了 0 个模型');
        }
        return ids;
    } finally {
        if (rotated && previousActiveId && previousActiveId !== entry.secretId) {
            try {
                await rotateCustomSecret(ctx, previousActiveId);
            } catch {
                // 忽略恢复失败
            }
        }
    }
}

/* ---------------------------- 核心逻辑 ---------------------------- */

async function applyEntryById(id, options = {}) {
    const ctx = getContext();
    if (!ctx) {
        return false;
    }
    const state = getState(ctx);
    const entry = state.entries.find(item => item.id === id);
    if (!entry) {
        return false;
    }

    if (getMainApi(ctx) !== 'openai') {
        if (!options.silent) {
            toast('warning', '请先把主 API 切换为 Chat Completion（聊天补全）');
        }
        return false;
    }

    const target = getUrlTarget(ctx);
    if (!target.supported) {
        if (!options.silent) {
            toast('warning', `当前 API 类型「${target.sourceLabel}」不支持切换地址`);
        }
        return false;
    }

    const fieldMismatch = !!(entry.field && entry.field !== target.field);
    let keyResult = { ok: true, skipped: true };
    try {
        keyResult = await applyEntryKey(ctx, entry, target);
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 应用 KEY 失败`, error);
        keyResult = { ok: false, reason: 'error' };
    }
    if (!keyResult.ok && !options.silent) {
        toast('warning', keyResult.reason === 'missing'
            ? `已切换地址，但「${entry.name}」绑定的 KEY 在酒馆里不存在，请重新编辑绑定`
            : `已切换地址，但「${entry.name}」的 KEY 切换失败，请检查酒馆连接`);
    } else if (fieldMismatch && !options.silent) {
        const mismatchParts = [];
        if (entryHasBoundKey(entry)) {
            mismatchParts.push('KEY');
        }
        if (getEntryModelName(entry)) {
            mismatchParts.push('模型');
        }
        if (mismatchParts.length) {
            toast('info', `地址已切换；该条目的 ${mismatchParts.join(' 和 ')} 属于另一种 API 类型，未自动切换`);
        }
    }

    const latestState = getState(ctx);
    const latestEntry = latestState.entries.find(item => item.id === id);
    if (!latestEntry) {
        return false;
    }
    const url = normalizeUrl(latestEntry.url);
    const oai = getOaiSettings(ctx);
    const input = document.querySelector(target.selector);

    isApplying = true;
    try {
        if (oai) {
            oai[target.field] = url;
            if (!latestEntry.field) {
                latestEntry.field = target.field;
            }
            if (!latestEntry.source && target.source) {
                latestEntry.source = target.source;
            }
        }
        if (input) {
            input.value = url;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        if (options.applyModel !== false) {
            applyEntryModel(ctx, latestEntry, target);
        }
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 应用地址失败`, error);
        isApplying = false;
        return false;
    }
    isApplying = false;

    latestState.activeId = latestEntry.id;
    saveState(ctx);

    if (options.reconnect !== false) {
        reconnectChatApi(ctx);
    }

    refreshUI();
    return true;
}

function reconnectChatApi(ctx) {
    if (getMainApi(ctx) !== 'openai') {
        return;
    }
    const button = document.getElementById('api_button_openai');
    if (!button) {
        return;
    }
    // 等输入框的 input 处理逻辑先执行完，再触发连接
    setTimeout(() => {
        try {
            button.click();
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 自动重连失败`, error);
        }
    }, 50);
}

function restoreActiveUrl() {
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const state = getState(ctx);
    if (!state.restoreOnPresetChange || !state.activeId) {
        return;
    }
    if (getMainApi(ctx) !== 'openai') {
        return;
    }
    const entry = state.entries.find(item => item.id === state.activeId);
    if (!entry) {
        return;
    }
    const target = getUrlTarget(ctx);
    if (!target.supported) {
        return;
    }
    const current = getCurrentUrl(ctx, target);
    const urlMatches = normalizeUrl(current) === normalizeUrl(entry.url);
    const keyApplicable = entryHasBoundKey(entry) && (!entry.field || entry.field === target.field);
    if (urlMatches && !keyApplicable) {
        return;
    }
    applyEntryById(entry.id, { reconnect: !urlMatches, silent: true, applyModel: false }).catch(error => {
        console.warn(`[${MODULE_NAME}] 恢复地址失败`, error);
    });
}

function scheduleRestore() {
    clearTimeout(restoreTimer);
    restoreTimer = setTimeout(() => {
        restoreTimer = null;
        restoreActiveUrl();
        refreshUI();
    }, 200);
}

function scheduleRefresh(delay = 260) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
        refreshTimer = null;
        refreshUI();
    }, delay);
}

function syncActiveFromCurrentUrl(save = false) {
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const state = getState(ctx);
    const target = getUrlTarget(ctx);
    if (!target.supported) {
        return;
    }
    const current = getCurrentUrl(ctx, target);
    const match = current ? state.entries.find(entry => normalizeUrl(entry.url) === current) : null;
    const nextId = match ? match.id : null;
    if (state.activeId !== nextId) {
        state.activeId = nextId;
        if (save) {
            saveState(ctx);
        }
    }
}

/* ---------------------------- 面板与交互 ---------------------------- */

function parseCssColor(value) {
    if (!value) {
        return null;
    }
    const probe = document.createElement('span');
    probe.style.display = 'none';
    probe.style.color = value;
    if (!probe.style.color) {
        return null;
    }
    document.body.appendChild(probe);
    let resolved = '';
    try {
        resolved = getComputedStyle(probe).color;
    } finally {
        probe.remove();
    }
    const match = resolved.match(/rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)/i);
    if (!match) {
        return null;
    }
    let alpha = 1;
    if (match[4] !== undefined) {
        alpha = match[4].endsWith('%') ? parseFloat(match[4]) / 100 : parseFloat(match[4]);
    }
    return { r: parseFloat(match[1]), g: parseFloat(match[2]), b: parseFloat(match[3]), a: alpha };
}

// 酒馆的 --SmartThemeBlurTintColor 是配合背景模糊使用的半透明底色；
// 面板没有背景模糊，浅色主题下会直接透底，这里把它合成为不透明底色
function applyPanelTheme(panel) {
    if (!panel) {
        return;
    }
    const styles = getComputedStyle(panel);
    const tint = parseCssColor(styles.getPropertyValue('--SmartThemeBlurTintColor').trim());
    if (!tint) {
        panel.style.removeProperty('--st-uas-panel-bg');
        return;
    }
    const text = parseCssColor(styles.getPropertyValue('--SmartThemeBodyColor').trim());
    const luminance = color => (color.r * 0.2126 + color.g * 0.7152 + color.b * 0.0722) / 255;
    const isLightTheme = text ? luminance(text) < 0.5 : luminance(tint) > 0.5;
    const base = isLightTheme ? [255, 255, 255] : [27, 27, 27];
    const alpha = Math.min(1, Math.max(0, tint.a));
    const blend = (channel, index) => Math.round(channel * alpha + base[index] * (1 - alpha));
    panel.style.setProperty('--st-uas-panel-bg', `rgb(${blend(tint.r, 0)}, ${blend(tint.g, 1)}, ${blend(tint.b, 2)})`);
}

function ensurePanel() {
    let overlay = document.getElementById(OVERLAY_ID);
    if (overlay) {
        return overlay;
    }

    overlay = document.createElement('div');
    overlay.id = OVERLAY_ID;
    overlay.className = 'st-uas-overlay';
    overlay.hidden = true;
    overlay.innerHTML = `
        <div class="st-uas-panel" role="dialog" aria-modal="true" aria-labelledby="st-uas-title" tabindex="-1">
            <div class="st-uas-grabber" aria-hidden="true"></div>
            <div class="st-uas-header">
                <div class="st-uas-heading">
                    <div class="st-uas-title" id="st-uas-title">API 地址切换</div>
                    <div class="st-uas-subtitle">只切换主聊天接口地址和绑定的 KEY，不会切换当前预设</div>
                </div>
                <button type="button" class="st-uas-icon-btn st-uas-close" id="st-uas-close" aria-label="关闭" title="关闭">
                    <i class="fa-solid fa-xmark" aria-hidden="true"></i>
                </button>
            </div>
            <div class="st-uas-body">
                <div class="st-uas-current">
                    <div class="st-uas-info-row">
                        <span class="st-uas-info-label">当前 API</span>
                        <span class="st-uas-info-value" id="st-uas-source">—</span>
                    </div>
                    <div class="st-uas-info-row">
                        <span class="st-uas-info-label">当前地址</span>
                        <span class="st-uas-info-value st-uas-url" id="st-uas-current-url">—</span>
                    </div>
                    <div class="st-uas-info-row">
                        <span class="st-uas-info-label">当前预设</span>
                        <span class="st-uas-info-value" id="st-uas-preset">—</span>
                    </div>
                    <div class="st-uas-hint" id="st-uas-hint" hidden></div>
                </div>
                <label class="st-uas-toggle-row" for="st-uas-restore-toggle">
                    <input type="checkbox" id="st-uas-restore-toggle" class="st-uas-toggle-input">
                    <span class="st-uas-toggle-ui" aria-hidden="true"></span>
                    <span class="st-uas-toggle-text">切换预设后，自动恢复我选中的地址</span>
                </label>
                <div class="st-uas-toolbar">
                    <button type="button" class="st-uas-btn st-uas-btn-primary" id="st-uas-save-current">
                        <i class="fa-solid fa-bookmark" aria-hidden="true"></i><span>保存当前地址</span>
                    </button>
                    <button type="button" class="st-uas-btn" id="st-uas-add-new">
                        <i class="fa-solid fa-plus" aria-hidden="true"></i><span>手动新增</span>
                    </button>
                </div>
                <form class="st-uas-form" id="st-uas-form" hidden autocomplete="off">
                    <div class="st-uas-field">
                        <label class="st-uas-field-label" for="st-uas-name-input">名称</label>
                        <input type="text" id="st-uas-name-input" class="st-uas-input" maxlength="40" placeholder="例如：主中转 / 备用线路">
                    </div>
                    <div class="st-uas-field">
                        <label class="st-uas-field-label" for="st-uas-url-input">地址</label>
                        <input type="text" id="st-uas-url-input" class="st-uas-input" inputmode="url" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="https://example.com/v1">
                    </div>
                    <div class="st-uas-field">
                        <label class="st-uas-field-label" for="st-uas-key-input">API Key（可选，绑定到该地址）</label>
                        <input type="password" id="st-uas-key-input" class="st-uas-input" autocomplete="new-password" autocapitalize="off" spellcheck="false" placeholder="留空表示不新增绑定">
                        <div class="st-uas-field-note" id="st-uas-key-note">留空表示不绑定 KEY；编辑条目时可以拉取并保存模型。</div>
                        <label class="st-uas-clear-key" id="st-uas-clear-key-row" hidden>
                            <input type="checkbox" id="st-uas-clear-key">
                            <span>清除已绑定的 KEY</span>
                        </label>
                    </div>
                    <div class="st-uas-field" id="st-uas-model-field" hidden>
                        <label class="st-uas-field-label" for="st-uas-model-select">模型</label>
                        <div class="st-uas-model-row">
                            <select id="st-uas-model-select" class="st-uas-input st-uas-select" disabled>
                                <option value="">尚未拉取模型</option>
                            </select>
                            <button type="button" class="st-uas-btn" id="st-uas-fetch-models">
                                <i class="fa-solid fa-download" aria-hidden="true"></i><span>拉取模型</span>
                            </button>
                        </div>
                        <div class="st-uas-field-note" id="st-uas-model-note">使用当前地址和 KEY 拉取，模型列表会保存在该条目中。</div>
                    </div>
                    <div class="st-uas-form-error" id="st-uas-form-error" hidden></div>
                    <div class="st-uas-form-actions">
                        <button type="submit" class="st-uas-btn st-uas-btn-primary" id="st-uas-form-save">保存</button>
                        <button type="button" class="st-uas-btn" id="st-uas-form-cancel">取消</button>
                    </div>
                </form>
                <div class="st-uas-list" id="st-uas-list" hidden></div>
                <div class="st-uas-empty" id="st-uas-empty">
                    <i class="fa-solid fa-inbox" aria-hidden="true"></i>
                    <div>还没有保存的地址</div>
                    <small>点「保存当前地址」把现在的接口地址收藏起来，之后就能一键切换。</small>
                </div>
            </div>
        </div>
    `;
    document.body.appendChild(overlay);

    const $id = id => overlay.querySelector(`#${id}`);
    const closeButton = $id('st-uas-close');
    const restoreToggle = $id('st-uas-restore-toggle');
    const saveCurrentButton = $id('st-uas-save-current');
    const addNewButton = $id('st-uas-add-new');
    const form = $id('st-uas-form');
    const formCancel = $id('st-uas-form-cancel');
    const fetchModelsButton = $id('st-uas-fetch-models');
    const list = $id('st-uas-list');

    overlay.addEventListener('click', event => {
        if (event.target === overlay) {
            closePanel();
        }
    });

    closeButton?.addEventListener('click', closePanel);

    restoreToggle?.addEventListener('change', event => {
        const ctx = getContext();
        const state = getState(ctx);
        state.restoreOnPresetChange = !!event.target.checked;
        saveState(ctx);
        refreshUI();
    });

    saveCurrentButton?.addEventListener('click', () => {
        const ctx = getContext();
        if (!ctx) {
            return;
        }
        if (getMainApi(ctx) !== 'openai') {
            toast('warning', '请先把主 API 切换为 Chat Completion（聊天补全）');
            return;
        }
        const target = getUrlTarget(ctx);
        if (!target.supported) {
            toast('warning', `当前 API 类型「${target.sourceLabel}」不支持保存或切换地址`);
            return;
        }
        const currentUrl = getCurrentUrl(ctx, target);
        if (!currentUrl) {
            openForm('add', { url: '', name: '' });
            return;
        }
        const state = getState(ctx);
        const existing = state.entries.find(entry => normalizeUrl(entry.url) === currentUrl);
        if (existing) {
            state.activeId = existing.id;
            saveState(ctx);
            refreshUI();
            toast('info', `当前地址已收藏为「${existing.name}」，已设为保持地址`);
            return;
        }
        openForm('add', { url: currentUrl, name: hostLabel(currentUrl) });
    });

    addNewButton?.addEventListener('click', () => {
        openForm('add', { url: '', name: '' });
    });

    form?.addEventListener('submit', onSubmitForm);
    formCancel?.addEventListener('click', closeForm);
    fetchModelsButton?.addEventListener('click', onFetchModelsClick);
    list?.addEventListener('click', onListClick);

    return overlay;
}

function openPanel() {
    const ctx = getContext();
    if (!ctx) {
        toast('warning', '酒馆尚未初始化完成，请稍后再试');
        return;
    }
    const overlay = ensurePanel();
    const state = getState(ctx);
    if (!state.activeId) {
        syncActiveFromCurrentUrl(true);
    }
    closeForm();
    cancelPendingDelete();
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    bodyOverflowBeforeOpen = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    overlay.hidden = false;
    requestAnimationFrame(() => overlay.classList.add('is-open'));
    const panel = overlay.querySelector('.st-uas-panel');
    applyPanelTheme(panel);
    refreshUI();
    try {
        panel?.focus?.({ preventScroll: true });
    } catch {
        // 忽略
    }
}

function closePanel() {
    const overlay = document.getElementById(OVERLAY_ID);
    if (!overlay || overlay.hidden) {
        return;
    }
    overlay.classList.remove('is-open');
    overlay.hidden = true;
    document.body.style.overflow = bodyOverflowBeforeOpen || '';
    closeForm();
    cancelPendingDelete();
    if (previousFocus && document.contains(previousFocus)) {
        try {
            previousFocus.focus({ preventScroll: true });
        } catch {
            // 忽略
        }
    }
    previousFocus = null;
}

function openForm(mode, data = {}) {
    const form = document.getElementById('st-uas-form');
    const nameInput = document.getElementById('st-uas-name-input');
    const urlInput = document.getElementById('st-uas-url-input');
    const keyInput = document.getElementById('st-uas-key-input');
    const keyNote = document.getElementById('st-uas-key-note');
    const clearKeyRow = document.getElementById('st-uas-clear-key-row');
    const clearKeyInput = document.getElementById('st-uas-clear-key');
    const modelField = document.getElementById('st-uas-model-field');
    const errorEl = document.getElementById('st-uas-form-error');
    const saveButton = document.getElementById('st-uas-form-save');
    if (!form || !nameInput || !urlInput) {
        return;
    }

    formMode = mode;
    editingId = mode === 'edit' ? (data.id ?? null) : null;
    formFetchSeq++;
    formModelFetching = false;
    formModels = mode === 'edit' && Array.isArray(data.models) ? data.models.slice() : [];
    nameInput.value = data.name ?? '';
    urlInput.value = data.url ?? '';
    if (keyInput) {
        keyInput.value = '';
    }
    if (clearKeyInput) {
        clearKeyInput.checked = false;
    }
    const hasBoundKey = mode === 'edit' && !!data.keyBound;
    if (clearKeyRow) {
        clearKeyRow.hidden = !hasBoundKey;
    }
    if (keyNote) {
        if (hasBoundKey) {
            keyNote.textContent = `当前已绑定 KEY${data.keyHint ? `（…${data.keyHint}）` : ''}；留空保持不变，填写新值可替换。`;
        } else {
            keyNote.textContent = '留空表示不绑定 KEY；需要拉取模型时请填写该地址的 KEY。';
        }
    }
    if (modelField) {
        modelField.hidden = false;
    }
    fillModelSelect(formModels, data.model || '');
    setFormFetching(false);
    setModelNote('使用当前地址和 KEY 拉取，模型列表会保存在该条目中。');

    if (mode === 'add' && !nameInput.value) {
        const state = getState();
        const base = (data.url ? hostLabel(data.url) : '') || '我的地址';
        nameInput.value = chooseUniqueName(base, state.entries);
    }

    if (errorEl) {
        errorEl.hidden = true;
        errorEl.textContent = '';
    }
    if (saveButton) {
        saveButton.textContent = mode === 'edit' ? '保存修改' : '保存';
        saveButton.disabled = false;
    }
    form.hidden = false;
    cancelPendingDelete();

    requestAnimationFrame(() => {
        try {
            nameInput.focus({ preventScroll: true });
            if (mode === 'add') {
                nameInput.select();
            }
        } catch {
            // 忽略
        }
        try {
            form.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
        } catch {
            // 忽略
        }
    });
}

function closeForm() {
    const form = document.getElementById('st-uas-form');
    if (form) {
        form.hidden = true;
    }
    const errorEl = document.getElementById('st-uas-form-error');
    if (errorEl) {
        errorEl.hidden = true;
        errorEl.textContent = '';
    }
    formFetchSeq++;
    formModelFetching = false;
    formModels = [];
    const modelField = document.getElementById('st-uas-model-field');
    if (modelField) {
        modelField.hidden = true;
    }
    setFormFetching(false);
    formMode = 'add';
    editingId = null;
}

function chooseUniqueName(base, entries) {
    const trimmed = (base || '我的地址').trim().slice(0, 40) || '我的地址';
    const names = new Set(entries.map(entry => entry.name));
    if (!names.has(trimmed)) {
        return trimmed;
    }
    for (let index = 2; index < 1000; index++) {
        const candidate = `${trimmed.slice(0, 34)} ${index}`;
        if (!names.has(candidate)) {
            return candidate;
        }
    }
    return trimmed;
}

function showFormError(message) {
    const errorEl = document.getElementById('st-uas-form-error');
    if (!errorEl) {
        return;
    }
    errorEl.textContent = message;
    errorEl.hidden = false;
}

function fillModelSelect(models, selected) {
    const select = document.getElementById('st-uas-model-select');
    if (!select) {
        return;
    }
    const list = Array.isArray(models) ? models : [];
    select.textContent = '';
    if (!list.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = '尚未拉取模型';
        select.appendChild(option);
        select.disabled = true;
        return;
    }
    for (const model of list) {
        const option = document.createElement('option');
        option.value = model;
        option.textContent = model;
        select.appendChild(option);
    }
    select.disabled = formModelFetching;
    const preferred = typeof selected === 'string' && list.includes(selected) ? selected : list[0];
    select.value = preferred;
}

function setFormFetching(fetching) {
    formModelFetching = !!fetching;
    const button = document.getElementById('st-uas-fetch-models');
    const select = document.getElementById('st-uas-model-select');
    if (button) {
        button.disabled = formModelFetching;
        const icon = button.querySelector('i');
        const label = button.querySelector('span');
        if (icon) {
            icon.className = formModelFetching ? 'fa-solid fa-spinner fa-spin' : 'fa-solid fa-download';
        }
        if (label) {
            label.textContent = formModelFetching ? '拉取中…' : '拉取模型';
        }
    }
    if (select) {
        select.disabled = formModelFetching || !formModels.length;
    }
}

function setModelNote(text) {
    const note = document.getElementById('st-uas-model-note');
    if (note) {
        note.textContent = text;
    }
}

async function onFetchModelsClick() {
    if (formModelFetching || (formMode !== 'add' && formMode !== 'edit')) {
        return;
    }
    if (formMode === 'edit' && !editingId) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const urlInput = document.getElementById('st-uas-url-input');
    const keyInput = document.getElementById('st-uas-key-input');
    const clearKeyInput = document.getElementById('st-uas-clear-key');
    const nameInput = document.getElementById('st-uas-name-input');
    const errorEl = document.getElementById('st-uas-form-error');
    if (errorEl) {
        errorEl.hidden = true;
        errorEl.textContent = '';
    }

    const url = normalizeUrl(urlInput?.value);
    if (!url) {
        showFormError('请先填写 API 地址。');
        urlInput?.focus();
        return;
    }
    if (!isValidHttpUrl(url)) {
        showFormError('地址格式不正确，需要以 http:// 或 https:// 开头。');
        urlInput?.focus();
        return;
    }

    const state = getState(ctx);
    const existing = formMode === 'edit'
        ? state.entries.find(item => item.id === editingId)
        : null;
    if (formMode === 'edit' && !existing) {
        showFormError('条目不存在，请关闭后重试。');
        return;
    }

    const target = getUrlTarget(ctx);
    const oldField = existing?.field || '';
    const nextField = target.supported ? target.field : oldField;
    const nextSource = target.supported ? target.source : (existing?.source || '');
    if (!nextField) {
        showFormError('当前 API 类型不支持拉取模型。');
        return;
    }

    const keyValue = String(keyInput?.value ?? '').trim();
    const clearKey = !!clearKeyInput?.checked && formMode === 'edit';
    const hasBoundCustomSecret = formMode === 'edit'
        && nextField === 'custom_url'
        && !clearKey
        && !!existing?.secretId
        && (!existing.field || existing.field === 'custom_url');
    if (nextField === 'custom_url' && !keyValue && !hasBoundCustomSecret) {
        setModelNote('未绑定 KEY 时不会使用酒馆当前生效的 KEY。');
        showFormError(formMode === 'add'
            ? '请先在 API Key 栏填写该地址的 KEY 再拉取模型。'
            : '该条目未绑定 KEY，请先在 API Key 栏填写该地址的 KEY 再拉取模型。');
        return;
    }
    const name = (nameInput?.value ?? '').trim().slice(0, 40) || existing?.name || hostLabel(url) || '我的地址';
    const requestSeq = ++formFetchSeq;
    const requestMode = formMode;
    const requestEditingId = editingId;
    const selectedBeforeFetch = document.getElementById('st-uas-model-select')?.value || '';
    const tempEntry = existing
        ? { ...existing, url, field: nextField, source: nextSource }
        : { id: 'draft', name, url, field: nextField, source: nextSource };
    let tempSecretId = null;

    setFormFetching(true);
    setModelNote('正在按酒馆同款方式拉取模型…');
    try {
        if (nextField === 'custom_url') {
            if (clearKey) {
                delete tempEntry.secretId;
            } else if (keyValue) {
                const secretState = await readCustomSecretState(ctx);
                const list = secretState?.[CUSTOM_SECRET_KEY];
                const previousActiveId = Array.isArray(list)
                    ? (list.find(secret => secret.active)?.id || null)
                    : null;
                tempSecretId = await writeCustomSecret(ctx, keyValue, `临时拉取 · ${name}`);
                tempEntry.secretId = tempSecretId;
                if (previousActiveId && previousActiveId !== tempSecretId) {
                    await rotateCustomSecret(ctx, previousActiveId);
                }
            }
        } else if (nextField === 'reverse_proxy') {
            if (clearKey) {
                delete tempEntry.apiKey;
            } else if (keyValue) {
                tempEntry.apiKey = keyValue;
            } else if (oldField !== 'reverse_proxy') {
                delete tempEntry.apiKey;
            }
        }

        const models = await fetchModelsForEntry(ctx, tempEntry);
        if (requestSeq !== formFetchSeq || formMode !== requestMode || editingId !== requestEditingId) {
            return;
        }
        formModels = models.slice();
        fillModelSelect(formModels, selectedBeforeFetch || existing?.model || '');
        const chosenModel = document.getElementById('st-uas-model-select')?.value || formModels[0] || '';
        if (requestMode === 'add') {
            setModelNote(`已拉取 ${models.length} 个模型；可在下拉框选择，点击「保存」后会保存到该条目。`);
            toast('success', `已拉取 ${models.length} 个模型`);
        } else {
            const sameTarget = normalizeUrl(existing.url) === url && nextField === (existing.field || nextField);
            if (sameTarget) {
                const latestState = getState(ctx);
                const latestEntry = latestState.entries.find(item => item.id === existing.id);
                if (latestEntry) {
                    latestEntry.models = formModels.slice();
                    latestEntry.model = chosenModel;
                    saveState(ctx);
                    refreshUI();
                }
                setModelNote(`已拉取并保存 ${models.length} 个模型；可在下拉框切换后点「保存修改」。`);
            } else {
                setModelNote(`已拉取 ${models.length} 个模型；点击「保存修改」后会保存到该条目。`);
            }
            toast('success', `已拉取 ${models.length} 个模型${sameTarget ? '并保存' : ''}`);
        }
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 拉取模型失败`, error);
        if (requestSeq === formFetchSeq && formMode === requestMode && editingId === requestEditingId) {
            setModelNote('拉取失败，请检查地址、KEY 或 API 类型后重试。');
            showFormError(`拉取模型失败：${error?.message || '请检查地址或 KEY'}`);
        }
    } finally {
        if (tempSecretId) {
            await deleteCustomSecret(ctx, tempSecretId);
        }
        if (requestSeq === formFetchSeq && formMode === requestMode && editingId === requestEditingId) {
            setFormFetching(false);
        }
    }
}

async function onSubmitForm(event) {
    event.preventDefault();
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const state = getState(ctx);
    const nameInput = document.getElementById('st-uas-name-input');
    const urlInput = document.getElementById('st-uas-url-input');
    const keyInput = document.getElementById('st-uas-key-input');
    const clearKeyInput = document.getElementById('st-uas-clear-key');
    const saveButton = document.getElementById('st-uas-form-save');
    const name = (nameInput?.value ?? '').trim().slice(0, 40);
    const url = normalizeUrl(urlInput?.value);
    const keyValue = String(keyInput?.value ?? '').trim();
    const clearKey = !!clearKeyInput?.checked && formMode === 'edit';

    if (!name) {
        showFormError('请填写一个名称，方便之后辨认。');
        nameInput?.focus();
        return;
    }
    if (!url) {
        showFormError('请填写 API 地址。');
        urlInput?.focus();
        return;
    }
    if (!isValidHttpUrl(url)) {
        showFormError('地址格式不正确，需要以 http:// 或 https:// 开头。');
        urlInput?.focus();
        return;
    }

    const duplicate = state.entries.find(entry => entry.id !== editingId && normalizeUrl(entry.url) === url);
    if (duplicate) {
        showFormError(`这个地址已经保存过了（${duplicate.name}）。`);
        return;
    }

    if (saveButton?.disabled) {
        return;
    }
    if (saveButton) {
        saveButton.disabled = true;
    }

    try {
        const target = getUrlTarget(ctx);
        const current = target.supported ? getCurrentUrl(ctx, target) : '';
        const existing = formMode === 'edit' && editingId
            ? state.entries.find(item => item.id === editingId)
            : null;
        if (formMode === 'edit' && editingId && !existing) {
            closeForm();
            refreshUI();
            return;
        }

        const entry = existing || { id: createId(), name, url };
        const oldModel = existing ? getEntryModelName(existing) : '';
        const wasActive = !!existing && state.activeId === entry.id;
        const urlChanged = !!existing && normalizeUrl(existing.url) !== url;
        const willBeCurrent = target.supported && !!current && normalizeUrl(current) === url;
        const oldField = entry.field || '';
        const nextField = target.supported ? target.field : oldField;

        entry.name = name;
        entry.url = url;
        if (target.supported) {
            entry.field = target.field;
            entry.source = target.source;
        }
        if (oldField && nextField && oldField !== nextField) {
            if (oldField === 'custom_url') {
                delete entry.secretId;
                delete entry.keyHint;
            } else {
                delete entry.apiKey;
                delete entry.keyHint;
            }
        }

        let keyChanged = false;
        const keyKind = nextField || '';
        if (keyKind === 'custom_url') {
            if (clearKey && entry.secretId) {
                const oldId = entry.secretId;
                delete entry.secretId;
                delete entry.keyHint;
                keyChanged = true;
                await deleteInactiveCustomSecret(ctx, oldId);
            }
            if (keyValue) {
                let previousActiveId = null;
                if (!willBeCurrent) {
                    const secretState = await readCustomSecretState(ctx);
                    const list = secretState?.[CUSTOM_SECRET_KEY];
                    previousActiveId = Array.isArray(list) ? (list.find(secret => secret.active)?.id || null) : null;
                }
                const newId = await writeCustomSecret(ctx, keyValue, `API 地址切换 · ${name}`);
                const oldId = entry.secretId && entry.secretId !== newId ? entry.secretId : null;
                entry.secretId = newId;
                entry.keyHint = makeKeyHint(keyValue);
                keyChanged = true;
                if (previousActiveId && previousActiveId !== newId && !willBeCurrent) {
                    await rotateCustomSecret(ctx, previousActiveId);
                }
                if (oldId) {
                    await deleteInactiveCustomSecret(ctx, oldId);
                }
            }
        } else if (keyKind === 'reverse_proxy') {
            if (clearKey && entry.apiKey) {
                delete entry.apiKey;
                delete entry.keyHint;
                keyChanged = true;
            }
            if (keyValue) {
                entry.apiKey = keyValue;
                entry.keyHint = makeKeyHint(keyValue);
                keyChanged = true;
            }
        }

        const modelSelect = document.getElementById('st-uas-model-select');
        const chosenModel = String(modelSelect?.value ?? '').trim();
        if (Array.isArray(formModels) && formModels.length) {
            entry.models = formModels.slice();
            entry.model = chosenModel && entry.models.includes(chosenModel)
                ? chosenModel
                : entry.models[0];
        } else if (existing && Array.isArray(entry.models) && entry.models.length) {
            entry.model = chosenModel && entry.models.includes(chosenModel)
                ? chosenModel
                : (getEntryModelName(entry) || entry.models[0]);
        }
        if (!getEntryModelName(entry) && willBeCurrent && target.supported) {
            const currentModel = getCurrentModelForTarget(ctx, target);
            if (currentModel) {
                entry.model = currentModel;
            }
        }
        const modelChanged = getEntryModelName(entry) !== oldModel;

        if (!existing) {
            state.entries.push(entry);
        }

        if (willBeCurrent) {
            state.activeId = entry.id;
        }

        saveState(ctx);
        closeForm();

        const shouldApply = willBeCurrent && (urlChanged || keyChanged || modelChanged || !existing);
        if (shouldApply) {
            const applied = await applyEntryById(entry.id, { reconnect: urlChanged || keyChanged });
            if (applied) {
                if (urlChanged) {
                    toast('success', '已保存修改并切换到新地址，预设未改动');
                } else if (keyChanged) {
                    toast('success', '已保存修改并应用新的 KEY');
                } else if (modelChanged) {
                    toast('success', '已保存修改并应用新的模型');
                } else {
                    toast('success', `已保存「${entry.name}」`);
                }
            }
        } else if (wasActive && (urlChanged || keyChanged || modelChanged)) {
            const applied = await applyEntryById(entry.id, { reconnect: urlChanged || keyChanged });
            if (applied) {
                toast('success', urlChanged
                    ? '已保存修改并切换到新地址，预设未改动'
                    : (keyChanged ? '已保存修改并应用新的 KEY' : '已保存修改并应用新的模型'));
            }
        } else {
            refreshUI();
            toast('success', existing ? '已保存修改' : `已保存「${entry.name}」`);
        }
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 保存条目失败`, error);
        showFormError(error?.message || '保存失败，请稍后再试。');
    } finally {
        if (saveButton) {
            saveButton.disabled = false;
        }
    }
}

function onListClick(event) {
    const button = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!button) {
        return;
    }
    const row = button.closest('.st-uas-item');
    const id = row?.dataset?.id;
    if (!id) {
        return;
    }
    const action = button.dataset.action;

    if (action === 'apply') {
        const entry = getState().entries.find(item => item.id === id);
        if (!entry) {
            return;
        }
        applyEntryById(id).then(applied => {
            if (applied) {
                toast('success', `已切换到「${entry.name}」，当前预设未改动`);
                closePanel();
            }
        });
    } else if (action === 'edit') {
        const entry = getState().entries.find(item => item.id === id);
        if (entry) {
            openForm('edit', {
                id: entry.id,
                name: entry.name,
                url: entry.url,
                keyBound: entryHasBoundKey(entry),
                keyHint: entry.keyHint || '',
                field: entry.field || '',
                models: Array.isArray(entry.models) ? entry.models : [],
                model: entry.model || '',
            });
        }
    } else if (action === 'delete') {
        armDelete(id);
    } else if (action === 'delete-confirm') {
        confirmDelete(id);
    } else if (action === 'delete-cancel') {
        cancelPendingDelete();
        refreshUI();
    }
}

function armDelete(id) {
    cancelPendingDelete();
    pendingDeleteId = id;
    pendingDeleteTimer = setTimeout(() => {
        pendingDeleteId = null;
        pendingDeleteTimer = null;
        refreshUI();
    }, 4000);
    refreshUI();
}

function cancelPendingDelete() {
    if (pendingDeleteTimer) {
        clearTimeout(pendingDeleteTimer);
    }
    pendingDeleteTimer = null;
    pendingDeleteId = null;
}

function confirmDelete(id) {
    const ctx = getContext();
    const state = getState(ctx);
    const entry = state.entries.find(item => item.id === id);
    if (!entry) {
        cancelPendingDelete();
        refreshUI();
        return;
    }
    state.entries = state.entries.filter(item => item.id !== id);
    if (state.activeId === id) {
        state.activeId = null;
    }
    if (entry.secretId) {
        deleteInactiveCustomSecret(ctx, entry.secretId);
    }
    saveState(ctx);
    cancelPendingDelete();
    if (editingId === id) {
        closeForm();
    }
    refreshUI();
    toast('success', `已删除「${entry.name}」`);
}

/* ---------------------------- 面板渲染 ---------------------------- */

function refreshUI() {
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const state = getState(ctx);
    const target = getUrlTarget(ctx);
    const mainApi = getMainApi(ctx);
    const activeEntry = state.entries.find(entry => entry.id === state.activeId) || null;

    const wandItem = document.getElementById(WAND_ITEM_ID);
    if (wandItem) {
        wandItem.title = activeEntry
            ? `已选地址：${activeEntry.name}（只切换 API 地址和 KEY，不改预设）`
            : '保存并切换主聊天 API 地址（不切换预设）';
    }

    const overlay = document.getElementById(OVERLAY_ID);
    if (!overlay) {
        return;
    }

    const sourceEl = document.getElementById('st-uas-source');
    const currentUrlEl = document.getElementById('st-uas-current-url');
    const presetEl = document.getElementById('st-uas-preset');
    const hintEl = document.getElementById('st-uas-hint');
    const toggleEl = document.getElementById('st-uas-restore-toggle');

    if (sourceEl) {
        sourceEl.textContent = mainApi === 'openai' ? target.sourceLabel : '不是 Chat Completion';
    }

    if (currentUrlEl) {
        if (mainApi !== 'openai') {
            currentUrlEl.textContent = '—';
            currentUrlEl.title = '';
        } else if (!target.supported) {
            currentUrlEl.textContent = '—';
            currentUrlEl.title = '';
        } else {
            const currentUrl = getCurrentUrl(ctx, target);
            currentUrlEl.textContent = currentUrl || '（空，使用官方默认地址）';
            currentUrlEl.title = currentUrl || '';
        }
    }

    if (hintEl) {
        if (mainApi !== 'openai') {
            hintEl.hidden = false;
            hintEl.textContent = '当前主 API 不是 Chat Completion（聊天补全）。本插件只对主聊天的聊天补全地址生效。';
        } else if (!target.supported) {
            hintEl.hidden = false;
            hintEl.textContent = `当前 API 类型「${target.sourceLabel}」不支持修改接口地址。`;
        } else {
            hintEl.hidden = true;
            hintEl.textContent = '';
        }
    }

    if (presetEl) {
        presetEl.textContent = getPresetName(ctx);
        presetEl.title = '切换 API 地址时不会改动当前预设';
    }

    if (toggleEl) {
        toggleEl.checked = !!state.restoreOnPresetChange;
    }

    renderList(state, target, mainApi);
}

function renderList(state, target, mainApi) {
    const listEl = document.getElementById('st-uas-list');
    const emptyEl = document.getElementById('st-uas-empty');
    if (!listEl || !emptyEl) {
        return;
    }

    listEl.textContent = '';
    const hasEntries = state.entries.length > 0;
    emptyEl.hidden = hasEntries;
    listEl.hidden = !hasEntries;

    if (!hasEntries) {
        return;
    }

    for (const entry of state.entries) {
        const row = document.createElement('div');
        row.className = 'st-uas-item';
        row.dataset.id = entry.id;
        const isActive = state.activeId === entry.id;
        if (isActive) {
            row.classList.add('is-active');
        }

        const mainButton = document.createElement('button');
        mainButton.type = 'button';
        mainButton.className = 'st-uas-item-main';
        mainButton.dataset.action = 'apply';
        mainButton.title = '点击切换到该地址（不改变预设）';

        const nameLine = document.createElement('span');
        nameLine.className = 'st-uas-item-name';
        const nameText = document.createElement('span');
        nameText.textContent = entry.name;
        nameLine.appendChild(nameText);
        if (isActive) {
            const badge = document.createElement('span');
            badge.className = 'st-uas-badge';
            badge.textContent = '已选';
            nameLine.appendChild(badge);
        }

        const urlLine = document.createElement('span');
        urlLine.className = 'st-uas-item-url';
        urlLine.textContent = entry.url;
        urlLine.title = entry.url;

        const metaLine = document.createElement('span');
        metaLine.className = 'st-uas-item-meta';

        const keyBound = entryHasBoundKey(entry);
        const keyTag = document.createElement('span');
        keyTag.className = `st-uas-meta-tag${keyBound ? ' is-bound' : ''}`;
        keyTag.textContent = keyBound
            ? `已绑定 KEY${entry.keyHint ? `（…${entry.keyHint}）` : ''}`
            : '未绑定 KEY';
        keyTag.title = keyBound
            ? '切换地址时会同时切换绑定的 KEY'
            : '当前条目未绑定 KEY；拉取模型前需在编辑里填写 KEY，切换地址时不会改动酒馆里的 KEY';
        metaLine.appendChild(keyTag);

        const models = Array.isArray(entry.models) ? entry.models : [];
        const modelName = getEntryModelName(entry);
        const modelTag = document.createElement('span');
        modelTag.className = `st-uas-meta-tag${modelName ? ' has-models' : ''}`;
        if (modelName) {
            modelTag.textContent = `模型：${modelName}`;
            modelTag.title = models.length > 1
                ? `已保存模型（${models.length}）：\n${models.slice(0, 60).join('\n')}${models.length > 60 ? `\n…共 ${models.length} 个` : ''}`
                : `已保存模型：${modelName}`;
        } else {
            modelTag.textContent = '未保存模型';
            modelTag.title = '在编辑条目里可以拉取并保存模型';
        }
        metaLine.appendChild(modelTag);

        mainButton.append(nameLine, urlLine, metaLine);

        const actions = document.createElement('div');
        actions.className = 'st-uas-item-actions';

        if (pendingDeleteId === entry.id) {
            const confirmWrap = document.createElement('div');
            confirmWrap.className = 'st-uas-confirm';
            const question = document.createElement('span');
            question.textContent = '删除？';
            const confirmButton = document.createElement('button');
            confirmButton.type = 'button';
            confirmButton.className = 'st-uas-mini-btn danger';
            confirmButton.dataset.action = 'delete-confirm';
            confirmButton.textContent = '删除';
            const cancelButton = document.createElement('button');
            cancelButton.type = 'button';
            cancelButton.className = 'st-uas-mini-btn';
            cancelButton.dataset.action = 'delete-cancel';
            cancelButton.textContent = '取消';
            confirmWrap.append(question, confirmButton, cancelButton);
            actions.appendChild(confirmWrap);
        } else {
            const editButton = document.createElement('button');
            editButton.type = 'button';
            editButton.className = 'st-uas-icon-btn';
            editButton.dataset.action = 'edit';
            editButton.title = '编辑';
            editButton.setAttribute('aria-label', `编辑 ${entry.name}`);
            const editIcon = document.createElement('i');
            editIcon.className = 'fa-solid fa-pen';
            editIcon.setAttribute('aria-hidden', 'true');
            editButton.appendChild(editIcon);

            const deleteButton = document.createElement('button');
            deleteButton.type = 'button';
            deleteButton.className = 'st-uas-icon-btn';
            deleteButton.dataset.action = 'delete';
            deleteButton.title = '删除';
            deleteButton.setAttribute('aria-label', `删除 ${entry.name}`);
            const deleteIcon = document.createElement('i');
            deleteIcon.className = 'fa-solid fa-trash';
            deleteIcon.setAttribute('aria-hidden', 'true');
            deleteButton.appendChild(deleteIcon);

            actions.append(editButton, deleteButton);
        }

        row.append(mainButton, actions);
        listEl.appendChild(row);
    }

    // 若当前 API 类型不支持地址切换，仍显示列表，但条目点击时由 applyEntryById 给出提示
    if (mainApi !== 'openai' || !target.supported) {
        listEl.dataset.disabled = 'true';
    } else {
        delete listEl.dataset.disabled;
    }
}

/* ---------------------------- 魔法棒入口 ---------------------------- */

function tryInsertWandItem() {
    if (document.getElementById(WAND_ITEM_ID)) {
        return true;
    }
    const menu = document.getElementById('extensionsMenu') || document.getElementById('extensions_menu');
    if (!menu) {
        return false;
    }

    const item = document.createElement('div');
    item.id = WAND_ITEM_ID;
    item.className = 'list-group-item flex-container flexGap5';
    item.setAttribute('role', 'button');
    item.tabIndex = 0;
    item.title = '保存并切换主聊天 API 地址（不切换预设）';

    const icon = document.createElement('div');
    icon.className = 'fa-solid fa-right-left extensionsMenuExtensionButton';
    icon.setAttribute('aria-hidden', 'true');

    const label = document.createElement('span');
    label.className = 'st-uas-wand-label';
    label.textContent = 'API地址';

    item.append(icon, label);
    item.addEventListener('click', () => openPanel());
    item.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') {
            event.preventDefault();
            openPanel();
        }
    });

    menu.prepend(item);
    refreshUI();
    return true;
}

function setupWandMenu() {
    if (tryInsertWandItem()) {
        return;
    }
    let tries = 0;
    clearInterval(wandRetryTimer);
    wandRetryTimer = setInterval(() => {
        tries++;
        if (tryInsertWandItem() || tries >= 120) {
            clearInterval(wandRetryTimer);
            wandRetryTimer = null;
        }
    }, 500);
}

/* ---------------------------- 事件与初始化 ---------------------------- */

function onExternalChange(payload) {
    // PRESET_CHANGED 会带上 apiId，仅处理聊天补全预设
    if (payload && typeof payload === 'object' && 'apiId' in payload && payload.apiId && payload.apiId !== 'openai') {
        return;
    }
    scheduleRestore();
    scheduleRefresh(280);
}

function registerEvents(ctx) {
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.eventTypes || {};
    if (!eventSource || typeof eventSource.on !== 'function') {
        return;
    }

    const restoreEvents = Array.from(new Set([
        eventTypes.OAI_PRESET_CHANGED_AFTER,
        eventTypes.PRESET_CHANGED,
        'oai_preset_changed_after',
        'preset_changed',
    ].filter(Boolean)));

    for (const name of restoreEvents) {
        eventSource.on(name, payload => onExternalChange(payload));
    }

    // 仅刷新界面，不主动改地址
    const refreshEvents = Array.from(new Set([
        eventTypes.CHATCOMPLETION_SOURCE_CHANGED,
        eventTypes.CONNECTION_PROFILE_LOADED,
        eventTypes.SETTINGS_LOADED_AFTER,
        eventTypes.EXTENSION_SETTINGS_LOADED,
        'chatcompletion_source_changed',
        'connection_profile_loaded',
        'settings_loaded_after',
        'extension_settings_loaded',
    ].filter(Boolean)));

    for (const name of refreshEvents) {
        eventSource.on(name, () => scheduleRefresh(320));
    }
}

function bindNativeUrlWatcher() {
    document.addEventListener('input', event => {
        if (isApplying) {
            return;
        }
        const target = event.target;
        if (!(target instanceof HTMLElement)) {
            return;
        }
        if (target.id !== 'custom_api_url_text' && target.id !== 'openai_reverse_proxy') {
            return;
        }
        // 只处理用户手动输入；预设/脚本触发的覆盖不在此处改“已选”状态
        if (document.activeElement !== target) {
            return;
        }
        syncActiveFromCurrentUrl(true);
        refreshUI();
    }, true);
}

function bindGlobalHandlers() {
    document.addEventListener('keydown', event => {
        if (event.key !== 'Escape') {
            return;
        }
        const overlay = document.getElementById(OVERLAY_ID);
        if (overlay && !overlay.hidden) {
            event.preventDefault();
            event.stopPropagation();
            closePanel();
        }
    }, true);

    // 魔法棒菜单按钮被点击时，若菜单被重建则补回入口
    document.addEventListener('click', event => {
        const target = event.target instanceof Element ? event.target.closest('#extensionsMenuButton') : null;
        if (target) {
            setTimeout(() => tryInsertWandItem(), 0);
        }
    }, true);
}

function init() {
    if (initialized || globalThis.__stApiUrlSwitcherLoaded) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        setTimeout(init, 400);
        return;
    }
    initialized = true;
    globalThis.__stApiUrlSwitcherLoaded = true;

    getState(ctx);
    ensurePanel();
    setupWandMenu();
    bindGlobalHandlers();
    bindNativeUrlWatcher();
    registerEvents(ctx);
    refreshUI();
}

function start() {
    const boot = () => {
        try {
            init();
        } catch (error) {
            console.error(`[${MODULE_NAME}] 初始化失败`, error);
        }
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot, { once: true });
    } else {
        boot();
    }
}

start();
