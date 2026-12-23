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
let activeTab = 'api';
let charactersLoaded = false;
let characterReadInProgress = false;
let expandedCharacterAvatar = null;
let pendingCharacterBindFocus = '';
let pendingCharacterScrollAvatar = '';
let bindingEditState = null;
const originalCharacterWorlds = new Map();
const originalCharacterExtras = new Map();
const collapsedCharacterMeta = new Set();
let worldInfoModulePromise = null;
let worldInfoRuntimeRoot = null;
let personaModulePromise = null;
let deleteMode = false;
let deleteInProgress = false;
let deleteConfirmOpen = false;
const selectedDeleteAvatars = new Set();
let stScriptModulePromise = null;
let exportCharactersLoaded = false;
let exportReadInProgress = false;
let exportSelectedAvatar = '';
let exportView = 'characters';
let exportListScrollTop = 0;
let exportChats = [];
let exportChatsLoading = false;
let exportChatsError = '';
let exportChatsRequestSeq = 0;
const exportSelectedChatIds = new Set();
let exportInProgress = false;
let exportTask = '';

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

function getCurrentProxyPassword(ctx = getContext()) {
    for (const selector of PROXY_PASSWORD_SELECTORS) {
        const input = document.querySelector(selector);
        if (input && typeof input.value === 'string' && input.value.trim()) {
            return input.value.trim();
        }
    }
    const oai = getOaiSettings(ctx);
    return typeof oai?.proxy_password === 'string' ? oai.proxy_password.trim() : '';
}

// 编辑条目时按条目自身保存的 API 类型处理，避免受酒馆当前切换的 API 类型影响
function resolveFormTarget(ctx, existing) {
    const currentTarget = getUrlTarget(ctx);
    if (!existing?.field) {
        return currentTarget;
    }
    const source = existing.source
        || getEntrySource(existing)
        || (existing.field === currentTarget.field ? currentTarget.source : '');
    const supported = existing.field === 'custom_url' || existing.field === 'reverse_proxy';
    return {
        source,
        sourceLabel: getSourceLabel(source),
        supported,
        field: existing.field,
        selector: existing.field === 'custom_url' ? '#custom_api_url_text' : '#openai_reverse_proxy',
    };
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
        characterBindings: {},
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

function normalizeCharacterBinding(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return null;
    }
    const binding = {};
    const worlds = [];
    if (Array.isArray(raw.worldBooks)) {
        for (const item of raw.worldBooks) {
            if (typeof item === 'string' && item.trim()) {
                worlds.push(item.trim());
            }
        }
    } else if (typeof raw.worldBook === 'string' && raw.worldBook.trim()) {
        worlds.push(raw.worldBook.trim());
    }
    const uniqueWorlds = [...new Set(worlds)];
    if (uniqueWorlds.length) {
        binding.worldBooks = uniqueWorlds;
    }
    if (typeof raw.preset === 'string' && raw.preset.trim()) {
        binding.preset = raw.preset.trim();
    }
    if (typeof raw.userAvatar === 'string' && raw.userAvatar.trim()) {
        binding.userAvatar = raw.userAvatar.trim();
        if (typeof raw.userName === 'string' && raw.userName.trim()) {
            binding.userName = raw.userName.trim();
        }
    }
    return Object.keys(binding).length ? binding : null;
}

function cloneCharacterBinding(binding) {
    const copy = {};
    if (Array.isArray(binding?.worldBooks) && binding.worldBooks.length) {
        copy.worldBooks = [...binding.worldBooks];
    }
    if (typeof binding?.preset === 'string' && binding.preset.trim()) {
        copy.preset = binding.preset.trim();
    }
    if (typeof binding?.userAvatar === 'string' && binding.userAvatar.trim()) {
        copy.userAvatar = binding.userAvatar.trim();
        if (typeof binding?.userName === 'string' && binding.userName.trim()) {
            copy.userName = binding.userName.trim();
        }
    }
    return copy;
}

function normalizeCharacterBindings(raw) {
    const bindings = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return bindings;
    }
    for (const [avatar, value] of Object.entries(raw)) {
        if (typeof avatar !== 'string' || !avatar.trim()) {
            continue;
        }
        const binding = normalizeCharacterBinding(value);
        if (binding) {
            bindings[avatar.trim()] = binding;
        }
    }
    return bindings;
}

function normalizeStateObject(raw) {
    const state = raw && typeof raw === 'object' ? raw : createDefaultState();
    state.entries = Array.isArray(state.entries) ? state.entries.map(normalizeEntry).filter(Boolean) : [];
    state.activeId = typeof state.activeId === 'string' && state.activeId ? state.activeId : null;
    if (state.activeId && !state.entries.some(entry => entry.id === state.activeId)) {
        state.activeId = null;
    }
    state.restoreOnPresetChange = typeof state.restoreOnPresetChange === 'boolean' ? state.restoreOnPresetChange : true;
    state.characterBindings = normalizeCharacterBindings(state.characterBindings);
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

async function readActiveCustomSecret(ctx = getContext()) {
    const secretState = await readCustomSecretState(ctx);
    const list = secretState?.[CUSTOM_SECRET_KEY];
    if (!Array.isArray(list)) {
        return null;
    }
    return list.find(secret => secret && secret.active && typeof secret.id === 'string' && secret.id) || null;
}

// 把酒馆当前生效的 KEY 绑定到条目（自定义 API 记录当前活跃密钥 ID，反向代理记录当前 Proxy Password）
async function bindCurrentKeyToEntry(ctx, entry, keyField = entry?.field || '') {
    if (!entry || !keyField) {
        return { bound: false, missing: true };
    }
    if (keyField === 'custom_url') {
        const active = await readActiveCustomSecret(ctx);
        if (!active) {
            return { bound: false, missing: true };
        }
        entry.secretId = active.id;
        delete entry.apiKey;
        if (typeof active.value === 'string') {
            const visible = active.value.replace(/\*/g, '').trim();
            if (visible) {
                entry.keyHint = makeKeyHint(visible);
            }
        }
        return { bound: true };
    }
    if (keyField === 'reverse_proxy') {
        const password = getCurrentProxyPassword(ctx);
        if (!password) {
            return { bound: false, missing: true };
        }
        entry.apiKey = password;
        entry.keyHint = makeKeyHint(password);
        delete entry.secretId;
        return { bound: true };
    }
    return { bound: false, missing: true };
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
    // 仍有其他条目引用该密钥时不能清理（例如复制出的副本共用同一个密钥）
    const currentState = getState(ctx);
    if (currentState.entries.some(entry => entry && entry.secretId === id)) {
        return;
    }
    try {
        const secretState = await readCustomSecretState(ctx);
        const list = secretState?.[CUSTOM_SECRET_KEY];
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
    const matches = current ? state.entries.filter(entry => normalizeUrl(entry.url) === current) : [];
    const activeMatch = matches.find(entry => entry.id === state.activeId);
    const match = activeMatch || matches[0] || null;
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

/* ---------------------------- 标签页与角色模板 ---------------------------- */

const PANEL_TABS = ['api', 'characters', 'reserve'];

function setActiveTab(tab) {
    activeTab = PANEL_TABS.includes(tab) ? tab : 'api';
    syncTabUI();
    if (activeTab === 'characters') {
        const ctx = getContext();
        if (ctx) {
            renderCharacterList(ctx, getState(ctx));
        }
    }
    if (activeTab === 'reserve') {
        const ctx = getContext();
        if (ctx) {
            renderExportPanel(ctx, getState(ctx));
        }
    }
}

function syncTabUI() {
    document.querySelectorAll('.st-uas-tab').forEach(button => {
        const isActive = button.dataset.tab === activeTab;
        button.classList.toggle('is-active', isActive);
        button.setAttribute('aria-selected', isActive ? 'true' : 'false');
        button.tabIndex = isActive ? 0 : -1;
    });
    document.querySelectorAll('.st-uas-tab-panel').forEach(panel => {
        panel.hidden = panel.dataset.tabPanel !== activeTab;
    });
}

function getWorldBookNames() {
    const names = [];
    document.querySelectorAll('#world_info option').forEach(option => {
        const text = String(option.textContent || '').trim();
        if (text && !names.includes(text)) {
            names.push(text);
        }
    });
    return names;
}

function getPresetNames() {
    const names = [];
    document.querySelectorAll('#settings_preset_openai option').forEach(option => {
        const text = String(option.textContent || '').trim();
        if (text && !names.includes(text)) {
            names.push(text);
        }
    });
    return names;
}

function getCharacterList(ctx = getContext()) {
    return Array.isArray(ctx?.characters) ? ctx.characters : [];
}

function findCharacterByAvatar(ctx, avatar) {
    return getCharacterList(ctx).find(character => character?.avatar === avatar) || null;
}

function getCurrentCharacterAvatar(ctx = getContext()) {
    const list = getCharacterList(ctx);
    if (!list.length || ctx?.characterId === undefined || ctx?.characterId === null || ctx?.characterId === '') {
        return '';
    }
    const byIndex = list[Number(ctx.characterId)];
    if (byIndex?.avatar) {
        return byIndex.avatar;
    }
    return list.find(character => String(character?.avatar) === String(ctx.characterId))?.avatar || '';
}

function getCharacterRegexScripts(character) {
    const scripts = character?.data?.extensions?.regex_scripts;
    return Array.isArray(scripts) ? scripts.filter(script => script && typeof script === 'object') : [];
}

function getCharacterTags(character, ctx = getContext()) {
    const raw = Array.isArray(character?.data?.tags)
        ? character.data.tags
        : (Array.isArray(character?.tags) ? character.tags : []);
    const names = raw.map(tag => String(tag ?? '').trim()).filter(Boolean);
    const avatar = character?.avatar || '';
    const tagMap = ctx?.tagMap || ctx?.tag_map;
    const allTags = Array.isArray(ctx?.tags) ? ctx.tags : [];
    const assignedIds = avatar && tagMap && Array.isArray(tagMap[avatar]) ? tagMap[avatar] : [];
    if (assignedIds.length && allTags.length) {
        const tagsById = new Map();
        for (const tag of allTags) {
            if (!tag || typeof tag !== 'object' || tag.id === undefined || tag.id === null) {
                continue;
            }
            if (tag.is_hidden_on_character_card) {
                continue;
            }
            tagsById.set(String(tag.id), tag);
        }
        for (const id of assignedIds) {
            const tag = tagsById.get(String(id));
            const tagName = String(tag?.name ?? '').trim();
            if (tagName) {
                names.push(tagName);
            }
        }
    }
    return [...new Set(names)];
}

function getCharacterCardWorld(character, avatar) {
    if (avatar && originalCharacterWorlds.has(avatar)) {
        return originalCharacterWorlds.get(avatar) || '';
    }
    return typeof character?.data?.extensions?.world === 'string' ? character.data.extensions.world : '';
}

function getCharacterBinding(ctx, avatar) {
    const state = getState(ctx);
    return avatar ? (state.characterBindings?.[avatar] || {}) : {};
}

function updateCharacterBinding(ctx, avatar, patch) {
    if (!avatar) {
        return {};
    }
    const state = getState(ctx);
    const current = { ...(state.characterBindings?.[avatar] || {}) };
    if ('worldBooks' in patch) {
        const rawList = Array.isArray(patch.worldBooks) ? patch.worldBooks : [];
        const worlds = [...new Set(rawList.map(value => String(value ?? '').trim()).filter(Boolean))];
        if (worlds.length) {
            current.worldBooks = worlds;
        } else {
            delete current.worldBooks;
        }
    }
    if ('worldBook' in patch) {
        const value = typeof patch.worldBook === 'string' ? patch.worldBook.trim() : '';
        if (value) {
            current.worldBooks = [value];
        } else {
            delete current.worldBooks;
        }
    }
    if ('preset' in patch) {
        const value = typeof patch.preset === 'string' ? patch.preset.trim() : '';
        if (value) {
            current.preset = value;
        } else {
            delete current.preset;
        }
    }
    if ('userAvatar' in patch) {
        const value = typeof patch.userAvatar === 'string' ? patch.userAvatar.trim() : '';
        if (value) {
            current.userAvatar = value;
            const name = typeof patch.userName === 'string' ? patch.userName.trim() : '';
            if (name) {
                current.userName = name;
            } else {
                delete current.userName;
            }
        } else {
            delete current.userAvatar;
            delete current.userName;
        }
    }
    if (Object.keys(current).length) {
        state.characterBindings[avatar] = current;
    } else {
        delete state.characterBindings[avatar];
    }
    saveState(ctx);
    return current;
}

function stripAvatarExtension(avatar) {
    return String(avatar || '').replace(/\.[^/.]+$/, '');
}

function loadWorldInfoModule() {
    if (!worldInfoModulePromise) {
        const candidates = [];
        try {
            candidates.push(new URL('../../../world-info.js', import.meta.url).href);
        } catch {
            // 忽略
        }
        try {
            candidates.push(new URL('/scripts/world-info.js', location.origin).href);
        } catch {
            // 忽略
        }
        worldInfoModulePromise = (async () => {
            for (const url of candidates) {
                try {
                    const mod = await import(url);
                    if (mod && typeof mod.getWorldInfoSettings === 'function') {
                        return mod;
                    }
                } catch {
                    // 尝试下一个候选地址
                }
            }
            return null;
        })();
    }
    return worldInfoModulePromise;
}

async function ensureWorldInfoRuntime() {
    if (worldInfoRuntimeRoot) {
        return worldInfoRuntimeRoot;
    }
    const mod = await loadWorldInfoModule();
    if (mod?.getWorldInfoSettings) {
        try {
            const settings = mod.getWorldInfoSettings();
            const root = settings?.world_info;
            if (root && typeof root === 'object') {
                worldInfoRuntimeRoot = root;
            }
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 读取运行期世界书设置失败`, error);
        }
    }
    return worldInfoRuntimeRoot;
}

function findLiveCharLoreExtraBooks(avatar) {
    const fileName = stripAvatarExtension(avatar);
    if (!fileName) {
        return [];
    }
    const charLore = Array.isArray(worldInfoRuntimeRoot?.charLore) ? worldInfoRuntimeRoot.charLore : [];
    const entry = charLore.find(item => item && item.name === fileName);
    if (!Array.isArray(entry?.extraBooks)) {
        return [];
    }
    return [...new Set(entry.extraBooks.map(value => String(value ?? '').trim()).filter(Boolean))];
}

function getOriginalCharacterExtras(avatar) {
    if (!avatar) {
        return [];
    }
    if (originalCharacterExtras.has(avatar)) {
        return (originalCharacterExtras.get(avatar) || []).slice();
    }
    return findLiveCharLoreExtraBooks(avatar);
}

function snapshotCharacterWorldState(avatar, character) {
    if (!avatar) {
        return;
    }
    if (!originalCharacterWorlds.has(avatar)) {
        originalCharacterWorlds.set(avatar, typeof character?.data?.extensions?.world === 'string' ? character.data.extensions.world : '');
    }
    if (!originalCharacterExtras.has(avatar)) {
        originalCharacterExtras.set(avatar, findLiveCharLoreExtraBooks(avatar));
    }
}

function setRuntimeCharLoreExtras(avatar, extras) {
    const fileName = stripAvatarExtension(avatar);
    if (!fileName || !worldInfoRuntimeRoot) {
        return false;
    }
    const next = [...new Set(extras.map(value => String(value ?? '').trim()).filter(Boolean))];
    const charLore = Array.isArray(worldInfoRuntimeRoot.charLore) ? worldInfoRuntimeRoot.charLore : [];
    const index = charLore.findIndex(item => item && item.name === fileName);
    if (!next.length) {
        if (index !== -1) {
            charLore.splice(index, 1);
        }
    } else if (index === -1) {
        charLore.push({ name: fileName, extraBooks: next });
    } else {
        charLore[index] = { ...charLore[index], extraBooks: next };
    }
    worldInfoRuntimeRoot.charLore = charLore;
    return true;
}

function getCharacterDefaultWorlds(character) {
    const avatar = character?.avatar || '';
    const primary = getCharacterCardWorld(character, avatar);
    const extras = getOriginalCharacterExtras(avatar);
    return [...new Set([primary, ...extras].map(value => String(value ?? '').trim()).filter(Boolean))];
}

function getEffectiveWorldsForCharacter(ctx, character) {
    const avatar = character?.avatar || '';
    const binding = avatar ? (getState(ctx).characterBindings?.[avatar] || {}) : {};
    const defaults = getCharacterDefaultWorlds(character);
    const boundWorlds = Array.isArray(binding.worldBooks)
        ? [...new Set(binding.worldBooks.map(value => String(value ?? '').trim()).filter(Boolean))]
        : [];
    if (boundWorlds.length) {
        return { worlds: boundWorlds, bound: true, defaults };
    }
    return { worlds: defaults, bound: false, defaults };
}

// 同步酒馆当前启用的全局世界书选择，让世界书切换在酒馆界面和生成时都真正生效
function syncWorldInfoSelection(worldNames) {
    const names = [...new Set((Array.isArray(worldNames) ? worldNames : [])
        .map(value => String(value ?? '').trim())
        .filter(Boolean))];
    const select = document.getElementById('world_info');
    if (!(select instanceof HTMLSelectElement)) {
        return false;
    }
    const matchedValues = [];
    for (const option of Array.from(select.options)) {
        const text = String(option.textContent || '').trim();
        if (names.includes(text)) {
            matchedValues.push(option.value);
        }
    }
    const jq = globalThis.jQuery || globalThis.$;
    if (typeof jq === 'function') {
        try {
            jq(select).val(matchedValues).trigger('change');
            return true;
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 同步酒馆世界书选择失败`, error);
        }
    }
    const matchedSet = new Set(matchedValues);
    let changed = false;
    for (const option of Array.from(select.options)) {
        const shouldSelect = matchedSet.has(option.value);
        if (option.selected !== shouldSelect) {
            option.selected = shouldSelect;
            changed = true;
        }
    }
    if (changed) {
        try {
            select.dispatchEvent(new Event('change', { bubbles: true }));
        } catch {
            // 忽略
        }
    }
    return true;
}

// 切换当前运行期的世界书引用和追加书，并把酒馆当前启用的世界书同步为角色的有效世界书
async function applyCharacterWorldBook(ctx, character) {
    if (!character || typeof character !== 'object') {
        return { effectiveWorlds: [], effectiveWorld: '', cardWorld: '', bound: false, overridden: false };
    }
    const avatar = character.avatar || '';
    await ensureWorldInfoRuntime();
    snapshotCharacterWorldState(avatar, character);
    const cardWorld = getCharacterCardWorld(character, avatar);
    const effectiveInfo = getEffectiveWorldsForCharacter(ctx, character);
    const effectiveWorlds = effectiveInfo.worlds;
    if (!character.data || typeof character.data !== 'object') {
        character.data = {};
    }
    if (!character.data.extensions || typeof character.data.extensions !== 'object') {
        character.data.extensions = {};
    }
    const primary = effectiveWorlds[0] || '';
    if (character.data.extensions.world !== primary) {
        character.data.extensions.world = primary;
    }
    setRuntimeCharLoreExtras(avatar, effectiveWorlds.slice(1));
    syncWorldInfoSelection(effectiveWorlds);
    return {
        effectiveWorlds,
        effectiveWorld: primary,
        cardWorld,
        bound: effectiveInfo.bound,
        overridden: effectiveInfo.bound,
    };
}

function restoreCharacterRuntimeWorlds(avatar) {
    if (!avatar) {
        return;
    }
    const ctx = getContext();
    const character = findCharacterByAvatar(ctx, avatar);
    if (!character) {
        return;
    }
    if (originalCharacterWorlds.has(avatar)) {
        if (!character.data || typeof character.data !== 'object') {
            character.data = {};
        }
        if (!character.data.extensions || typeof character.data.extensions !== 'object') {
            character.data.extensions = {};
        }
        character.data.extensions.world = originalCharacterWorlds.get(avatar) || '';
    }
    if (originalCharacterExtras.has(avatar)) {
        setRuntimeCharLoreExtras(avatar, originalCharacterExtras.get(avatar) || []);
    }
}

function applyCharacterRegex(ctx, character) {
    const scripts = getCharacterRegexScripts(character);
    if (!scripts.length || !character?.avatar) {
        return { count: 0, enabled: false };
    }
    const ext = ctx?.extensionSettings;
    if (ext && typeof ext === 'object') {
        if (!Array.isArray(ext.character_allowed_regex)) {
            ext.character_allowed_regex = [];
        }
        if (!ext.character_allowed_regex.includes(character.avatar)) {
            ext.character_allowed_regex.push(character.avatar);
            try {
                ctx.saveSettingsDebounced?.();
            } catch (error) {
                console.warn(`[${MODULE_NAME}] 保存正则授权状态失败`, error);
            }
        }
    }
    const scopedToggle = document.getElementById('regex_scoped_toggle');
    if (scopedToggle instanceof HTMLInputElement) {
        scopedToggle.checked = true;
    }
    return { count: scripts.length, enabled: true };
}

function applyCharacterPreset(ctx, character) {
    const avatar = character?.avatar || '';
    const binding = avatar ? (getState(ctx).characterBindings?.[avatar] || {}) : {};
    const presetName = binding.preset || '';
    if (!presetName) {
        return { applied: false, missing: false, presetName: '' };
    }
    const select = document.getElementById('settings_preset_openai');
    if (!(select instanceof HTMLSelectElement)) {
        return { applied: false, missing: true, presetName };
    }
    const option = Array.from(select.options).find(item => String(item.textContent || '').trim() === presetName);
    if (!option) {
        return { applied: false, missing: true, presetName };
    }
    if (select.value !== option.value) {
        select.value = option.value;
        const jq = globalThis.jQuery || globalThis.$;
        let triggered = false;
        if (typeof jq === 'function') {
            try {
                jq(select).trigger('input').trigger('change');
                triggered = true;
            } catch {
                triggered = false;
            }
        }
        if (!triggered) {
            try {
                select.dispatchEvent(new Event('input', { bubbles: true }));
            } catch {
                // 忽略
            }
            try {
                select.dispatchEvent(new Event('change', { bubbles: true }));
            } catch {
                // 忽略
            }
        }
    }
    return { applied: true, missing: false, presetName };
}

function loadPersonaModule() {
    if (!personaModulePromise) {
        const candidates = [];
        try {
            candidates.push(new URL('../../../personas.js', import.meta.url).href);
        } catch {
            // 忽略
        }
        try {
            candidates.push(new URL('/scripts/personas.js', location.origin).href);
        } catch {
            // 忽略
        }
        personaModulePromise = (async () => {
            for (const url of candidates) {
                try {
                    const mod = await import(url);
                    if (mod && typeof mod.setUserAvatar === 'function') {
                        return mod;
                    }
                } catch {
                    // 尝试下一个候选地址
                }
            }
            return null;
        })();
    }
    return personaModulePromise;
}

async function ensurePersonaRuntime() {
    const mod = await loadPersonaModule();
    if (mod && typeof mod.setUserAvatar === 'function') {
        return mod;
    }
    return null;
}

function getPersonaList(ctx = getContext()) {
    const personas = ctx?.powerUserSettings?.personas;
    if (!personas || typeof personas !== 'object') {
        return [];
    }
    const list = [];
    for (const [avatar, name] of Object.entries(personas)) {
        const id = String(avatar ?? '').trim();
        if (!id) {
            continue;
        }
        list.push({ avatar: id, name: String(name ?? '').trim() || id });
    }
    list.sort((a, b) => a.name.localeCompare(b.name));
    return list;
}

function getPersonaOptionLabel(persona, allPersonas) {
    const duplicateCount = allPersonas.filter(item => item.name === persona.name).length;
    return duplicateCount > 1 ? `${persona.name}（${persona.avatar}）` : persona.name;
}

function getPersonaLockConflict(ctx, character, boundAvatar) {
    const personas = getPersonaList(ctx);
    const chatLockedAvatar = String(ctx?.chatMetadata?.persona || '').trim();
    if (chatLockedAvatar && chatLockedAvatar !== boundAvatar) {
        const locked = personas.find(persona => persona.avatar === chatLockedAvatar);
        return { lockType: 'chat', lockedName: locked?.name || chatLockedAvatar };
    }
    const descriptions = ctx?.powerUserSettings?.persona_descriptions;
    if (descriptions && typeof descriptions === 'object' && character?.avatar) {
        const connected = [];
        for (const [personaAvatar, description] of Object.entries(descriptions)) {
            const connections = Array.isArray(description?.connections) ? description.connections : [];
            if (connections.some(connection => connection && connection.type === 'character' && connection.id === character.avatar)) {
                const id = String(personaAvatar || '').trim();
                if (id) {
                    connected.push(id);
                }
            }
        }
        if (connected.length && !connected.includes(boundAvatar)) {
            const lockedAvatar = connected[0];
            const locked = personas.find(persona => persona.avatar === lockedAvatar);
            return { lockType: 'character', lockedName: locked?.name || lockedAvatar };
        }
    }
    return null;
}

function getCharacterUserResultWarning(result) {
    if (!result || result.applied || !result.personaName) {
        return '';
    }
    if (result.missing) {
        return `绑定用户「${result.personaName}」不存在，未切换用户`;
    }
    if (result.locked) {
        const lockLabel = result.lockType === 'chat' ? '当前聊天' : '当前角色';
        return `${lockLabel}已锁定用户「${result.lockedName}」，未自动切换到「${result.personaName}」，请先在酒馆里解除人设锁定`;
    }
    if (result.unsupported) {
        return '当前酒馆版本不支持自动切换用户人设';
    }
    if (result.failed) {
        return `切换用户「${result.personaName}」失败，请查看控制台日志`;
    }
    return '';
}

async function applyCharacterUser(ctx, character) {
    const result = {
        applied: false,
        missing: false,
        locked: false,
        unsupported: false,
        failed: false,
        lockType: '',
        lockedName: '',
        personaName: '',
    };
    const avatar = character?.avatar || '';
    const binding = avatar ? (getState(ctx).characterBindings?.[avatar] || {}) : {};
    const boundAvatar = String(binding.userAvatar || '').trim();
    if (!boundAvatar) {
        return result;
    }
    const personas = getPersonaList(ctx);
    const boundPersona = personas.find(persona => persona.avatar === boundAvatar);
    const boundName = boundPersona?.name || String(binding.userName || '').trim() || boundAvatar;
    result.personaName = boundName;
    if (!boundPersona) {
        result.missing = true;
        return result;
    }
    const conflict = getPersonaLockConflict(ctx, character, boundAvatar);
    if (conflict) {
        result.locked = true;
        result.lockType = conflict.lockType;
        result.lockedName = conflict.lockedName;
        return result;
    }
    const mod = await ensurePersonaRuntime();
    if (!mod) {
        result.unsupported = true;
        return result;
    }
    const currentAvatar = String(mod.user_avatar || '').trim();
    if (currentAvatar !== boundAvatar) {
        const powerUser = ctx?.powerUserSettings;
        const hadAutoLock = powerUser && typeof powerUser === 'object' && 'persona_auto_lock' in powerUser;
        const autoLockBefore = hadAutoLock ? powerUser.persona_auto_lock : undefined;
        if (hadAutoLock) {
            // 插件按角色切换用户时不希望触发酒馆的自动锁定人设功能
            powerUser.persona_auto_lock = false;
        }
        try {
            await mod.setUserAvatar(boundAvatar, { toastPersonaNameChange: false });
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 切换用户人设失败`, error);
            result.failed = true;
            return result;
        } finally {
            if (hadAutoLock) {
                powerUser.persona_auto_lock = autoLockBefore;
            }
        }
    }
    result.applied = true;
    return result;
}

/* ---------------------------- 角色删除 ---------------------------- */

function collectCharacterWorldRefs(character, state) {
    const avatar = character?.avatar || '';
    const refs = new Set();
    const add = value => {
        const name = typeof value === 'string' ? value.trim() : '';
        if (name) {
            refs.add(name);
        }
    };
    add(getCharacterCardWorld(character, avatar));
    for (const world of getOriginalCharacterExtras(avatar)) {
        add(world);
    }
    for (const world of findLiveCharLoreExtraBooks(avatar)) {
        add(world);
    }
    add(character?.data?.extensions?.world);
    const binding = avatar ? state?.characterBindings?.[avatar] : null;
    if (Array.isArray(binding?.worldBooks)) {
        binding.worldBooks.forEach(add);
    }
    return refs;
}

function getGloballyProtectedWorlds(ctx) {
    const protectedWorlds = new Set();
    const add = value => {
        const name = typeof value === 'string' ? value.trim() : '';
        if (name) {
            protectedWorlds.add(name);
        }
    };
    const root = worldInfoRuntimeRoot;
    if (root && typeof root === 'object') {
        if (Array.isArray(root.globalSelect)) {
            root.globalSelect.forEach(add);
        }
        if (Array.isArray(root.selectedWorldInfo)) {
            root.selectedWorldInfo.forEach(add);
        }
    }
    document.querySelectorAll('#world_info option:checked').forEach(option => add(option.textContent));
    const powerUser = ctx?.powerUserSettings || {};
    add(powerUser.persona_description_lorebook);
    const personas = powerUser.personas;
    if (personas && typeof personas === 'object') {
        Object.values(personas).forEach(persona => add(persona?.lorebook));
    }
    return protectedWorlds;
}

function buildCharacterDeletionPlan(ctx, avatars) {
    const state = getState(ctx);
    const characters = getCharacterList(ctx);
    const selectedSet = new Set(avatars);
    const targets = [];
    const worldRefsByAvatar = new Map();
    const candidateWorlds = new Set();
    for (const avatar of avatars) {
        const character = characters.find(item => item?.avatar === avatar);
        if (!character) {
            continue;
        }
        targets.push(character);
        const refs = collectCharacterWorldRefs(character, state);
        worldRefsByAvatar.set(avatar, refs);
        refs.forEach(world => candidateWorlds.add(world));
    }
    const protectedWorlds = getGloballyProtectedWorlds(ctx);
    for (const character of characters) {
        const avatar = character?.avatar;
        if (!avatar || selectedSet.has(avatar)) {
            continue;
        }
        collectCharacterWorldRefs(character, state).forEach(world => protectedWorlds.add(world));
    }
    const existingWorlds = new Set(getWorldBookNames());
    const worldsToDelete = [];
    const sharedWorlds = [];
    for (const world of candidateWorlds) {
        if (existingWorlds.size && !existingWorlds.has(world)) {
            continue;
        }
        if (protectedWorlds.has(world)) {
            sharedWorlds.push(world);
        } else {
            worldsToDelete.push(world);
        }
    }
    return { targets, worldRefsByAvatar, worldsToDelete, sharedWorlds };
}

function loadStScriptModule() {
    if (!stScriptModulePromise) {
        const candidates = [];
        try {
            candidates.push(new URL('../../../../script.js', import.meta.url).href);
        } catch {
            // 忽略
        }
        try {
            candidates.push(new URL('/script.js', location.origin).href);
        } catch {
            // 忽略
        }
        try {
            candidates.push(new URL('../../../script.js', import.meta.url).href);
        } catch {
            // 忽略
        }
        stScriptModulePromise = (async () => {
            for (const url of candidates) {
                try {
                    const mod = await import(url);
                    if (mod && (typeof mod.closeCurrentChat === 'function' || typeof mod.getCharacters === 'function')) {
                        return mod;
                    }
                } catch {
                    // 尝试下一个候选地址
                }
            }
            return null;
        })();
    }
    return stScriptModulePromise;
}

async function fetchCharacterChatFileNames(ctx, avatar) {
    try {
        const response = await fetch('/api/characters/chats', {
            method: 'POST',
            headers: ctx?.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar_url: avatar, simple: true }),
            cache: 'no-cache',
        });
        if (!response?.ok) {
            return [];
        }
        const data = await response.json();
        if (!data || data.error === true) {
            return [];
        }
        const list = Array.isArray(data) ? data : Object.values(data);
        return list
            .map(item => String(item?.file_name || item?.file_id || '').trim())
            .filter(Boolean);
    } catch {
        return [];
    }
}

async function deleteCharacterOnServer(ctx, avatar) {
    try {
        const response = await fetch('/api/characters/delete', {
            method: 'POST',
            headers: ctx?.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar_url: avatar, delete_chats: true }),
            cache: 'no-cache',
        });
        return { ok: !!response?.ok, status: response?.status };
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 删除角色卡失败：${avatar}`, error);
        return { ok: false, status: 0 };
    }
}

function removeWorldFromRuntime(root, worldName) {
    if (!root || typeof root !== 'object' || !worldName) {
        return false;
    }
    let changed = false;
    if (Array.isArray(root.globalSelect)) {
        const index = root.globalSelect.indexOf(worldName);
        if (index !== -1) {
            root.globalSelect.splice(index, 1);
            changed = true;
        }
    }
    if (Array.isArray(root.charLore)) {
        for (let index = root.charLore.length - 1; index >= 0; index--) {
            const entry = root.charLore[index];
            if (!entry || !Array.isArray(entry.extraBooks) || !entry.extraBooks.includes(worldName)) {
                continue;
            }
            const next = entry.extraBooks.filter(book => book !== worldName);
            changed = true;
            if (next.length) {
                entry.extraBooks = next;
            } else {
                root.charLore.splice(index, 1);
            }
        }
    }
    return changed;
}

function removeCharacterCharLore(avatar) {
    const fileName = stripAvatarExtension(avatar);
    const root = worldInfoRuntimeRoot;
    if (!fileName || !root || !Array.isArray(root.charLore)) {
        return false;
    }
    const before = root.charLore.length;
    root.charLore = root.charLore.filter(entry => !entry || entry.name !== fileName);
    return root.charLore.length !== before;
}

function removeWorldOptionFromDom(worldName) {
    document.querySelectorAll('#world_info option').forEach(option => {
        if (String(option.textContent || '').trim() === worldName) {
            option.remove();
        }
    });
}

async function deleteWorldBookByName(ctx, worldName) {
    let deleted = false;
    let usedModule = false;
    const mod = await loadWorldInfoModule();
    if (mod && typeof mod.deleteWorldInfo === 'function') {
        try {
            const result = await mod.deleteWorldInfo(worldName);
            deleted = !!result;
            usedModule = deleted;
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 删除世界书失败：${worldName}`, error);
        }
    }
    if (!deleted) {
        try {
            const response = await fetch('/api/worldinfo/delete', {
                method: 'POST',
                headers: ctx?.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
                body: JSON.stringify({ name: worldName }),
                cache: 'no-cache',
            });
            deleted = !!response?.ok;
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 删除世界书失败：${worldName}`, error);
            deleted = false;
        }
    }
    if (!deleted) {
        return false;
    }
    const changed = removeWorldFromRuntime(worldInfoRuntimeRoot, worldName);
    if (!usedModule && typeof ctx?.updateWorldInfoList === 'function') {
        try {
            await ctx.updateWorldInfoList();
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 刷新世界书列表失败`, error);
        }
    }
    removeWorldOptionFromDom(worldName);
    if (changed) {
        try {
            ctx.saveSettingsDebounced?.();
        } catch {
            // 忽略
        }
    }
    return true;
}

function removeCharacterAllowedRegex(ctx, avatars) {
    const ext = ctx?.extensionSettings;
    if (!ext || !Array.isArray(ext.character_allowed_regex) || !avatars.size) {
        return false;
    }
    const next = ext.character_allowed_regex.filter(avatar => !avatars.has(avatar));
    if (next.length === ext.character_allowed_regex.length) {
        return false;
    }
    ext.character_allowed_regex = next;
    return true;
}

function cleanupCharacterCaches(ctx, avatar) {
    const keys = [`AlertWI_${avatar}`, `AlertRegex_${avatar}`, `mediaWarningShown:${avatar}`];
    for (const key of keys) {
        try {
            ctx?.accountStorage?.removeItem?.(key);
        } catch {
            // 忽略
        }
        try {
            localStorage.removeItem(key);
        } catch {
            // 忽略
        }
    }
    try {
        if (ctx?.tagMap && typeof ctx.tagMap === 'object') {
            delete ctx.tagMap[avatar];
        }
    } catch {
        // 忽略
    }
    try {
        const attachments = ctx?.extensionSettings?.character_attachments;
        if (attachments && typeof attachments === 'object') {
            delete attachments[avatar];
        }
    } catch {
        // 忽略
    }
}

function cleanupPluginStateForDeletedCharacters(ctx, avatars) {
    const state = getState(ctx);
    let changed = false;
    const deletedList = Array.from(avatars || []);
    for (const avatar of deletedList) {
        if (state.characterBindings && Object.prototype.hasOwnProperty.call(state.characterBindings, avatar)) {
            delete state.characterBindings[avatar];
            changed = true;
        }
        originalCharacterWorlds.delete(avatar);
        originalCharacterExtras.delete(avatar);
        collapsedCharacterMeta.delete(avatar);
        selectedDeleteAvatars.delete(avatar);
        if (expandedCharacterAvatar === avatar) {
            expandedCharacterAvatar = null;
        }
        if (bindingEditState && bindingEditState.avatar === avatar) {
            bindingEditState = null;
        }
    }
    if (exportSelectedAvatar && deletedList.includes(exportSelectedAvatar)) {
        resetExportCharacterState();
    }
    if (changed) {
        saveState(ctx);
    }
    return changed;
}

function cleanupWorldReferencesFromBindings(ctx, deletedWorlds) {
    if (!deletedWorlds || !deletedWorlds.size) {
        return false;
    }
    const state = getState(ctx);
    let changed = false;
    for (const [avatar, binding] of Object.entries(state.characterBindings || {})) {
        if (!Array.isArray(binding?.worldBooks)) {
            continue;
        }
        const next = binding.worldBooks.filter(world => !deletedWorlds.has(world));
        if (next.length === binding.worldBooks.length) {
            continue;
        }
        changed = true;
        if (next.length) {
            binding.worldBooks = next;
        } else {
            delete binding.worldBooks;
            if (!Object.keys(binding).length) {
                delete state.characterBindings[avatar];
            }
        }
    }
    if (changed) {
        saveState(ctx);
    }
    return changed;
}

function removeDeletedCharactersLocally(ctx, deletedSet) {
    const list = getCharacterList(ctx);
    for (let index = list.length - 1; index >= 0; index--) {
        if (deletedSet.has(list[index]?.avatar)) {
            list.splice(index, 1);
        }
    }
}

async function refreshCharactersAfterDeletion(ctx, deletedSet, wasCurrentDeleted, currentAlreadyClosed) {
    if (wasCurrentDeleted) {
        let currentClosed = !!currentAlreadyClosed;
        if (!currentClosed) {
            const mod = await loadStScriptModule();
            if (mod && typeof mod.closeCurrentChat === 'function') {
                try {
                    const result = await mod.closeCurrentChat();
                    if (result !== false) {
                        currentClosed = true;
                    }
                } catch (error) {
                    console.warn(`[${MODULE_NAME}] 关闭当前聊天失败`, error);
                }
            }
        }
        if (currentClosed && typeof ctx.getCharacters === 'function') {
            try {
                await ctx.getCharacters();
                return;
            } catch (error) {
                console.warn(`[${MODULE_NAME}] 刷新角色卡列表失败`, error);
            }
        }
        removeDeletedCharactersLocally(ctx, deletedSet);
        if (typeof ctx.selectCharacterById === 'function') {
            const remaining = getCharacterList(ctx);
            if (remaining.length) {
                try {
                    await ctx.selectCharacterById(0, { switchMenu: false });
                } catch (error) {
                    console.warn(`[${MODULE_NAME}] 切换剩余角色失败`, error);
                }
            }
        }
        return;
    }
    if (typeof ctx.getCharacters === 'function') {
        try {
            await ctx.getCharacters();
            return;
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 刷新角色卡列表失败`, error);
        }
    }
    removeDeletedCharactersLocally(ctx, deletedSet);
}

async function emitCharacterDeletionEvents(ctx, character, avatar, chatFileNames, index) {
    const eventSource = ctx?.eventSource;
    const eventTypes = ctx?.eventTypes || {};
    if (!eventSource || typeof eventSource.emit !== 'function') {
        return;
    }
    const chatDeletedType = eventTypes.CHAT_DELETED || 'chat_deleted';
    for (const fileName of chatFileNames) {
        const name = String(fileName).replace(/\.jsonl$/i, '');
        if (!name) {
            continue;
        }
        try {
            await eventSource.emit(chatDeletedType, name);
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 发送聊天删除事件失败`, error);
        }
    }
    const characterDeletedType = eventTypes.CHARACTER_DELETED || 'characterDeleted';
    try {
        await eventSource.emit(characterDeletedType, { id: index, character });
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 发送角色删除事件失败`, error);
    }
}

function updateDeleteSelectionUI() {
    if (deleteMode) {
        const statusEl = document.getElementById('st-uas-char-status');
        if (statusEl) {
            statusEl.textContent = `多选删除：已选 ${selectedDeleteAvatars.size} 个角色`;
        }
    }
    document.querySelectorAll('#st-uas-char-list .st-uas-char-item').forEach(row => {
        const avatar = row.dataset.avatar;
        const checked = !!avatar && selectedDeleteAvatars.has(avatar);
        row.classList.toggle('is-selected', checked);
        const checkbox = row.querySelector('input[data-role="char-delete-checkbox"]');
        if (checkbox instanceof HTMLInputElement) {
            checkbox.checked = checked;
        }
    });
}

function exitDeleteMode() {
    deleteMode = false;
    selectedDeleteAvatars.clear();
    closeDeleteConfirmDialog();
    refreshUI();
}

function updateDeleteButtonsBusy(busy) {
    const toggle = document.getElementById('st-uas-delete-characters');
    if (toggle) {
        toggle.disabled = busy;
    }
    const cancelMode = document.getElementById('st-uas-delete-cancel-mode');
    if (cancelMode) {
        cancelMode.disabled = busy;
    }
    const ok = document.getElementById('st-uas-delete-confirm-ok');
    if (ok) {
        ok.disabled = busy;
        ok.textContent = busy ? '删除中…' : '确认删除';
    }
    const cancelConfirm = document.getElementById('st-uas-delete-confirm-cancel');
    if (cancelConfirm) {
        cancelConfirm.disabled = busy;
    }
    document.querySelectorAll('#st-uas-char-list input[data-role="char-delete-checkbox"]').forEach(checkbox => {
        if (checkbox instanceof HTMLInputElement) {
            checkbox.disabled = busy;
        }
    });
}

function closeDeleteConfirmDialog() {
    const modal = document.getElementById('st-uas-delete-confirm');
    if (modal) {
        modal.hidden = true;
    }
    deleteConfirmOpen = false;
}

async function openDeleteConfirmDialog() {
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    await ensureWorldInfoRuntime();
    const avatars = Array.from(selectedDeleteAvatars).filter(avatar => !!findCharacterByAvatar(ctx, avatar));
    if (!avatars.length) {
        selectedDeleteAvatars.clear();
        updateDeleteSelectionUI();
        toast('warning', '请先勾选要删除的角色');
        return;
    }
    const plan = buildCharacterDeletionPlan(ctx, avatars);
    const body = document.getElementById('st-uas-delete-confirm-body');
    if (body) {
        body.textContent = '';
        const intro = document.createElement('div');
        intro.className = 'st-uas-delete-confirm-intro';
        intro.textContent = `将永久删除以下 ${plan.targets.length} 个角色及其全部内容：`;
        const list = document.createElement('ul');
        list.className = 'st-uas-delete-confirm-list';
        for (const character of plan.targets) {
            const item = document.createElement('li');
            item.textContent = character.name || character.avatar || '未命名角色';
            list.appendChild(item);
        }
        body.append(intro, list);
        if (plan.worldsToDelete.length) {
            const worldsLine = document.createElement('div');
            worldsLine.className = 'st-uas-delete-confirm-worlds';
            worldsLine.textContent = `将同时删除角色专属世界书：${plan.worldsToDelete.join('、')}`;
            body.appendChild(worldsLine);
        }
        if (plan.sharedWorlds.length) {
            const sharedLine = document.createElement('div');
            sharedLine.className = 'st-uas-delete-confirm-shared';
            sharedLine.textContent = `以下世界书仍被其他角色或全局使用，将保留：${plan.sharedWorlds.join('、')}`;
            body.appendChild(sharedLine);
        }
    }
    const modal = document.getElementById('st-uas-delete-confirm');
    if (!modal) {
        return;
    }
    modal.hidden = false;
    deleteConfirmOpen = true;
    updateDeleteButtonsBusy(false);
    const cancelButton = document.getElementById('st-uas-delete-confirm-cancel');
    requestAnimationFrame(() => {
        try {
            cancelButton?.focus?.({ preventScroll: true });
        } catch {
            // 忽略
        }
    });
}

async function executeCharacterDeletion() {
    if (deleteInProgress) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        closeDeleteConfirmDialog();
        return;
    }
    const avatars = Array.from(selectedDeleteAvatars).filter(avatar => !!findCharacterByAvatar(ctx, avatar));
    if (!avatars.length) {
        closeDeleteConfirmDialog();
        updateDeleteSelectionUI();
        toast('warning', '请先勾选要删除的角色');
        return;
    }
    deleteInProgress = true;
    updateDeleteButtonsBusy(true);
    closeDeleteConfirmDialog();
    let currentClosedBeforeDelete = false;
    let deletingCurrent = false;
    let currentAvatar = '';
    try {
        await ensureWorldInfoRuntime();
        const plan = buildCharacterDeletionPlan(ctx, avatars);
        const targetsByAvatar = new Map(plan.targets.map(character => [character.avatar, character]));
        const charactersBefore = getCharacterList(ctx).slice();
        currentAvatar = getCurrentCharacterAvatar(ctx);
        deletingCurrent = targetsByAvatar.has(currentAvatar);

        if (deletingCurrent) {
            const scriptModule = await loadStScriptModule();
            if (scriptModule && typeof scriptModule.closeCurrentChat === 'function') {
                try {
                    const closed = await scriptModule.closeCurrentChat();
                    if (closed === false) {
                        toast('warning', '请先停止消息生成，再删除当前角色');
                        deleteInProgress = false;
                        updateDeleteButtonsBusy(false);
                        refreshUI();
                        return;
                    }
                    currentClosedBeforeDelete = true;
                } catch (error) {
                    console.warn(`[${MODULE_NAME}] 关闭当前聊天失败`, error);
                }
            }
        }

        const succeeded = [];
        const failed = [];
        const chatsByAvatar = new Map();
        for (const avatar of avatars) {
            const character = targetsByAvatar.get(avatar);
            if (!character) {
                continue;
            }
            const chatFileNames = await fetchCharacterChatFileNames(ctx, avatar);
            const result = await deleteCharacterOnServer(ctx, avatar);
            if (result.ok) {
                succeeded.push(avatar);
                chatsByAvatar.set(avatar, chatFileNames);
            } else {
                failed.push({ avatar, name: character.name || avatar, status: result.status });
            }
        }
        const succeededSet = new Set(succeeded);

        const remainingWorldRefs = getGloballyProtectedWorlds(ctx);
        const stateAfterDelete = getState(ctx);
        for (const character of getCharacterList(ctx)) {
            const avatar = character?.avatar;
            if (!avatar || succeededSet.has(avatar)) {
                continue;
            }
            collectCharacterWorldRefs(character, stateAfterDelete).forEach(world => remainingWorldRefs.add(world));
        }
        const existingWorlds = new Set(getWorldBookNames());
        const worldsToDelete = [];
        for (const avatar of succeeded) {
            const refs = plan.worldRefsByAvatar.get(avatar);
            if (!refs) {
                continue;
            }
            for (const world of refs) {
                if (remainingWorldRefs.has(world)) {
                    continue;
                }
                if (existingWorlds.size && !existingWorlds.has(world)) {
                    continue;
                }
                if (!worldsToDelete.includes(world)) {
                    worldsToDelete.push(world);
                }
            }
        }
        const deletedWorlds = new Set();
        const failedWorlds = [];
        for (const world of worldsToDelete) {
            const ok = await deleteWorldBookByName(ctx, world);
            if (ok) {
                deletedWorlds.add(world);
            } else {
                failedWorlds.push(world);
            }
        }

        if (succeeded.length) {
            let runtimeChanged = false;
            for (const avatar of succeeded) {
                if (removeCharacterCharLore(avatar)) {
                    runtimeChanged = true;
                }
                for (const world of deletedWorlds) {
                    if (removeWorldFromRuntime(worldInfoRuntimeRoot, world)) {
                        runtimeChanged = true;
                    }
                }
                cleanupCharacterCaches(ctx, avatar);
            }
            const regexChanged = removeCharacterAllowedRegex(ctx, succeededSet);
            cleanupWorldReferencesFromBindings(ctx, deletedWorlds);
            if (runtimeChanged || regexChanged) {
                try {
                    ctx.saveSettingsDebounced?.();
                } catch {
                    // 忽略
                }
            }
            for (const avatar of succeeded) {
                const index = charactersBefore.findIndex(character => character?.avatar === avatar);
                await emitCharacterDeletionEvents(
                    ctx,
                    targetsByAvatar.get(avatar),
                    avatar,
                    chatsByAvatar.get(avatar) || [],
                    index,
                );
            }
            await refreshCharactersAfterDeletion(ctx, succeededSet, deletingCurrent, currentClosedBeforeDelete);
        } else if (currentClosedBeforeDelete) {
            const originalIndex = charactersBefore.findIndex(character => character?.avatar === currentAvatar);
            if (originalIndex >= 0 && typeof ctx.selectCharacterById === 'function') {
                try {
                    await ctx.selectCharacterById(originalIndex, { switchMenu: false });
                } catch {
                    // 忽略
                }
            }
        }

        cleanupPluginStateForDeletedCharacters(ctx, succeeded);
        for (const avatar of succeeded) {
            selectedDeleteAvatars.delete(avatar);
        }
        const failedSet = new Set(failed.map(item => item.avatar));
        selectedDeleteAvatars.clear();
        failedSet.forEach(avatar => selectedDeleteAvatars.add(avatar));
        deleteMode = failed.length > 0;

        if (succeeded.length) {
            const names = succeeded.map(avatar => targetsByAvatar.get(avatar)?.name || avatar);
            const parts = [`已删除 ${succeeded.length} 个角色：${names.join('、')}`];
            if (deletedWorlds.size) {
                parts.push(`已清理世界书：${Array.from(deletedWorlds).join('、')}`);
            }
            if (failedWorlds.length) {
                parts.push(`世界书清理失败：${failedWorlds.join('、')}`);
            }
            toast(failed.length || failedWorlds.length ? 'warning' : 'success', parts.join('；'));
        }
        if (failed.length) {
            toast('error', `删除失败：${failed.map(item => item.name).join('、')}`);
        }
        deleteInProgress = false;
        deleteConfirmOpen = false;
        updateDeleteButtonsBusy(false);
        refreshUI();
    } catch (error) {
        console.error(`[${MODULE_NAME}] 删除角色失败`, error);
        toast('error', `删除角色失败：${error?.message || '未知错误'}`);
        deleteInProgress = false;
        deleteConfirmOpen = false;
        updateDeleteButtonsBusy(false);
        refreshUI();
    }
}

async function readLocalCharacters(forceReload = false) {
    if (characterReadInProgress) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    characterReadInProgress = true;
    refreshUI();
    try {
        await ensureWorldInfoRuntime();
        let list = getCharacterList(ctx);
        if ((!list.length || forceReload) && typeof ctx.getCharacters === 'function') {
            try {
                await ctx.getCharacters();
            } catch (error) {
                console.warn(`[${MODULE_NAME}] 重新读取角色卡列表失败`, error);
            }
            list = getCharacterList(ctx);
        }
        let loadedCount = 0;
        for (let index = 0; index < list.length; index++) {
            const character = list[index];
            if (!character) {
                continue;
            }
            if (character.shallow && typeof ctx.unshallowCharacter === 'function') {
                try {
                    await ctx.unshallowCharacter(index);
                } catch (error) {
                    console.warn(`[${MODULE_NAME}] 读取角色卡数据失败：${character.name || character.avatar || index}`, error);
                }
            }
            loadedCount++;
        }
        charactersLoaded = true;
        expandedCharacterAvatar = null;
        pendingCharacterBindFocus = '';
        bindingEditState = null;
        toast('success', forceReload
            ? `已刷新并重新读取 ${loadedCount} 张本地角色卡`
            : `已读取 ${loadedCount} 张本地角色卡`);
    } finally {
        characterReadInProgress = false;
        refreshUI();
    }
}

/* ---------------------------- 聊天导出 ---------------------------- */

function parseExportTimestamp(value) {
    if (value === null || value === undefined || value === '') {
        return 0;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value > 1e12 ? value : value * 1000;
    }
    const text = String(value).trim();
    if (/^\d+(?:\.\d+)?$/.test(text)) {
        const numeric = Number(text);
        if (Number.isFinite(numeric)) {
            return numeric > 1e12 ? numeric : numeric * 1000;
        }
    }
    const parsed = Date.parse(text);
    return Number.isNaN(parsed) ? 0 : parsed;
}

function formatExportDateTime(timestamp) {
    if (!timestamp) {
        return '';
    }
    const date = new Date(timestamp);
    if (Number.isNaN(date.getTime())) {
        return '';
    }
    const pad = number => String(number).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function normalizeExportChatMeta(item) {
    const fileName = String(item?.file_name || '').trim();
    const fileId = String(item?.file_id || fileName.replace(/\.jsonl$/i, '')).trim();
    const preview = String(item?.mes ?? item?.last_message ?? '').replace(/\s+/g, ' ').trim();
    const count = Number(item?.chat_items ?? item?.message_count ?? item?.count ?? 0) || 0;
    const timestamp = parseExportTimestamp(item?.last_mes ?? item?.last_message_date ?? item?.mtime ?? item?.modified ?? null);
    return {
        fileId: fileId || fileName.replace(/\.jsonl$/i, ''),
        fileName: fileName || `${fileId}.jsonl`,
        preview,
        count,
        timestamp,
    };
}

function normalizeExportMessages(raw) {
    const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.chat) ? raw.chat : []);
    const messages = [];
    for (const item of list) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const hasMes = Object.prototype.hasOwnProperty.call(item, 'mes');
        const hasSwipes = Array.isArray(item.swipes);
        if (!hasMes && !hasSwipes) {
            continue;
        }
        let text = typeof item.mes === 'string' ? item.mes : '';
        if (!text && hasSwipes && item.swipes.length) {
            const index = Number.isInteger(item.swipe_id) && item.swipe_id >= 0 && item.swipe_id < item.swipes.length
                ? item.swipe_id
                : 0;
            text = typeof item.swipes[index] === 'string' ? item.swipes[index] : '';
        }
        if (!text.trim()) {
            continue;
        }
        messages.push({
            name: String(item.name || (item.is_user ? '用户' : '角色')).trim() || (item.is_user ? '用户' : '角色'),
            isUser: !!item.is_user,
            isSystem: !!item.is_system,
            text,
            timestamp: parseExportTimestamp(item.send_date),
        });
    }
    return messages;
}

function escapeExportHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function renderExportInlineMarkdown(text) {
    let html = escapeExportHtml(text);
    html = html.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
    html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    html = html.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
    html = html.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    return html;
}

function renderExportPlainText(text) {
    const normalized = String(text ?? '').replace(/\r\n?/g, '\n').trim();
    if (!normalized) {
        return '';
    }
    const blocks = [];
    for (const paragraph of normalized.split(/\n{2,}/)) {
        const lines = paragraph.split('\n');
        if (lines.every(line => /^\s*>\s?/.test(line))) {
            const quoteText = lines.map(line => line.replace(/^\s*>\s?/, '')).join('\n');
            blocks.push(`<blockquote>${renderExportInlineMarkdown(quoteText).replace(/\n/g, '<br>')}</blockquote>`);
        } else {
            blocks.push(`<p>${renderExportInlineMarkdown(paragraph).replace(/\n/g, '<br>')}</p>`);
        }
    }
    return blocks.join('');
}

function splitExportFencedSegments(text) {
    const lines = String(text ?? '').replace(/\r\n?/g, '\n').split('\n');
    const segments = [];
    let buffer = [];
    let fenceChar = '';
    let fenceLang = '';
    const flushText = () => {
        if (!buffer.length) {
            return;
        }
        const content = buffer.join('\n');
        buffer = [];
        if (content.trim()) {
            segments.push({ type: 'text', content });
        }
    };
    for (const line of lines) {
        if (!fenceChar) {
            const open = line.match(/^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/);
            if (open) {
                flushText();
                fenceChar = open[1][0];
                fenceLang = String(open[2] || '').trim().toLowerCase();
            } else {
                buffer.push(line);
            }
        } else {
            const close = line.match(/^\s*(`{3,}|~{3,})\s*$/);
            if (close && close[1][0] === fenceChar) {
                segments.push({ type: 'code', lang: fenceLang, content: buffer.join('\n') });
                buffer = [];
                fenceChar = '';
                fenceLang = '';
            } else {
                buffer.push(line);
            }
        }
    }
    if (fenceChar) {
        segments.push({ type: 'code', lang: fenceLang, content: buffer.join('\n') });
    } else {
        flushText();
    }
    return segments;
}

const LIVE_FRONTEND_LANGS = new Set(['html', 'htm', 'svg', 'js', 'javascript', 'mjs', 'vue', 'xml']);
const LIVE_HTML_PATTERN = /<\/?(?:style|script|div|section|article|span|svg|canvas|details|summary|table|thead|tbody|tr|td|th|iframe|video|audio|button|input|select|textarea|form|label|ul|ol|li|img|marquee|dialog|progress|meter|h[1-6]|p)\b[^>]*>/i;

const EXPORT_FRAME_BASE_CSS = [
    'html,body{margin:0;padding:0;background:transparent;}',
    '*{box-sizing:border-box;}',
    'body{font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif;',
    'font-size:15px;line-height:1.78;color:#2b2924;overflow-wrap:anywhere;word-break:break-word;white-space:pre-wrap;}',
    'img,video,canvas{max-width:100%;height:auto;}a{color:#2f6d63;}',
].join('');

const EXPORT_DOCUMENT_CSS = `
:root {
    color-scheme: light;
    --bg: #f3ede2;
    --paper: #fffdf8;
    --ink: #2a2722;
    --ink-soft: #5f584d;
    --muted: #8b8173;
    --line: rgba(58, 48, 36, 0.14);
    --accent: #245c56;
    --accent-soft: rgba(36, 92, 86, 0.1);
    --accent-2: #b25d3a;
    --user-1: #1f4e49;
    --user-2: #2a655d;
    --shadow: 0 18px 50px rgba(58, 43, 27, 0.1);
}
* { box-sizing: border-box; }
html { scroll-behavior: smooth; }
body {
    margin: 0;
    color: var(--ink);
    background:
        radial-gradient(circle at 10% -4%, rgba(178, 93, 58, 0.14), transparent 34rem),
        radial-gradient(circle at 92% 12%, rgba(36, 92, 86, 0.13), transparent 32rem),
        linear-gradient(180deg, #f7f2e9 0%, var(--bg) 32rem, #efe7da 100%);
    background-attachment: fixed;
    font-family: "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-size: 15.5px;
    line-height: 1.75;
    -webkit-font-smoothing: antialiased;
}
.export-page { max-width: 960px; margin: 0 auto; padding: 0 24px; }
.export-header { padding: 48px 0 24px; }
.hero-card {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 22px;
    padding: 28px;
    border: 1px solid var(--line);
    border-radius: 28px;
    background: linear-gradient(135deg, rgba(255, 253, 248, 0.95), rgba(255, 249, 238, 0.8));
    box-shadow: var(--shadow);
}
.hero-avatar {
    flex: 0 0 auto;
    display: grid;
    place-items: center;
    width: 88px;
    height: 88px;
    border-radius: 24px;
    color: #fbf6ec;
    background: linear-gradient(135deg, var(--accent) 0%, #3f7d74 68%, #5a9589 100%);
    box-shadow: 0 14px 30px rgba(36, 92, 86, 0.25);
    font-family: "Noto Serif SC", "Songti SC", "STSong", Georgia, serif;
    font-size: 40px;
    font-weight: 700;
    line-height: 1;
}
.hero-main { flex: 1 1 240px; min-width: 0; }
.hero-eyebrow {
    font-size: 11px;
    font-weight: 700;
    letter-spacing: 0.22em;
    text-transform: uppercase;
    color: var(--accent-2);
}
.hero-title {
    margin: 6px 0 5px;
    font-family: "Noto Serif SC", "Songti SC", "STSong", Georgia, serif;
    font-size: clamp(28px, 5vw, 42px);
    font-weight: 700;
    line-height: 1.15;
    overflow-wrap: anywhere;
}
.hero-subtitle { font-size: 13px; color: var(--muted); }
.hero-tags { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 10px; }
.tag-pill {
    display: inline-flex;
    align-items: center;
    padding: 2px 9px;
    border: 1px solid rgba(178, 93, 58, 0.22);
    border-radius: 999px;
    background: rgba(178, 93, 58, 0.08);
    color: #8c472b;
    font-size: 11.5px;
    line-height: 1.5;
    overflow-wrap: anywhere;
}
.hero-actions { flex: 0 0 auto; margin-left: auto; }
.print-button {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    padding: 9px 14px;
    border: 1px solid var(--line);
    border-radius: 12px;
    background: var(--paper);
    color: var(--ink-soft);
    font: inherit;
    font-size: 12.5px;
    cursor: pointer;
    transition: border-color 0.18s ease, color 0.18s ease, background-color 0.18s ease;
}
.print-button:hover { border-color: rgba(36, 92, 86, 0.4); color: var(--accent); background: #fff; }
.session-nav {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin: 0 0 28px;
    padding: 10px;
    border: 1px solid var(--line);
    border-radius: 16px;
    background: rgba(255, 253, 248, 0.72);
}
.session-nav-link {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    max-width: 100%;
    padding: 6px 11px;
    border-radius: 999px;
    color: var(--ink-soft);
    font-size: 12.5px;
    text-decoration: none;
    transition: background-color 0.16s ease, color 0.16s ease;
}
.session-nav-link:hover { background: var(--accent-soft); color: var(--accent); }
.session-nav-num { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10.5px; font-weight: 700; color: var(--accent-2); }
.session { margin: 0 0 46px; scroll-margin-top: 18px; }
.session-header { display: flex; align-items: flex-start; gap: 14px; margin: 0 0 18px; padding: 0 6px; }
.session-index {
    flex: 0 0 auto;
    color: rgba(36, 92, 86, 0.32);
    font-family: Georgia, "Times New Roman", serif;
    font-size: 36px;
    font-weight: 700;
    line-height: 0.95;
}
.session-heading { min-width: 0; }
.session-title {
    margin: 0;
    font-family: "Noto Serif SC", "Songti SC", "STSong", Georgia, serif;
    font-size: 19px;
    font-weight: 700;
    line-height: 1.35;
    overflow-wrap: anywhere;
}
.session-meta { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 4px; color: var(--muted); font-size: 12px; }
.session-messages { display: flex; flex-direction: column; gap: 18px; }
.msg { display: flex; align-items: flex-start; gap: 12px; max-width: 100%; animation: msg-rise 0.36s ease both; }
@keyframes msg-rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } }
.msg-avatar {
    flex: 0 0 auto;
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 14px;
    font-family: "Noto Serif SC", "Songti SC", "STSong", Georgia, serif;
    font-size: 17px;
    font-weight: 700;
    line-height: 1;
}
.msg--character .msg-avatar { color: #fffdf8; background: linear-gradient(135deg, #245c56, #3f7d74); }
.msg--user .msg-avatar { color: #fffaf2; background: linear-gradient(135deg, #b25d3a, #d27a4a); }
.msg-main { display: flex; flex-direction: column; align-items: flex-start; gap: 6px; min-width: 0; max-width: min(78%, 720px); }
.msg--user { flex-direction: row-reverse; }
.msg--user .msg-main { align-items: flex-end; }
.msg-meta { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; padding: 0 4px; color: var(--muted); font-size: 11.5px; }
.msg--user .msg-meta { flex-direction: row-reverse; }
.msg-name { color: var(--ink-soft); font-size: 13px; font-weight: 700; }
.msg-role {
    padding: 1px 6px;
    border: 1px solid var(--line);
    border-radius: 999px;
    font-size: 10px;
    letter-spacing: 0.06em;
    line-height: 1.5;
}
.msg--character .msg-role { color: var(--accent); border-color: rgba(36, 92, 86, 0.26); background: rgba(36, 92, 86, 0.08); }
.msg--user .msg-role { color: var(--accent-2); border-color: rgba(178, 93, 58, 0.28); background: rgba(178, 93, 58, 0.08); }
.msg-time { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10.5px; }
.msg-bubble {
    max-width: 100%;
    padding: 14px 18px;
    border-radius: 20px;
    font-size: 15px;
    line-height: 1.8;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.msg--character .msg-bubble {
    border: 1px solid var(--line);
    border-top-left-radius: 6px;
    background: var(--paper);
    box-shadow: 0 8px 24px rgba(58, 43, 27, 0.06);
}
.msg--user .msg-bubble {
    border-top-right-radius: 6px;
    color: #f7f2e8;
    background: linear-gradient(135deg, var(--user-1) 0%, var(--user-2) 100%);
    box-shadow: 0 10px 26px rgba(31, 78, 73, 0.22);
}
.msg-text > :first-child { margin-top: 0; }
.msg-text > :last-child { margin-bottom: 0; }
.msg-text p { margin: 0 0 0.72em; }
.msg-text blockquote { margin: 0.6em 0; padding: 0.3em 0.9em; border-left: 3px solid currentColor; opacity: 0.84; }
.msg-text ul, .msg-text ol { margin: 0.6em 0; padding-left: 1.4em; }
.inline-code {
    padding: 1px 5px;
    border-radius: 5px;
    background: rgba(36, 92, 86, 0.1);
    color: var(--accent);
    font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace;
    font-size: 0.88em;
}
.msg--user .inline-code { background: rgba(255, 255, 255, 0.16); color: #fff; }
.msg-bubble a { color: inherit; text-decoration: underline; text-underline-offset: 2px; }
.live-block {
    margin: 10px 0;
    overflow: hidden;
    border: 1px solid rgba(58, 48, 36, 0.14);
    border-radius: 14px;
    background: #f8f3ea;
    color: var(--ink);
    text-align: left;
}
.live-block:first-child { margin-top: 0; }
.live-block:last-child { margin-bottom: 0; }
.live-block-bar {
    display: flex;
    align-items: center;
    gap: 7px;
    padding: 6px 10px;
    border-bottom: 1px solid rgba(58, 48, 36, 0.09);
    background: rgba(36, 92, 86, 0.07);
    color: var(--muted);
    font-size: 11px;
    letter-spacing: 0.03em;
}
.live-dot { width: 7px; height: 7px; border-radius: 50%; background: #3aa17e; box-shadow: 0 0 0 3px rgba(58, 161, 126, 0.14); }
.live-label { color: var(--accent); font-weight: 700; }
.live-lang { margin-left: auto; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10px; opacity: 0.82; }
.live-frame { display: block; width: 100%; height: 120px; border: 0; background: transparent; }
.live-source { border-top: 1px solid rgba(58, 48, 36, 0.08); font-size: 12px; }
.live-source summary { padding: 7px 10px; color: var(--muted); cursor: pointer; user-select: none; }
.live-source pre { margin: 0; padding: 11px 12px; overflow: auto; max-height: 280px; background: #2c2a25; color: #f1eadf; font-size: 12px; line-height: 1.6; }
.code-block { margin: 10px 0; overflow: hidden; border: 1px solid rgba(0, 0, 0, 0.12); border-radius: 12px; background: #2c2a25; color: #f1eadf; text-align: left; }
.code-block:first-child { margin-top: 0; }
.code-block:last-child { margin-bottom: 0; }
.code-block-lang { padding: 4px 10px; background: rgba(255, 255, 255, 0.06); color: #cfc5b4; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; font-size: 10px; letter-spacing: 0.08em; text-transform: uppercase; }
.code-block pre { margin: 0; padding: 12px; overflow: auto; font-size: 12.5px; line-height: 1.6; }
.code-block code, .live-source code { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; }
.msg--system { justify-content: center; }
.system-pill {
    max-width: 86%;
    padding: 5px 12px;
    border: 1px dashed var(--line);
    border-radius: 999px;
    background: rgba(255, 253, 248, 0.72);
    color: var(--muted);
    font-size: 12px;
    text-align: center;
    white-space: pre-wrap;
    overflow-wrap: anywhere;
}
.empty-chat { padding: 22px; border: 1px dashed var(--line); border-radius: 16px; color: var(--muted); text-align: center; font-size: 13px; }
.export-footer { padding: 14px 0 48px; color: var(--muted); font-size: 12px; text-align: center; }
@media (max-width: 640px) {
    .export-page { padding: 0 14px; }
    .export-header { padding: 26px 0 18px; }
    .hero-card { gap: 15px; padding: 20px; border-radius: 22px; }
    .hero-avatar { width: 64px; height: 64px; border-radius: 18px; font-size: 28px; }
    .hero-actions { width: 100%; margin-left: 0; }
    .session-header { gap: 10px; }
    .session-index { font-size: 28px; }
    .msg { gap: 9px; }
    .msg-avatar { width: 34px; height: 34px; border-radius: 12px; font-size: 15px; }
    .msg-main { max-width: calc(100% - 43px); }
    .msg-bubble { padding: 12px 14px; border-radius: 18px; font-size: 14.5px; }
    .session-nav { margin-bottom: 22px; }
}
@media print {
    html { scroll-behavior: auto; }
    body { background: #fff; color: #111; }
    .export-page { max-width: none; padding: 0; }
    .print-button, .session-nav { display: none !important; }
    .hero-card, .msg-bubble, .live-block { box-shadow: none; }
    .msg { break-inside: avoid; animation: none; }
}
@media (prefers-reduced-motion: reduce) {
    html { scroll-behavior: auto; }
    .msg { animation: none; }
}
`;

function renderExportMessageHtml(message, characterName, nextFrameId) {
    if (message.isSystem) {
        return `<div class="msg msg--system" data-role="system"><span class="system-pill">${escapeExportHtml(message.text.trim())}</span></div>`;
    }
    const isUser = !!message.isUser;
    const name = message.name || (isUser ? '用户' : characterName);
    const initial = String(name).trim().slice(0, 1) || (isUser ? '你' : characterName.slice(0, 1) || '角');
    const timeText = formatExportDateTime(message.timestamp);
    const segments = splitExportFencedSegments(message.text);
    const contentParts = [];
    for (const segment of segments) {
        if (segment.type === 'code') {
            const live = LIVE_FRONTEND_LANGS.has(segment.lang) || (!segment.lang && LIVE_HTML_PATTERN.test(segment.content));
            if (live) {
                contentParts.push(renderExportLiveFrame(nextFrameId(), segment.content, segment.lang || 'html', false));
            } else {
                contentParts.push(`<div class="code-block"><div class="code-block-lang">${escapeExportHtml(segment.lang || 'code')}</div><pre><code>${escapeExportHtml(segment.content)}</code></pre></div>`);
            }
        } else if (LIVE_HTML_PATTERN.test(segment.content)) {
            contentParts.push(renderExportLiveFrame(nextFrameId(), segment.content, 'html', true));
        } else {
            contentParts.push(renderExportPlainText(segment.content));
        }
    }
    const contentHtml = contentParts.join('') || '<p>（空消息）</p>';
    const roleClass = isUser ? 'msg--user' : 'msg--character';
    return `<article class="msg ${roleClass}" data-role="${isUser ? 'user' : 'character'}">
    <div class="msg-avatar" aria-hidden="true">${escapeExportHtml(initial)}</div>
    <div class="msg-main">
        <div class="msg-meta">
            <span class="msg-name">${escapeExportHtml(name)}</span>
            <span class="msg-role">${isUser ? '用户' : '角色'}</span>
            ${timeText ? `<time class="msg-time">${escapeExportHtml(timeText)}</time>` : ''}
        </div>
        <div class="msg-bubble"><div class="msg-text">${contentHtml}</div></div>
    </div>
</article>`;
}

function renderExportLiveFrameSrcdoc(frameId, code, lang, isRaw) {
    const resizeScript = `<script>(function(){
        function sendHeight(){
            var doc = document.documentElement;
            var body = document.body;
            var height = Math.max(doc ? doc.scrollHeight : 0, body ? body.scrollHeight : 0, body ? body.offsetHeight : 0);
            parent.postMessage({ type: 'st-uas-export-height', id: ${JSON.stringify(frameId)}, height: height }, '*');
        }
        window.addEventListener('load', function(){ sendHeight(); setTimeout(sendHeight, 150); setTimeout(sendHeight, 600); });
        document.addEventListener('click', function(){ setTimeout(sendHeight, 80); }, true);
        document.addEventListener('input', function(){ setTimeout(sendHeight, 80); }, true);
        if (window.ResizeObserver) { try { new ResizeObserver(sendHeight).observe(document.body); } catch (error) {} }
    })();<\/script>`;
    let bodyContent = '';
    if (lang === 'js' || lang === 'javascript' || lang === 'mjs') {
        const safeScript = String(code).replace(/<\/script/gi, '<\\/script');
        bodyContent = `<div id="app"></div><script>${safeScript}<\/script>`;
    } else if (lang === 'svg') {
        bodyContent = `<div style="display:flex;justify-content:center;padding:8px 0;">${code}</div>`;
    } else {
        bodyContent = String(code);
    }
    return `<!doctype html><html><head><meta charset="utf-8"><style>${EXPORT_FRAME_BASE_CSS}</style></head><body>${bodyContent}${resizeScript}</body></html>`;
}

function renderExportLiveFrame(frameId, code, lang, isRaw) {
    const srcdoc = renderExportLiveFrameSrcdoc(frameId, code, lang, isRaw);
    const label = isRaw ? '含前端代码' : `${lang || 'html'} · 前端效果`;
    return `<div class="live-block${isRaw ? ' live-block--raw' : ''}">
    <div class="live-block-bar">
        <span class="live-dot" aria-hidden="true"></span>
        <span class="live-label">前端效果预览</span>
        <span class="live-lang">${escapeExportHtml(label)}</span>
    </div>
    <iframe class="live-frame" data-live-id="${escapeExportHtml(frameId)}" sandbox="allow-scripts" loading="lazy" referrerpolicy="no-referrer" title="前端效果预览" srcdoc="${escapeExportHtml(srcdoc)}"></iframe>
    <details class="live-source"><summary>查看源码</summary><pre><code>${escapeExportHtml(code)}</code></pre></details>
</div>`;
}

function buildChatExportDocument({ character, chats, generatedAt = new Date(), tags = [] }) {
    let frameSequence = 0;
    const nextFrameId = () => `live-frame-${++frameSequence}`;
    const characterName = String(character?.name || '角色').trim() || '角色';
    const initial = characterName.slice(0, 1) || '角';
    const totalMessages = chats.reduce((sum, chat) => sum + (chat.messages?.length || 0), 0);
    const generatedText = formatExportDateTime(generatedAt.getTime());
    const tagHtml = tags.length
        ? `<div class="hero-tags">${tags.map(tag => `<span class="tag-pill">${escapeExportHtml(tag)}</span>`).join('')}</div>`
        : '';
    const sessionsHtml = chats.map((chat, index) => {
        const messages = Array.isArray(chat.messages) ? chat.messages : [];
        const timestamps = messages.map(message => message.timestamp).filter(Boolean);
        const rangeText = timestamps.length
            ? `${formatExportDateTime(Math.min(...timestamps))}${timestamps.length > 1 ? ` — ${formatExportDateTime(Math.max(...timestamps))}` : ''}`
            : '';
        const messagesHtml = messages.length
            ? messages.map(message => renderExportMessageHtml(message, characterName, nextFrameId)).join('\n')
            : '<div class="empty-chat">这段聊天没有可显示的消息。</div>';
        const title = chat.meta?.fileId || chat.meta?.fileName || `聊天记录 ${index + 1}`;
        return `<section class="session" id="session-${index + 1}">
    <header class="session-header">
        <div class="session-index" aria-hidden="true">${String(index + 1).padStart(2, '0')}</div>
        <div class="session-heading">
            <h2 class="session-title">${escapeExportHtml(title)}</h2>
            <div class="session-meta">
                <span>${messages.length} 条消息</span>
                ${rangeText ? `<span>${escapeExportHtml(rangeText)}</span>` : ''}
            </div>
        </div>
    </header>
    <div class="session-messages">
        ${messagesHtml}
    </div>
</section>`;
    }).join('\n');
    const navHtml = chats.length > 1
        ? `<nav class="session-nav" aria-label="聊天记录目录">${chats.map((chat, index) => {
            const title = chat.meta?.fileId || `聊天 ${index + 1}`;
            return `<a class="session-nav-link" href="#session-${index + 1}"><span class="session-nav-num">${String(index + 1).padStart(2, '0')}</span><span>${escapeExportHtml(title)}</span></a>`;
        }).join('')}</nav>`
        : '';
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeExportHtml(characterName)} · 聊天记录</title>
<style>${EXPORT_DOCUMENT_CSS}</style>
</head>
<body>
<div class="export-page">
    <header class="export-header">
        <div class="hero-card">
            <div class="hero-avatar" aria-hidden="true">${escapeExportHtml(initial)}</div>
            <div class="hero-main">
                <div class="hero-eyebrow">Chat Archive · 聊天记录</div>
                <h1 class="hero-title">${escapeExportHtml(characterName)}</h1>
                <div class="hero-subtitle">共 ${chats.length} 段聊天 · ${totalMessages} 条消息 · 导出时间 ${escapeExportHtml(generatedText)}</div>
                ${tagHtml}
            </div>
            <div class="hero-actions">
                <button type="button" class="print-button" onclick="window.print()">打印 / 导出 PDF</button>
            </div>
        </div>
    </header>
    ${navHtml}
    <main>
        ${sessionsHtml}
    </main>
    <footer class="export-footer">由 SillyTavern 聊天导出生成 · 消息中的前端代码在隔离沙盒中预览</footer>
</div>
<script>
(function () {
    window.addEventListener('message', function (event) {
        var data = event && event.data;
        if (!data || data.type !== 'st-uas-export-height' || !data.id) {
            return;
        }
        var frame = document.querySelector('iframe[data-live-id="' + String(data.id).replace(/"/g, '') + '"]');
        if (!frame) {
            return;
        }
        var height = Number(data.height) || 0;
        frame.style.height = Math.min(Math.max(height, 44), 2400) + 'px';
    });
})();
<\/script>
</body>
</html>`;
}

function resetExportCharacterState() {
    exportSelectedAvatar = '';
    exportView = 'characters';
    exportListScrollTop = 0;
    exportChats = [];
    exportChatsLoading = false;
    exportChatsError = '';
    exportChatsRequestSeq++;
    exportSelectedChatIds.clear();
    exportInProgress = false;
}

async function readExportCharacters() {
    if (exportReadInProgress || exportInProgress) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    exportReadInProgress = true;
    refreshUI();
    try {
        let list = getCharacterList(ctx);
        if (!list.length && typeof ctx.getCharacters === 'function') {
            try {
                await ctx.getCharacters();
            } catch (error) {
                console.warn(`[${MODULE_NAME}] 重新读取角色列表失败`, error);
            }
            list = getCharacterList(ctx);
        }
        let loadedCount = 0;
        for (let index = 0; index < list.length; index++) {
            const character = list[index];
            if (!character) {
                continue;
            }
            if (character.shallow && typeof ctx.unshallowCharacter === 'function') {
                try {
                    await ctx.unshallowCharacter(index);
                } catch (error) {
                    console.warn(`[${MODULE_NAME}] 读取角色标签失败：${character.name || character.avatar || index}`, error);
                }
            }
            loadedCount++;
        }
        exportCharactersLoaded = true;
        if (exportSelectedAvatar && !findCharacterByAvatar(ctx, exportSelectedAvatar)) {
            resetExportCharacterState();
        }
        toast('success', `已读取 ${loadedCount} 个角色`);
    } finally {
        exportReadInProgress = false;
        refreshUI();
    }
}

async function selectExportCharacter(avatar) {
    if (exportInProgress) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const character = findCharacterByAvatar(ctx, avatar);
    if (!character) {
        toast('warning', '找不到该角色，请重新点击「读取角色」');
        return;
    }
    const scrollBody = document.querySelector('.st-uas-body');
    if (scrollBody && exportView !== 'chats') {
        exportListScrollTop = scrollBody.scrollTop;
    }
    exportSelectedAvatar = avatar;
    exportView = 'chats';
    exportSelectedChatIds.clear();
    exportChats = [];
    exportChatsError = '';
    exportChatsLoading = true;
    const requestSeq = ++exportChatsRequestSeq;
    refreshUI();
    const scrollBodyAfterOpen = document.querySelector('.st-uas-body');
    if (scrollBodyAfterOpen) {
        scrollBodyAfterOpen.scrollTop = 0;
    }
    try {
        const response = await fetch('/api/characters/chats', {
            method: 'POST',
            headers: ctx?.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
            body: JSON.stringify({ avatar_url: avatar }),
            cache: 'no-cache',
        });
        if (!response?.ok) {
            throw new Error(`HTTP ${response?.status || 0}`);
        }
        const data = await response.json();
        if (requestSeq !== exportChatsRequestSeq || exportSelectedAvatar !== avatar) {
            return;
        }
        const rawList = Array.isArray(data)
            ? data
            : (data && typeof data === 'object' ? Object.values(data) : []);
        const chats = rawList
            .filter(item => item && typeof item === 'object' && (item.file_name || item.file_id))
            .map(normalizeExportChatMeta)
            .filter(item => item.fileId);
        chats.sort((left, right) => right.timestamp - left.timestamp);
        exportChats = chats;
        exportChatsError = '';
    } catch (error) {
        if (requestSeq !== exportChatsRequestSeq || exportSelectedAvatar !== avatar) {
            return;
        }
        exportChats = [];
        exportChatsError = error?.message || '读取失败';
        toast('error', `读取「${character.name || avatar}」的聊天记录失败：${exportChatsError}`);
    } finally {
        if (requestSeq === exportChatsRequestSeq && exportSelectedAvatar === avatar) {
            exportChatsLoading = false;
            refreshUI();
        }
    }
}

function updateExportChatSelectionUI() {
    const existingIds = new Set(exportChats.map(chat => chat.fileId));
    for (const id of [...exportSelectedChatIds]) {
        if (!existingIds.has(id)) {
            exportSelectedChatIds.delete(id);
        }
    }
    document.querySelectorAll('#st-uas-export-chat-list .st-uas-export-chat-item').forEach(row => {
        const id = row.dataset.fileId || '';
        const checked = !!id && exportSelectedChatIds.has(id);
        row.classList.toggle('is-selected', checked);
        const checkbox = row.querySelector('input[data-role="export-chat-checkbox"]');
        if (checkbox instanceof HTMLInputElement) {
            checkbox.checked = checked;
            checkbox.disabled = exportInProgress;
        }
    });
    const total = exportChats.length;
    const selected = exportSelectedChatIds.size;
    const selectAll = document.getElementById('st-uas-export-select-all');
    if (selectAll instanceof HTMLInputElement) {
        selectAll.disabled = exportInProgress || exportChatsLoading || total === 0;
        selectAll.checked = total > 0 && selected === total;
        selectAll.indeterminate = selected > 0 && selected < total;
    }
    const statusEl = document.getElementById('st-uas-export-chat-status');
    if (statusEl) {
        if (exportInProgress) {
            statusEl.textContent = exportTask === 'backup' ? '正在备份聊天记录…' : '正在生成 HTML…';
        } else if (exportChatsLoading) {
            statusEl.textContent = '正在读取聊天记录…';
        } else if (total > 0) {
            statusEl.textContent = `已选 ${selected} / ${total} 段聊天`;
        } else {
            statusEl.textContent = '选择要导出的聊天记录';
        }
    }
    const exportButton = document.getElementById('st-uas-export-chats-btn');
    if (exportButton) {
        exportButton.disabled = exportInProgress || exportChatsLoading || selected === 0;
        exportButton.textContent = exportInProgress && exportTask === 'html' ? '正在导出…' : '导出 HTML';
    }
    const backupButton = document.getElementById('st-uas-backup-chats-btn');
    if (backupButton) {
        backupButton.disabled = exportInProgress || exportChatsLoading || selected === 0;
        backupButton.textContent = exportInProgress && exportTask === 'backup' ? '备份中…' : '备份';
    }
    const readButton = document.getElementById('st-uas-export-read-characters');
    if (readButton) {
        readButton.disabled = exportReadInProgress || exportInProgress;
    }
    const backButton = document.getElementById('st-uas-export-back');
    if (backButton) {
        backButton.disabled = exportInProgress;
    }
}

function createExportAvatarElement(ctx, character, extraClass = '') {
    const avatar = character?.avatar || '';
    const name = character?.name || avatar || '角色';
    const avatarBox = document.createElement('div');
    avatarBox.className = `st-uas-char-avatar st-uas-export-char-avatar${extraClass ? ` ${extraClass}` : ''}`;
    const initial = document.createElement('span');
    initial.textContent = name.trim().slice(0, 1) || '?';
    avatarBox.appendChild(initial);
    let thumbnailUrl = '';
    try {
        thumbnailUrl = typeof ctx?.getThumbnailUrl === 'function' ? ctx.getThumbnailUrl('avatar', avatar) : '';
    } catch {
        thumbnailUrl = '';
    }
    if (thumbnailUrl) {
        const image = document.createElement('img');
        image.alt = '';
        image.loading = 'lazy';
        image.src = thumbnailUrl;
        image.addEventListener('error', () => image.remove());
        avatarBox.appendChild(image);
    }
    return avatarBox;
}

function renderExportSelectedCharacter(ctx, character) {
    const container = document.getElementById('st-uas-export-selected-char');
    if (!container) {
        return;
    }
    container.textContent = '';
    container.appendChild(createExportAvatarElement(ctx, character, 'st-uas-export-selected-avatar'));
    const label = document.createElement('span');
    label.className = 'st-uas-export-selected-label';
    label.textContent = '当前角色';
    const name = document.createElement('span');
    name.className = 'st-uas-export-selected-name';
    name.textContent = character?.name || character?.avatar || '角色';
    container.append(label, name);
    for (const tag of getCharacterTags(character, ctx)) {
        const tagEl = document.createElement('span');
        tagEl.className = 'st-uas-char-tag';
        tagEl.textContent = tag;
        container.appendChild(tagEl);
    }
}

function renderExportPanel(ctx, state) {
    const panel = document.querySelector('[data-tab-panel="reserve"]');
    if (!panel) {
        return;
    }
    const characters = getCharacterList(ctx);
    if (exportSelectedAvatar && !characters.some(character => character?.avatar === exportSelectedAvatar)) {
        resetExportCharacterState();
    }
    const readButton = document.getElementById('st-uas-export-read-characters');
    const statusEl = document.getElementById('st-uas-export-status');
    if (readButton) {
        readButton.disabled = exportReadInProgress || exportInProgress;
        const label = readButton.querySelector('span') || readButton;
        label.textContent = exportReadInProgress ? '读取中…' : '读取角色';
    }
    if (statusEl) {
        if (exportInProgress) {
            statusEl.textContent = exportTask === 'backup' ? '正在备份聊天记录…' : '正在生成 HTML…';
        } else if (exportReadInProgress) {
            statusEl.textContent = '正在读取本地角色…';
        } else if (exportCharactersLoaded) {
            statusEl.textContent = `已读取 ${characters.length} 个角色`;
        } else {
            statusEl.textContent = '点击读取本地角色';
        }
    }
    const charListEl = document.getElementById('st-uas-export-char-list');
    const emptyEl = document.getElementById('st-uas-export-empty');
    const emptyTitle = document.getElementById('st-uas-export-empty-title');
    const emptyDesc = document.getElementById('st-uas-export-empty-desc');
    if (charListEl && emptyEl) {
        charListEl.textContent = '';
        const hasCharacters = exportCharactersLoaded && characters.length > 0;
        charListEl.hidden = !hasCharacters;
        emptyEl.hidden = hasCharacters;
        if (!hasCharacters) {
            if (emptyTitle) {
                emptyTitle.textContent = exportCharactersLoaded ? '本地没有角色卡' : '尚未读取角色';
            }
            if (emptyDesc) {
                emptyDesc.textContent = exportCharactersLoaded
                    ? '请先在酒馆里创建或导入角色卡，再点击上方「读取角色」。'
                    : '点击上方「读取角色」显示本地角色列表。';
            }
        } else {
            for (const character of characters) {
                if (!character?.avatar) {
                    continue;
                }
                const isSelected = character.avatar === exportSelectedAvatar;
                const row = document.createElement('button');
                row.type = 'button';
                row.className = `st-uas-export-char-row${isSelected ? ' is-selected' : ''}`;
                row.dataset.action = 'select-export-character';
                row.dataset.avatar = character.avatar;
                row.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
                const avatarBox = createExportAvatarElement(ctx, character);
                const info = document.createElement('div');
                info.className = 'st-uas-export-char-info';
                const nameLine = document.createElement('div');
                nameLine.className = 'st-uas-export-char-name-line';
                const nameEl = document.createElement('span');
                nameEl.className = 'st-uas-export-char-name';
                nameEl.textContent = character.name || character.avatar;
                nameLine.appendChild(nameEl);
                for (const tag of getCharacterTags(character, ctx)) {
                    const tagEl = document.createElement('span');
                    tagEl.className = 'st-uas-char-tag';
                    tagEl.textContent = tag;
                    nameLine.appendChild(tagEl);
                }
                const hint = document.createElement('div');
                hint.className = 'st-uas-export-char-hint';
                hint.textContent = isSelected ? '已选择，点击可刷新聊天记录' : '点击读取该角色的聊天记录';
                info.append(nameLine, hint);
                row.append(avatarBox, info);
                charListEl.appendChild(row);
            }
        }
    }

    const chatArea = document.getElementById('st-uas-export-chat-area');
    const listView = document.getElementById('st-uas-export-list-view');
    if (!chatArea) {
        return;
    }
    const selectedCharacter = exportSelectedAvatar
        ? characters.find(character => character?.avatar === exportSelectedAvatar)
        : null;
    const showChatView = !!(selectedCharacter && exportView === 'chats');
    if (listView) {
        listView.hidden = showChatView;
    }
    if (!showChatView || !selectedCharacter) {
        chatArea.hidden = true;
        return;
    }
    chatArea.hidden = false;
    renderExportSelectedCharacter(ctx, selectedCharacter);

    const chatListEl = document.getElementById('st-uas-export-chat-list');
    const chatEmptyEl = document.getElementById('st-uas-export-chat-empty');
    const chatEmptyTitle = document.getElementById('st-uas-export-chat-empty-title');
    const chatEmptyDesc = document.getElementById('st-uas-export-chat-empty-desc');
    if (chatListEl && chatEmptyEl) {
        chatListEl.textContent = '';
        if (exportChatsLoading) {
            chatListEl.hidden = true;
            chatEmptyEl.hidden = false;
            if (chatEmptyTitle) {
                chatEmptyTitle.textContent = '正在读取聊天记录…';
            }
            if (chatEmptyDesc) {
                chatEmptyDesc.textContent = '请稍候。';
            }
        } else if (exportChatsError) {
            chatListEl.hidden = true;
            chatEmptyEl.hidden = false;
            if (chatEmptyTitle) {
                chatEmptyTitle.textContent = '读取聊天记录失败';
            }
            if (chatEmptyDesc) {
                chatEmptyDesc.textContent = exportChatsError;
            }
        } else if (!exportChats.length) {
            chatListEl.hidden = true;
            chatEmptyEl.hidden = false;
            if (chatEmptyTitle) {
                chatEmptyTitle.textContent = '该角色还没有聊天记录';
            }
            if (chatEmptyDesc) {
                chatEmptyDesc.textContent = '先在酒馆里和该角色聊天，再回来点击角色刷新。';
            }
        } else {
            chatEmptyEl.hidden = true;
            chatListEl.hidden = false;
            for (const chat of exportChats) {
                const checked = exportSelectedChatIds.has(chat.fileId);
                const item = document.createElement('label');
                item.className = `st-uas-export-chat-item${checked ? ' is-selected' : ''}`;
                item.dataset.fileId = chat.fileId;
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.dataset.role = 'export-chat-checkbox';
                checkbox.value = chat.fileId;
                checkbox.checked = checked;
                checkbox.disabled = exportInProgress;
                checkbox.setAttribute('aria-label', `选择导出聊天 ${chat.fileId}`);
                const body = document.createElement('div');
                body.className = 'st-uas-export-chat-body';
                const titleLine = document.createElement('div');
                titleLine.className = 'st-uas-export-chat-title-line';
                const title = document.createElement('span');
                title.className = 'st-uas-export-chat-title';
                title.textContent = chat.fileId || chat.fileName;
                title.title = chat.fileId || chat.fileName;
                titleLine.appendChild(title);
                if (chat.count) {
                    const count = document.createElement('span');
                    count.className = 'st-uas-export-chat-count';
                    count.textContent = `${chat.count} 条`;
                    titleLine.appendChild(count);
                }
                const timeText = formatExportDateTime(chat.timestamp);
                if (timeText) {
                    const time = document.createElement('span');
                    time.className = 'st-uas-export-chat-time';
                    time.textContent = timeText;
                    titleLine.appendChild(time);
                }
                const preview = document.createElement('div');
                preview.className = 'st-uas-export-chat-preview';
                preview.textContent = chat.preview || '（无消息预览）';
                body.append(titleLine, preview);
                item.append(checkbox, body);
                chatListEl.appendChild(item);
            }
        }
    }
    updateExportChatSelectionUI();
}

function buildExportFileName(characterName) {
    const now = new Date();
    const pad = number => String(number).padStart(2, '0');
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const safeName = String(characterName || '角色').replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim() || '角色';
    return `${safeName}-聊天记录-${stamp}.html`;
}

function downloadFile(content, fileName, mimeType = 'text/plain;charset=utf-8') {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}

function buildChatBackupFileName(chat) {
    const raw = String(chat?.fileName || `${chat?.fileId || 'chat'}.jsonl`).trim() || 'chat.jsonl';
    return /\.jsonl$/i.test(raw) ? raw : `${raw}.jsonl`;
}

async function backupSelectedChats() {
    if (exportInProgress) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const character = exportSelectedAvatar ? findCharacterByAvatar(ctx, exportSelectedAvatar) : null;
    if (!character) {
        toast('warning', '请先选择要备份聊天记录的角色');
        return;
    }
    const selectedChats = exportChats.filter(chat => exportSelectedChatIds.has(chat.fileId));
    if (!selectedChats.length) {
        toast('warning', '请先勾选要备份的聊天记录');
        return;
    }
    exportInProgress = true;
    exportTask = 'backup';
    updateExportChatSelectionUI();
    const statusEl = document.getElementById('st-uas-export-status');
    if (statusEl) {
        statusEl.textContent = '正在备份聊天记录…';
    }
    const succeeded = [];
    const failed = [];
    try {
        for (const chat of selectedChats) {
            const fileName = buildChatBackupFileName(chat);
            try {
                const response = await fetch('/api/chats/export', {
                    method: 'POST',
                    headers: ctx?.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        is_group: false,
                        avatar_url: character.avatar,
                        file: fileName,
                        exportfilename: fileName,
                        format: 'jsonl',
                    }),
                    cache: 'no-cache',
                });
                if (!response?.ok) {
                    throw new Error(`HTTP ${response?.status || 0}`);
                }
                const data = await response.json();
                if (typeof data?.result !== 'string') {
                    throw new Error(data?.message || '没有返回备份文件内容');
                }
                downloadFile(data.result, fileName, 'application/octet-stream');
                succeeded.push(fileName);
                if (selectedChats.length > 1) {
                    await new Promise(resolve => setTimeout(resolve, 150));
                }
            } catch (error) {
                failed.push({ chat, message: error?.message || '备份失败' });
            }
        }
        if (!succeeded.length) {
            throw new Error(`所选聊天记录备份失败：${failed.map(item => item.chat.fileId).join('、')}`);
        }
        if (failed.length) {
            toast('warning', `已备份 ${succeeded.length} 段聊天，${failed.length} 段备份失败：${failed.map(item => item.chat.fileId).join('、')}`);
        } else if (succeeded.length === 1) {
            toast('success', `已备份聊天记录：${succeeded[0]}`);
        } else {
            toast('success', `已备份 ${succeeded.length} 段聊天（酒馆 JSONL 格式）`);
        }
    } catch (error) {
        console.error(`[${MODULE_NAME}] 备份聊天记录失败`, error);
        toast('error', `备份聊天记录失败：${error?.message || '未知错误'}`);
    } finally {
        exportInProgress = false;
        exportTask = '';
        updateExportChatSelectionUI();
        const status = document.getElementById('st-uas-export-status');
        if (status) {
            status.textContent = exportCharactersLoaded
                ? `已读取 ${getCharacterList(ctx).length} 个角色`
                : '点击读取本地角色';
        }
    }
}

async function exportSelectedChats() {
    if (exportInProgress) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const character = exportSelectedAvatar ? findCharacterByAvatar(ctx, exportSelectedAvatar) : null;
    if (!character) {
        toast('warning', '请先选择要导出聊天记录的角色');
        return;
    }
    const selectedChats = exportChats.filter(chat => exportSelectedChatIds.has(chat.fileId));
    if (!selectedChats.length) {
        toast('warning', '请先勾选要导出的聊天记录');
        return;
    }
    exportInProgress = true;
    exportTask = 'html';
    updateExportChatSelectionUI();
    const statusEl = document.getElementById('st-uas-export-status');
    if (statusEl) {
        statusEl.textContent = '正在生成 HTML…';
    }
    try {
        const results = [];
        const failed = [];
        for (const chat of selectedChats) {
            try {
                const response = await fetch('/api/chats/get', {
                    method: 'POST',
                    headers: ctx?.getRequestHeaders?.() || { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        ch_name: character.name || '',
                        file_name: chat.fileId,
                        avatar_url: character.avatar,
                    }),
                    cache: 'no-cache',
                });
                if (!response?.ok) {
                    throw new Error(`HTTP ${response?.status || 0}`);
                }
                const raw = await response.json();
                const messages = normalizeExportMessages(raw);
                results.push({ meta: chat, messages });
            } catch (error) {
                failed.push({ chat, message: error?.message || '读取失败' });
            }
        }
        if (!results.length) {
            throw new Error(`所选聊天记录读取失败：${failed.map(item => item.chat.fileId).join('、')}`);
        }
        const html = buildChatExportDocument({
            character,
            chats: results,
            generatedAt: new Date(),
            tags: getCharacterTags(character, ctx),
        });
        const fileName = buildExportFileName(character.name || '角色');
        downloadFile(html, fileName, 'text/html;charset=utf-8');
        if (failed.length) {
            toast('warning', `已导出 ${results.length} 段聊天，${failed.length} 段读取失败：${failed.map(item => item.chat.fileId).join('、')}`);
        } else {
            toast('success', `已导出 ${results.length} 段聊天为 HTML：${fileName}`);
        }
    } catch (error) {
        console.error(`[${MODULE_NAME}] 导出聊天记录失败`, error);
        toast('error', `导出聊天记录失败：${error?.message || '未知错误'}`);
    } finally {
        exportInProgress = false;
        exportTask = '';
        updateExportChatSelectionUI();
        const status = document.getElementById('st-uas-export-status');
        if (status) {
            status.textContent = exportCharactersLoaded
                ? `已读取 ${getCharacterList(ctx).length} 个角色`
                : '点击读取本地角色';
        }
    }
}

async function switchCharacterTo(avatar) {
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const list = getCharacterList(ctx);
    const index = list.findIndex(character => character?.avatar === avatar);
    if (index < 0) {
        toast('warning', '找不到该角色卡，请重新点击「读取角色卡」');
        return;
    }
    if (typeof ctx.selectCharacterById !== 'function') {
        toast('error', '当前酒馆版本不支持切换角色');
        return;
    }
    const previousAvatar = getCurrentCharacterAvatar(ctx);
    try {
        await ctx.selectCharacterById(index, { switchMenu: false });
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 切换角色失败`, error);
        toast('error', `切换角色失败：${error?.message || '未知错误'}`);
        return;
    }
    const afterCtx = getContext() || ctx;
    if (getCurrentCharacterAvatar(afterCtx) !== avatar) {
        toast('warning', '角色切换未完成，请等待酒馆保存当前聊天后重试');
        return;
    }

    let latestList = getCharacterList(afterCtx);
    let latestIndex = latestList.findIndex(character => character?.avatar === avatar);
    if (latestIndex < 0) {
        latestIndex = index;
    }
    let character = latestList[latestIndex] || list[index];
    if (character?.shallow && typeof afterCtx.unshallowCharacter === 'function') {
        try {
            await afterCtx.unshallowCharacter(latestIndex);
        } catch (error) {
            console.warn(`[${MODULE_NAME}] 补全当前角色卡数据失败`, error);
        }
        latestList = getCharacterList(afterCtx);
        character = latestList[latestIndex] || character;
    }
    if (!character) {
        return;
    }

    expandedCharacterAvatar = null;
    pendingCharacterBindFocus = '';
    bindingEditState = null;
    if (previousAvatar && previousAvatar !== avatar) {
        restoreCharacterRuntimeWorlds(previousAvatar);
    }
    const worldResult = await applyCharacterWorldBook(afterCtx, character);
    const regexResult = applyCharacterRegex(afterCtx, character);
    const presetResult = applyCharacterPreset(afterCtx, character);
    const userResult = await applyCharacterUser(afterCtx, character);

    if (presetResult.missing) {
        toast('warning', `预设「${presetResult.presetName}」不存在，未切换预设`);
    }
    const userWarning = getCharacterUserResultWarning(userResult);
    if (userWarning) {
        toast('warning', userWarning);
    }
    const summary = [`已切换到「${character.name || avatar}」`];
    if (worldResult.effectiveWorlds.length) {
        summary.push(`世界书：${worldResult.effectiveWorlds.join(' | ')}`);
    }
    if (regexResult.count) {
        summary.push(`正则 ${regexResult.count} 条自动启用`);
    }
    if (presetResult.applied) {
        summary.push(`预设：${presetResult.presetName}`);
    }
    if (userResult.applied) {
        summary.push(`用户：${userResult.personaName}`);
    }
    toast('success', summary.join('，'));
    pendingCharacterScrollAvatar = avatar;
    refreshUI();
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
                    <div class="st-uas-title" id="st-uas-title">便捷格</div>
                    <div class="st-uas-subtitle">API、角色模板与聊天记录，一站快捷切换与导出。</div>
                </div>
                <button type="button" class="st-uas-icon-btn st-uas-close" id="st-uas-close" aria-label="关闭" title="关闭">
                    <i class="fa-solid fa-xmark" aria-hidden="true"></i>
                </button>
            </div>
            <div class="st-uas-tabs" role="tablist" aria-label="功能切换">
                <button type="button" class="st-uas-tab is-active" data-tab="api" role="tab" aria-selected="true">API切换</button>
                <button type="button" class="st-uas-tab" data-tab="characters" role="tab" aria-selected="false">角色切换</button>
                <button type="button" class="st-uas-tab" data-tab="reserve" role="tab" aria-selected="false">聊天导出</button>
            </div>
            <div class="st-uas-body">
                <div class="st-uas-tab-panel" data-tab-panel="api">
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
                    <button type="button" class="st-uas-btn st-uas-btn-primary" id="st-uas-save-current" title="把当前 API 地址直接新增为一条模板（同一地址可保存多条）">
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
                        <div class="st-uas-field-note">同一地址可以保存多条模板，用名称区分不同 KEY / 模型组合。</div>
                    </div>
                    <div class="st-uas-field">
                        <label class="st-uas-field-label" for="st-uas-key-input">API Key（可选，绑定到该地址）</label>
                        <input type="password" id="st-uas-key-input" class="st-uas-input" autocomplete="new-password" autocapitalize="off" spellcheck="false" placeholder="留空表示不新增绑定">
                        <div class="st-uas-field-note" id="st-uas-key-note">留空表示不绑定 KEY；需要拉取模型时请填写该地址的 KEY。</div>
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
                <div class="st-uas-tab-panel" data-tab-panel="characters" hidden>
                    <div class="st-uas-char-toolbar">
                        <button type="button" class="st-uas-btn st-uas-btn-primary" id="st-uas-read-characters">
                            <i class="fa-solid fa-address-book" aria-hidden="true"></i><span>读取角色卡</span>
                        </button>
                        <button type="button" class="st-uas-btn st-uas-btn-char-refresh" id="st-uas-refresh-characters" title="刷新角色卡" aria-label="刷新角色卡">
                            <i class="fa-solid fa-rotate-right" aria-hidden="true"></i>
                        </button>
                        <button type="button" class="st-uas-btn st-uas-btn-small st-uas-btn-delete-cancel" id="st-uas-delete-cancel-mode" hidden>取消多选</button>
                        <span class="st-uas-char-status" id="st-uas-char-status">点击读取本地角色卡</span>
                        <button type="button" class="st-uas-btn st-uas-btn-delete-toggle" id="st-uas-delete-characters" title="删除角色" aria-label="删除角色" aria-pressed="false">
                            <i class="fa-solid fa-trash-can" aria-hidden="true"></i><span class="st-uas-delete-mode-label" hidden>删除角色</span>
                        </button>
                    </div>
                    <div class="st-uas-field-note st-uas-char-note">读取后自动匹配角色卡默认世界书、角色卡标签与酒馆里手动贴的标签、角色卡正则；可点「绑定世界书栏目（可多选）/ 绑定预设」设置切换模板，不会修改角色卡。</div>
                    <div class="st-uas-char-list" id="st-uas-char-list" hidden></div>
                    <div class="st-uas-empty st-uas-char-empty" id="st-uas-char-empty">
                        <i class="fa-solid fa-user-group" aria-hidden="true"></i>
                        <div id="st-uas-char-empty-title">尚未读取角色卡</div>
                        <small id="st-uas-char-empty-desc">点击上方「读取角色卡」读取本地角色卡列表。</small>
                    </div>
                </div>
                <div class="st-uas-tab-panel" data-tab-panel="reserve" hidden>
                    <div class="st-uas-export-list-view" id="st-uas-export-list-view">
                        <div class="st-uas-char-toolbar">
                            <button type="button" class="st-uas-btn st-uas-btn-primary" id="st-uas-export-read-characters">
                                <i class="fa-solid fa-address-book" aria-hidden="true"></i><span>读取角色</span>
                            </button>
                            <span class="st-uas-char-status" id="st-uas-export-status">点击读取本地角色</span>
                        </div>
                        <div class="st-uas-field-note st-uas-export-note">选择角色后读取其本地聊天记录，可多选导出为美化 HTML，或点「备份」按酒馆默认 .jsonl 格式备份；导出文件会区分用户与角色对话，消息中的前端代码会以隔离预览呈现，全程不调用 AI 接口。</div>
                        <div class="st-uas-export-char-list" id="st-uas-export-char-list" hidden></div>
                        <div class="st-uas-empty st-uas-export-empty" id="st-uas-export-empty">
                            <i class="fa-solid fa-comments" aria-hidden="true"></i>
                            <div id="st-uas-export-empty-title">尚未读取角色</div>
                            <small id="st-uas-export-empty-desc">点击上方「读取角色」显示本地角色列表。</small>
                        </div>
                    </div>
                    <div class="st-uas-export-chat-area" id="st-uas-export-chat-area" hidden>
                        <div class="st-uas-export-chat-head">
                            <button type="button" class="st-uas-btn st-uas-btn-small st-uas-export-back-btn" id="st-uas-export-back" title="返回角色列表" aria-label="返回角色列表">
                                <i class="fa-solid fa-arrow-left" aria-hidden="true"></i><span>返回角色列表</span>
                            </button>
                            <div class="st-uas-export-selected-char" id="st-uas-export-selected-char"></div>
                        </div>
                        <div class="st-uas-export-chat-toolbar">
                            <label class="st-uas-export-select-all">
                                <input type="checkbox" id="st-uas-export-select-all">
                                <span>全选</span>
                            </label>
                            <span class="st-uas-export-chat-status" id="st-uas-export-chat-status">选择要导出的聊天记录</span>
                            <button type="button" class="st-uas-btn st-uas-btn-small" id="st-uas-backup-chats-btn" disabled title="按酒馆默认 .jsonl 格式备份所选聊天记录">备份</button>
                            <button type="button" class="st-uas-btn st-uas-btn-primary st-uas-btn-small" id="st-uas-export-chats-btn" disabled>导出 HTML</button>
                        </div>
                        <div class="st-uas-export-chat-list" id="st-uas-export-chat-list" hidden></div>
                        <div class="st-uas-empty st-uas-export-chat-empty" id="st-uas-export-chat-empty" hidden>
                            <i class="fa-regular fa-folder-open" aria-hidden="true"></i>
                            <div id="st-uas-export-chat-empty-title">暂无聊天记录</div>
                            <small id="st-uas-export-chat-empty-desc"></small>
                        </div>
                    </div>
                </div>
            </div>
        </div>
        <div class="st-uas-delete-confirm" id="st-uas-delete-confirm" hidden role="alertdialog" aria-modal="true" aria-labelledby="st-uas-delete-confirm-title">
            <div class="st-uas-delete-dialog">
                <div class="st-uas-delete-dialog-title" id="st-uas-delete-confirm-title">确认删除角色？</div>
                <div class="st-uas-delete-dialog-body" id="st-uas-delete-confirm-body"></div>
                <div class="st-uas-delete-dialog-warning">此操作不可恢复：将永久删除所选角色卡、全部对话记录、角色专属世界书、角色卡正则与相关缓存；不会删除或修改任何预设。</div>
                <div class="st-uas-delete-dialog-actions">
                    <button type="button" class="st-uas-btn" id="st-uas-delete-confirm-cancel" data-action="cancel-delete-characters">取消</button>
                    <button type="button" class="st-uas-btn st-uas-btn-danger-solid" id="st-uas-delete-confirm-ok" data-action="confirm-delete-characters">确认删除</button>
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
    const readCharactersButton = $id('st-uas-read-characters');
    const refreshCharactersButton = $id('st-uas-refresh-characters');
    const deleteCharactersButton = $id('st-uas-delete-characters');
    const deleteCancelModeButton = $id('st-uas-delete-cancel-mode');
    const deleteConfirmModal = $id('st-uas-delete-confirm');
    const deleteConfirmCancel = $id('st-uas-delete-confirm-cancel');
    const deleteConfirmOk = $id('st-uas-delete-confirm-ok');
    const characterList = $id('st-uas-char-list');
    const exportReadButton = $id('st-uas-export-read-characters');
    const exportBackButton = $id('st-uas-export-back');
    const exportCharList = $id('st-uas-export-char-list');
    const exportChatList = $id('st-uas-export-chat-list');
    const exportSelectAll = $id('st-uas-export-select-all');
    const exportBackupButton = $id('st-uas-backup-chats-btn');
    const exportChatButton = $id('st-uas-export-chats-btn');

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

    saveCurrentButton?.addEventListener('click', async () => {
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
        const url = normalizeUrl(currentUrl);
        if (!url) {
            toast('warning', '当前还没有填写 API 地址，请先在酒馆里填写后再保存');
            return;
        }
        if (!isValidHttpUrl(url)) {
            toast('warning', '当前 API 地址格式不正确，需要以 http:// 或 https:// 开头');
            return;
        }
        const state = getState(ctx);
        const entry = {
            id: createId(),
            name: chooseCurrentTemplateName(state.entries),
            url,
            field: target.field,
            source: target.source,
        };
        const keyResult = await bindCurrentKeyToEntry(ctx, entry, target.field);
        const currentModel = getCurrentModelForTarget(ctx, target);
        if (currentModel) {
            entry.model = currentModel;
        }
        state.entries.push(entry);
        state.activeId = entry.id;
        saveState(ctx);
        refreshUI();
        toast('success', `已保存当前地址为「${entry.name}」${keyResult.bound ? '（已绑定当前 KEY）' : '（当前未填写 KEY，模板未绑定 KEY）'}`);
    });

    addNewButton?.addEventListener('click', () => {
        openForm('add', { url: '', name: '' });
    });

    form?.addEventListener('submit', onSubmitForm);
    formCancel?.addEventListener('click', closeForm);
    fetchModelsButton?.addEventListener('click', onFetchModelsClick);
    list?.addEventListener('click', onListClick);
    overlay.querySelectorAll('.st-uas-tab').forEach(button => {
        button.addEventListener('click', () => setActiveTab(button.dataset.tab));
    });
    readCharactersButton?.addEventListener('click', () => {
        readLocalCharacters();
    });
    refreshCharactersButton?.addEventListener('click', () => {
        readLocalCharacters(true);
    });
    deleteCharactersButton?.addEventListener('click', async () => {
        if (deleteInProgress) {
            return;
        }
        if (!deleteMode) {
            deleteMode = true;
            selectedDeleteAvatars.clear();
            expandedCharacterAvatar = null;
            pendingCharacterBindFocus = '';
            bindingEditState = null;
            refreshUI();
            return;
        }
        if (!selectedDeleteAvatars.size) {
            toast('warning', '请先勾选要删除的角色');
            return;
        }
        await openDeleteConfirmDialog();
    });
    deleteCancelModeButton?.addEventListener('click', () => {
        if (deleteInProgress) {
            return;
        }
        exitDeleteMode();
    });
    deleteConfirmCancel?.addEventListener('click', () => {
        if (deleteInProgress) {
            return;
        }
        closeDeleteConfirmDialog();
    });
    deleteConfirmOk?.addEventListener('click', () => {
        executeCharacterDeletion();
    });
    deleteConfirmModal?.addEventListener('click', event => {
        if (event.target === deleteConfirmModal && !deleteInProgress) {
            closeDeleteConfirmDialog();
        }
    });
    characterList?.addEventListener('click', onCharacterListClick);
    characterList?.addEventListener('change', onCharacterListChange);
    exportReadButton?.addEventListener('click', () => {
        readExportCharacters();
    });
    exportBackButton?.addEventListener('click', () => {
        if (exportInProgress) {
            return;
        }
        exportView = 'characters';
        refreshUI();
        const scrollBody = document.querySelector('.st-uas-body');
        if (scrollBody) {
            scrollBody.scrollTop = exportListScrollTop;
        }
    });
    exportCharList?.addEventListener('click', event => {
        const target = event.target instanceof Element
            ? event.target.closest('[data-action="select-export-character"]')
            : null;
        if (!target || exportInProgress) {
            return;
        }
        const avatar = target.dataset.avatar || '';
        if (avatar) {
            selectExportCharacter(avatar);
        }
    });
    exportChatList?.addEventListener('change', event => {
        const target = event.target;
        if (!(target instanceof HTMLInputElement) || target.dataset.role !== 'export-chat-checkbox') {
            return;
        }
        const fileId = target.value || target.closest('.st-uas-export-chat-item')?.dataset.fileId || '';
        if (!fileId || exportInProgress) {
            return;
        }
        if (target.checked) {
            exportSelectedChatIds.add(fileId);
        } else {
            exportSelectedChatIds.delete(fileId);
        }
        updateExportChatSelectionUI();
    });
    exportSelectAll?.addEventListener('change', event => {
        const target = event.target;
        if (!(target instanceof HTMLInputElement) || exportInProgress) {
            return;
        }
        exportSelectedChatIds.clear();
        if (target.checked) {
            for (const chat of exportChats) {
                exportSelectedChatIds.add(chat.fileId);
            }
        }
        updateExportChatSelectionUI();
    });
    exportBackupButton?.addEventListener('click', () => {
        backupSelectedChats();
    });
    exportChatButton?.addEventListener('click', () => {
        exportSelectedChats();
    });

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
    if (deleteInProgress) {
        return;
    }
    closeDeleteConfirmDialog();
    deleteMode = false;
    selectedDeleteAvatars.clear();
    expandedCharacterAvatar = null;
    pendingCharacterBindFocus = '';
    bindingEditState = null;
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

function chooseCurrentTemplateName(entries) {
    const list = Array.isArray(entries) ? entries : [];
    const names = new Set(list.map(entry => entry.name));
    let index = list.length + 1;
    while (names.has(`当前模版${index}`)) {
        index++;
    }
    return `当前模版${index}`;
}

async function duplicateEntry(id) {
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const state = getState(ctx);
    const index = state.entries.findIndex(entry => entry.id === id);
    if (index < 0) {
        return;
    }
    const source = state.entries[index];
    const names = new Set(state.entries.map(entry => entry.name));
    let name = `${source.name}副本`;
    if (names.has(name)) {
        let suffix = 2;
        while (names.has(`${source.name}副本${suffix}`)) {
            suffix++;
        }
        name = `${source.name}副本${suffix}`;
    }
    const copy = { ...source, id: createId(), name };
    if (Array.isArray(source.models)) {
        copy.models = source.models.slice();
    }
    // 原模板未绑定 KEY 时，如果地址正好是当前生效地址，自动补绑当前生效的 KEY
    if (!entryHasBoundKey(copy)) {
        const currentTarget = getUrlTarget(ctx);
        const keyField = copy.field || (currentTarget.supported ? currentTarget.field : '');
        if (keyField
            && currentTarget.supported
            && currentTarget.field === keyField
            && normalizeUrl(getCurrentUrl(ctx, currentTarget)) === normalizeUrl(copy.url)) {
            await bindCurrentKeyToEntry(ctx, copy, keyField);
        }
    }
    state.entries.splice(index + 1, 0, copy);
    saveState(ctx);
    refreshUI();
    toast('success', entryHasBoundKey(copy)
        ? `已复制为「${copy.name}」（已绑定 KEY）`
        : `已复制为「${copy.name}」（原模板未绑定 KEY）`);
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

    const currentTarget = getUrlTarget(ctx);
    const target = resolveFormTarget(ctx, existing);
    const oldField = existing?.field || '';
    const nextField = target.supported ? target.field : oldField;
    const nextSource = target.supported ? target.source : (existing?.source || '');
    if (!nextField) {
        showFormError('当前 API 类型不支持拉取模型。');
        return;
    }

    const keyValue = String(keyInput?.value ?? '').trim();
    const clearKey = !!clearKeyInput?.checked && formMode === 'edit';
    const canBorrowCurrentKey = !clearKey
        && !keyValue
        && !(existing && entryHasBoundKey(existing))
        && (!existing || normalizeUrl(existing.url) === url)
        && currentTarget.supported
        && currentTarget.field === nextField
        && !!normalizeUrl(getCurrentUrl(ctx, currentTarget))
        && normalizeUrl(getCurrentUrl(ctx, currentTarget)) === url;
    const hasBoundCustomSecret = formMode === 'edit'
        && nextField === 'custom_url'
        && !clearKey
        && (!!existing?.secretId || canBorrowCurrentKey)
        && (!existing?.field || existing.field === 'custom_url');
    if (nextField === 'custom_url' && !keyValue && !hasBoundCustomSecret && !canBorrowCurrentKey) {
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
        if (canBorrowCurrentKey) {
            await bindCurrentKeyToEntry(ctx, tempEntry, nextField);
        }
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
                    if (canBorrowCurrentKey && entryHasBoundKey(tempEntry)) {
                        if (tempEntry.secretId) {
                            latestEntry.secretId = tempEntry.secretId;
                            delete latestEntry.apiKey;
                        } else if (tempEntry.apiKey) {
                            latestEntry.apiKey = tempEntry.apiKey;
                            delete latestEntry.secretId;
                        }
                        if (tempEntry.keyHint) {
                            latestEntry.keyHint = tempEntry.keyHint;
                        }
                    }
                    saveState(ctx);
                    refreshUI();
                }
                setModelNote(`已拉取并保存 ${models.length} 个模型${canBorrowCurrentKey && entryHasBoundKey(tempEntry) ? '（已自动绑定当前 KEY）' : ''}；可在下拉框切换后点「保存修改」。`);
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

    if (saveButton?.disabled) {
        return;
    }
    if (saveButton) {
        saveButton.disabled = true;
    }

    try {
        const existing = formMode === 'edit' && editingId
            ? state.entries.find(item => item.id === editingId)
            : null;
        if (formMode === 'edit' && editingId && !existing) {
            closeForm();
            refreshUI();
            return;
        }
        const currentTarget = getUrlTarget(ctx);
        const current = currentTarget.supported ? getCurrentUrl(ctx, currentTarget) : '';
        const target = resolveFormTarget(ctx, existing);
        const entry = existing || { id: createId(), name, url };
        const oldModel = existing ? getEntryModelName(existing) : '';
        const wasActive = !!existing && state.activeId === entry.id;
        const urlChanged = !!existing && normalizeUrl(existing.url) !== url;
        const willBeCurrent = currentTarget.supported
            && !!current
            && normalizeUrl(current) === url
            && (!existing?.field || existing.field === currentTarget.field)
            && (!existing?.source || !currentTarget.source || existing.source === currentTarget.source);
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

        // 留空且未绑定 KEY 时，如果该条目地址正对应当前生效地址，自动绑定酒馆当前 KEY
        if (!entryHasBoundKey(entry) && !clearKey && !keyValue && keyKind) {
            const activeTarget = getUrlTarget(ctx);
            if (activeTarget.supported
                && activeTarget.field === keyKind
                && normalizeUrl(getCurrentUrl(ctx, activeTarget)) === url) {
                await bindCurrentKeyToEntry(ctx, entry, keyKind);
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
        if (!getEntryModelName(entry) && willBeCurrent && currentTarget.supported) {
            const currentModel = getCurrentModelForTarget(ctx, currentTarget);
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
    } else if (action === 'copy') {
        duplicateEntry(id);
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

function createCharacterMetaRow(labelText, rowClass = '') {
    const rowEl = document.createElement('div');
    rowEl.className = `st-uas-char-meta-row${rowClass ? ` ${rowClass}` : ''}`;
    const labelEl = document.createElement('span');
    labelEl.className = 'st-uas-char-meta-label';
    labelEl.textContent = `${labelText}：`;
    const valueEl = document.createElement('span');
    valueEl.className = 'st-uas-char-meta-value';
    rowEl.append(labelEl, valueEl);
    return { rowEl, valueEl };
}

function updateCharacterMetaFold(row, avatar) {
    const meta = row.querySelector('.st-uas-char-meta');
    const foldButton = row.querySelector('.st-uas-char-fold-btn');
    if (!meta || !foldButton) {
        return;
    }
    const wasCollapsed = collapsedCharacterMeta.has(avatar);
    row.classList.remove('is-meta-collapsed');
    const lineHeight = parseFloat(getComputedStyle(meta).lineHeight) || 18;
    const fullHeight = Math.max(meta.getBoundingClientRect().height, meta.scrollHeight);
    if (!fullHeight) {
        foldButton.hidden = true;
        if (wasCollapsed) {
            row.classList.add('is-meta-collapsed');
        }
        return;
    }
    const exceedsFourLines = fullHeight > lineHeight * 4 + 1;
    if (!exceedsFourLines) {
        foldButton.hidden = true;
        row.classList.remove('is-meta-collapsed');
        return;
    }
    foldButton.hidden = false;
    foldButton.textContent = wasCollapsed ? '展开' : '折叠';
    foldButton.setAttribute('aria-expanded', wasCollapsed ? 'false' : 'true');
    if (wasCollapsed) {
        row.classList.add('is-meta-collapsed');
    }
}

function renderCharacterList(ctx, state) {
    const listEl = document.getElementById('st-uas-char-list');
    const emptyEl = document.getElementById('st-uas-char-empty');
    const emptyTitle = document.getElementById('st-uas-char-empty-title');
    const emptyDesc = document.getElementById('st-uas-char-empty-desc');
    const readButton = document.getElementById('st-uas-read-characters');
    const deleteButton = document.getElementById('st-uas-delete-characters');
    const deleteCancelModeButton = document.getElementById('st-uas-delete-cancel-mode');
    const statusEl = document.getElementById('st-uas-char-status');
    const scrollContainer = listEl?.closest?.('.st-uas-body') || null;
    const preservedScrollTop = scrollContainer ? scrollContainer.scrollTop : 0;
    const requestedScrollAvatar = pendingCharacterScrollAvatar;
    pendingCharacterScrollAvatar = '';
    const characters = getCharacterList(ctx);

    if (selectedDeleteAvatars.size) {
        const existingAvatars = new Set(characters.map(character => character?.avatar).filter(Boolean));
        for (const avatar of [...selectedDeleteAvatars]) {
            if (!existingAvatars.has(avatar)) {
                selectedDeleteAvatars.delete(avatar);
            }
        }
    }

    if (readButton) {
        readButton.disabled = characterReadInProgress;
        const label = readButton.querySelector('span') || readButton;
        label.textContent = characterReadInProgress ? '读取中…' : '读取角色卡';
    }
    const refreshButton = document.getElementById('st-uas-refresh-characters');
    if (refreshButton) {
        refreshButton.disabled = characterReadInProgress || deleteInProgress;
        const refreshIcon = refreshButton.querySelector('i');
        if (refreshIcon) {
            refreshIcon.classList.toggle('fa-spin', characterReadInProgress);
        }
    }
    if (deleteButton) {
        deleteButton.disabled = deleteInProgress;
        deleteButton.classList.toggle('is-danger', deleteMode);
        deleteButton.setAttribute('aria-pressed', deleteMode ? 'true' : 'false');
        deleteButton.title = deleteMode ? '删除已勾选的角色' : '删除角色';
        deleteButton.setAttribute('aria-label', '删除角色');
        const deleteLabel = deleteButton.querySelector('.st-uas-delete-mode-label');
        if (deleteLabel) {
            deleteLabel.hidden = !deleteMode;
        }
        const deleteIcon = deleteButton.querySelector('i');
        if (deleteIcon) {
            deleteIcon.hidden = deleteMode;
        }
    }
    if (deleteCancelModeButton) {
        deleteCancelModeButton.hidden = !deleteMode;
        deleteCancelModeButton.disabled = deleteInProgress;
    }
    if (statusEl) {
        statusEl.textContent = characterReadInProgress
            ? '正在读取本地角色卡…'
            : (deleteMode
                ? `多选删除：已选 ${selectedDeleteAvatars.size} 个角色`
                : (charactersLoaded ? `已读取 ${characters.length} 张角色卡` : '点击读取本地角色卡'));
    }
    if (!listEl || !emptyEl) {
        return;
    }

    listEl.textContent = '';
    if (!charactersLoaded) {
        listEl.hidden = true;
        emptyEl.hidden = false;
        if (emptyTitle) {
            emptyTitle.textContent = '尚未读取角色卡';
        }
        if (emptyDesc) {
            emptyDesc.textContent = '点击上方「读取角色卡」读取本地角色卡列表。';
        }
        return;
    }

    if (!characters.length) {
        listEl.hidden = true;
        emptyEl.hidden = false;
        if (emptyTitle) {
            emptyTitle.textContent = '本地没有角色卡';
        }
        if (emptyDesc) {
            emptyDesc.textContent = '请先在酒馆里创建或导入角色卡，再点击上方按钮重新读取。';
        }
        return;
    }

    if (expandedCharacterAvatar && !characters.some(character => character?.avatar === expandedCharacterAvatar)) {
        expandedCharacterAvatar = null;
    }

    emptyEl.hidden = true;
    listEl.hidden = false;

    const currentAvatar = getCurrentCharacterAvatar(ctx);
    const worldNames = getWorldBookNames();
    const presetNames = getPresetNames();
    const personaList = getPersonaList(ctx);
    let orderedCharacters = characters.slice();
    if (currentAvatar) {
        const currentIndex = orderedCharacters.findIndex(character => character?.avatar === currentAvatar);
        if (currentIndex > 0) {
            const [currentCharacter] = orderedCharacters.splice(currentIndex, 1);
            orderedCharacters = [currentCharacter, ...orderedCharacters];
        }
    }

    let pendingScrollRow = null;
    for (const character of orderedCharacters) {
        if (!character) {
            continue;
        }
        const avatar = character.avatar || '';
        const name = character.name || avatar || '未命名角色';
        const activeBindingEdit = bindingEditState && bindingEditState.avatar === avatar ? bindingEditState : null;
        const binding = activeBindingEdit
            ? (activeBindingEdit.draft || {})
            : (avatar ? (state.characterBindings?.[avatar] || {}) : {});
        const isCurrent = !!currentAvatar && avatar === currentAvatar;
        const regexScripts = getCharacterRegexScripts(character);
        const tags = getCharacterTags(character, ctx);
        const worldInfo = getEffectiveWorldsForCharacter(ctx, character);
        const boundWorlds = Array.isArray(binding.worldBooks) ? binding.worldBooks : [];

        const selectedForDeletion = deleteMode && selectedDeleteAvatars.has(avatar);
        const row = document.createElement('article');
        row.className = `st-uas-char-item${isCurrent ? ' is-active' : ''}${deleteMode ? ' is-delete-mode' : ''}${selectedForDeletion ? ' is-selected' : ''}`;
        row.dataset.avatar = avatar;

        const top = document.createElement('div');
        top.className = 'st-uas-char-top';

        if (deleteMode) {
            const selectWrap = document.createElement('label');
            selectWrap.className = 'st-uas-char-select';
            selectWrap.title = selectedForDeletion ? '取消选择' : '选择删除';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.className = 'st-uas-char-select-input';
            checkbox.dataset.role = 'char-delete-checkbox';
            checkbox.checked = selectedForDeletion;
            checkbox.disabled = deleteInProgress;
            checkbox.setAttribute('aria-label', `选择删除 ${name}`);
            selectWrap.appendChild(checkbox);
            top.appendChild(selectWrap);
        }

        const avatarBox = document.createElement('div');
        avatarBox.className = 'st-uas-char-avatar';
        const initial = document.createElement('span');
        initial.textContent = name.trim().slice(0, 1) || '?';
        avatarBox.appendChild(initial);
        let thumbnailUrl = '';
        try {
            thumbnailUrl = typeof ctx?.getThumbnailUrl === 'function' ? ctx.getThumbnailUrl('avatar', avatar) : '';
        } catch {
            thumbnailUrl = '';
        }
        if (thumbnailUrl) {
            const image = document.createElement('img');
            image.alt = '';
            image.loading = 'lazy';
            image.src = thumbnailUrl;
            image.addEventListener('error', () => image.remove());
            avatarBox.appendChild(image);
        }

        const info = document.createElement('div');
        info.className = 'st-uas-char-info';
        info.dataset.action = 'switch-character';
        info.title = '点击切换到该角色，并应用绑定模板';

        const nameLine = document.createElement('div');
        nameLine.className = 'st-uas-char-name-line';
        const nameButton = document.createElement('button');
        nameButton.type = 'button';
        nameButton.className = 'st-uas-char-name';
        nameButton.dataset.action = 'switch-character';
        nameButton.textContent = name;
        nameLine.appendChild(nameButton);
        for (const tag of tags) {
            const tagEl = document.createElement('span');
            tagEl.className = 'st-uas-char-tag';
            tagEl.textContent = tag;
            nameLine.appendChild(tagEl);
        }
        if (isCurrent) {
            const badge = document.createElement('span');
            badge.className = 'st-uas-badge';
            badge.textContent = '当前';
            nameLine.appendChild(badge);
        }

        const metaEl = document.createElement('div');
        metaEl.className = 'st-uas-char-meta';

        const worldRow = createCharacterMetaRow('世界书', worldInfo.bound ? 'is-bound' : '');
        if (worldInfo.worlds.length) {
            worldInfo.worlds.forEach((worldName, index) => {
                if (index > 0) {
                    const separator = document.createElement('span');
                    separator.className = 'st-uas-char-meta-sep';
                    separator.setAttribute('aria-hidden', 'true');
                    worldRow.valueEl.appendChild(separator);
                }
                const worldEl = document.createElement('span');
                worldEl.className = 'st-uas-char-world-item';
                worldEl.textContent = worldName;
                worldRow.valueEl.appendChild(worldEl);
            });
        } else {
            const emptyWorld = document.createElement('span');
            emptyWorld.className = 'st-uas-char-world-empty';
            emptyWorld.textContent = '无';
            worldRow.valueEl.appendChild(emptyWorld);
        }
        worldRow.valueEl.title = worldInfo.worlds.join(' | ');

        const regexRow = createCharacterMetaRow('正则');
        regexRow.valueEl.textContent = regexScripts.length ? `自动读取 ${regexScripts.length} 条` : '无';

        const presetRow = createCharacterMetaRow('预设', binding.preset ? 'is-bound' : '');
        presetRow.valueEl.textContent = binding.preset || '跟随当前';

        const boundUserPersona = binding.userAvatar
            ? personaList.find(persona => persona.avatar === binding.userAvatar)
            : null;
        const boundUserMissing = !!binding.userAvatar && !boundUserPersona;
        const userRow = createCharacterMetaRow('用户', binding.userAvatar ? 'is-bound' : '');
        if (binding.userAvatar) {
            const userDisplay = boundUserPersona?.name || binding.userName || binding.userAvatar;
            userRow.valueEl.textContent = boundUserMissing ? `${userDisplay}（当前不存在）` : userDisplay;
        } else {
            userRow.valueEl.textContent = '跟随当前';
        }

        metaEl.append(worldRow.rowEl, regexRow.rowEl, presetRow.rowEl, userRow.rowEl);

        const foldButton = document.createElement('button');
        foldButton.type = 'button';
        foldButton.className = 'st-uas-char-fold-btn';
        foldButton.dataset.action = 'toggle-char-fold';
        foldButton.hidden = true;
        foldButton.textContent = '折叠';
        foldButton.setAttribute('aria-expanded', 'true');

        info.append(nameLine, metaEl, foldButton);
        top.append(avatarBox, info);
        row.appendChild(top);

        const actions = document.createElement('div');
        actions.className = 'st-uas-char-actions';
        actions.hidden = deleteMode;
        const bindWorldButton = document.createElement('button');
        bindWorldButton.type = 'button';
        bindWorldButton.className = 'st-uas-btn st-uas-btn-small';
        bindWorldButton.dataset.action = 'toggle-char-bind';
        bindWorldButton.dataset.focus = 'world';
        bindWorldButton.textContent = '绑定世界书栏目';
        const bindPresetButton = document.createElement('button');
        bindPresetButton.type = 'button';
        bindPresetButton.className = 'st-uas-btn st-uas-btn-small';
        bindPresetButton.dataset.action = 'toggle-char-bind';
        bindPresetButton.dataset.focus = 'preset';
        bindPresetButton.textContent = '绑定预设';
        const bindUserButton = document.createElement('button');
        bindUserButton.type = 'button';
        bindUserButton.className = 'st-uas-btn st-uas-btn-small';
        bindUserButton.dataset.action = 'toggle-char-bind';
        bindUserButton.dataset.focus = 'user';
        bindUserButton.textContent = '绑定用户';
        actions.append(bindWorldButton, bindPresetButton, bindUserButton);
        row.appendChild(actions);

        const bindPanel = document.createElement('div');
        bindPanel.className = 'st-uas-char-bind';
        bindPanel.hidden = deleteMode || expandedCharacterAvatar !== avatar;

        const worldField = document.createElement('div');
        worldField.className = 'st-uas-field';
        const worldLabel = document.createElement('span');
        worldLabel.className = 'st-uas-field-label';
        worldLabel.textContent = '世界书（可多选）';
        const worldChecklist = document.createElement('div');
        worldChecklist.className = 'st-uas-world-checklist';
        const worldChoices = [...worldNames];
        for (const boundWorld of boundWorlds) {
            if (boundWorld && !worldChoices.includes(boundWorld)) {
                worldChoices.push(boundWorld);
            }
        }
        if (!worldChoices.length) {
            const emptyChoice = document.createElement('span');
            emptyChoice.className = 'st-uas-field-note';
            emptyChoice.textContent = '暂无可选世界书';
            worldChecklist.appendChild(emptyChoice);
        }
        for (const worldName of worldChoices) {
            const checkLabel = document.createElement('label');
            checkLabel.className = 'st-uas-world-check';
            const checkbox = document.createElement('input');
            checkbox.type = 'checkbox';
            checkbox.value = worldName;
            checkbox.dataset.role = 'char-world-checkbox';
            checkbox.checked = boundWorlds.includes(worldName);
            const checkText = document.createElement('span');
            checkText.textContent = worldNames.includes(worldName) ? worldName : `${worldName}（当前不存在）`;
            checkLabel.append(checkbox, checkText);
            worldChecklist.appendChild(checkLabel);
        }
        worldField.append(worldLabel, worldChecklist);

        const presetField = document.createElement('label');
        presetField.className = 'st-uas-field';
        const presetLabel = document.createElement('span');
        presetLabel.className = 'st-uas-field-label';
        presetLabel.textContent = '预设';
        const presetSelect = document.createElement('select');
        presetSelect.className = 'st-uas-input st-uas-select';
        presetSelect.dataset.role = 'char-preset-select';
        const autoPresetOption = document.createElement('option');
        autoPresetOption.value = '';
        autoPresetOption.textContent = '不绑定（保持当前预设）';
        presetSelect.appendChild(autoPresetOption);
        for (const presetName of presetNames) {
            const option = document.createElement('option');
            option.value = presetName;
            option.textContent = presetName;
            presetSelect.appendChild(option);
        }
        if (binding.preset && !presetNames.includes(binding.preset)) {
            const option = document.createElement('option');
            option.value = binding.preset;
            option.textContent = `${binding.preset}（当前不存在）`;
            option.disabled = true;
            presetSelect.appendChild(option);
        }
        presetSelect.value = binding.preset || '';
        presetField.append(presetLabel, presetSelect);

        const userField = document.createElement('label');
        userField.className = 'st-uas-field';
        const userLabel = document.createElement('span');
        userLabel.className = 'st-uas-field-label';
        userLabel.textContent = '用户（User / 人设）';
        const userSelect = document.createElement('select');
        userSelect.className = 'st-uas-input st-uas-select';
        userSelect.dataset.role = 'char-user-select';
        const autoUserOption = document.createElement('option');
        autoUserOption.value = '';
        autoUserOption.textContent = '不绑定（保持当前用户）';
        userSelect.appendChild(autoUserOption);
        for (const persona of personaList) {
            const option = document.createElement('option');
            option.value = persona.avatar;
            option.textContent = getPersonaOptionLabel(persona, personaList);
            userSelect.appendChild(option);
        }
        if (binding.userAvatar && boundUserMissing) {
            const option = document.createElement('option');
            option.value = binding.userAvatar;
            option.textContent = `${binding.userName || binding.userAvatar}（当前不存在）`;
            option.disabled = true;
            userSelect.appendChild(option);
        }
        userSelect.value = binding.userAvatar || '';
        userField.append(userLabel, userSelect);

        const bindFooter = document.createElement('div');
        bindFooter.className = 'st-uas-char-bind-footer';
        const bindNote = document.createElement('div');
        bindNote.className = 'st-uas-field-note st-uas-char-bind-note';
        bindNote.textContent = getCharacterBindNoteText(!!activeBindingEdit?.dirty);
        const bindActions = document.createElement('div');
        bindActions.className = 'st-uas-char-bind-actions';
        const cancelButton = document.createElement('button');
        cancelButton.type = 'button';
        cancelButton.className = 'st-uas-btn st-uas-btn-small st-uas-btn-cancel';
        cancelButton.dataset.action = 'cancel-char-bind';
        cancelButton.textContent = '取消';
        const confirmButton = document.createElement('button');
        confirmButton.type = 'button';
        confirmButton.className = 'st-uas-btn st-uas-btn-small st-uas-btn-primary';
        confirmButton.dataset.action = 'confirm-char-bind';
        confirmButton.textContent = '确定';
        bindActions.append(cancelButton, confirmButton);
        bindFooter.append(bindNote, bindActions);

        bindPanel.append(worldField, presetField, userField, bindFooter);
        row.appendChild(bindPanel);
        listEl.appendChild(row);
        updateCharacterMetaFold(row, avatar);
        if (requestedScrollAvatar && avatar === requestedScrollAvatar) {
            pendingScrollRow = row;
        }

        if (bindPanel.hidden === false && pendingCharacterBindFocus) {
            const focusTarget = pendingCharacterBindFocus === 'preset'
                ? presetSelect
                : (pendingCharacterBindFocus === 'user'
                    ? userSelect
                    : worldChecklist.querySelector('input[data-role="char-world-checkbox"]') || presetSelect);
            pendingCharacterBindFocus = '';
            requestAnimationFrame(() => {
                try {
                    focusTarget.focus({ preventScroll: true });
                } catch {
                    // 忽略
                }
            });
        }
    }
    if (scrollContainer) {
        if (requestedScrollAvatar && pendingScrollRow) {
            const containerRect = scrollContainer.getBoundingClientRect();
            const rowRect = pendingScrollRow.getBoundingClientRect();
            const rowIsVisible = rowRect.top >= containerRect.top && rowRect.bottom <= containerRect.bottom;
            if (!rowIsVisible) {
                const targetScrollTop = Math.max(0, scrollContainer.scrollTop + rowRect.top - containerRect.top - 10);
                scrollContainer.scrollTop = targetScrollTop;
            }
        } else {
            scrollContainer.scrollTop = preservedScrollTop;
            requestAnimationFrame(() => {
                if (scrollContainer.isConnected) {
                    scrollContainer.scrollTop = preservedScrollTop;
                }
            });
        }
    }
}

function getCharacterBindNoteText(dirty) {
    return dirty
        ? '有未保存的修改，点击「确定」保存并生效；点击「取消」放弃本次修改。不会写入角色卡。'
        : '修改后点击「确定」保存并生效；点击「取消」放弃本次修改。不会写入角色卡。';
}

function updateCharacterBindNote(row, dirty) {
    const note = row?.querySelector('.st-uas-char-bind-note');
    if (note) {
        note.textContent = getCharacterBindNoteText(dirty);
    }
}

function ensureCharacterBindingEdit(avatar) {
    if (bindingEditState && bindingEditState.avatar === avatar) {
        return bindingEditState;
    }
    const ctx = getContext();
    bindingEditState = {
        avatar,
        draft: cloneCharacterBinding(ctx ? getCharacterBinding(ctx, avatar) : {}),
        dirty: false,
    };
    return bindingEditState;
}

function cancelCharacterBindingEdit(avatar) {
    const edit = bindingEditState && bindingEditState.avatar === avatar ? bindingEditState : null;
    const dirty = !!edit?.dirty;
    bindingEditState = null;
    expandedCharacterAvatar = null;
    pendingCharacterBindFocus = '';
    refreshUI();
    if (dirty) {
        toast('info', '已取消编辑，未保存本次更改');
    }
}

async function confirmCharacterBindingEdit(avatar) {
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const edit = bindingEditState && bindingEditState.avatar === avatar ? bindingEditState : null;
    bindingEditState = null;
    expandedCharacterAvatar = null;
    pendingCharacterBindFocus = '';
    if (!edit) {
        refreshUI();
        return;
    }
    const draft = normalizeCharacterBinding(edit.draft) || {};
    const selectedWorlds = Array.isArray(draft.worldBooks) ? draft.worldBooks : [];
    const presetName = draft.preset || '';
    const userAvatar = draft.userAvatar || '';
    const userName = draft.userName || '';
    updateCharacterBinding(ctx, avatar, {
        worldBooks: selectedWorlds,
        preset: presetName,
        userAvatar,
        userName,
    });

    const character = findCharacterByAvatar(ctx, avatar);
    const name = character?.name || avatar;
    if (character && getCurrentCharacterAvatar(ctx) === avatar) {
        const worldResult = await applyCharacterWorldBook(ctx, character);
        let presetMissing = '';
        if (presetName) {
            const presetResult = applyCharacterPreset(ctx, character);
            if (presetResult.missing) {
                presetMissing = presetResult.presetName;
            }
        }
        const userResult = await applyCharacterUser(ctx, character);
        const parts = [worldResult.effectiveWorlds.length
            ? `世界书：${worldResult.effectiveWorlds.join(' | ')}`
            : '已恢复默认世界书'];
        if (presetName) {
            parts.push(presetMissing ? `预设「${presetMissing}」不存在，未切换预设` : `预设：${presetName}`);
        }
        if (userResult.applied) {
            parts.push(`用户：${userResult.personaName}`);
        }
        const userWarning = getCharacterUserResultWarning(userResult);
        if (userWarning) {
            toast('warning', userWarning);
        }
        toast(presetMissing ? 'warning' : 'success', `已保存绑定并应用「${name}」：${parts.join('，')}`);
    } else {
        const parts = [];
        if (selectedWorlds.length) {
            parts.push(`世界书 ${selectedWorlds.length} 本`);
        }
        if (presetName) {
            parts.push(`预设「${presetName}」`);
        }
        if (userAvatar) {
            parts.push(`用户「${userName || userAvatar}」`);
        }
        toast('success', parts.length
            ? `已保存「${name}」的绑定：${parts.join('、')}`
            : `已保存「${name}」的绑定（使用默认世界书、当前预设与当前用户）`);
    }
    refreshUI();
}

async function onCharacterListClick(event) {
    const actionButton = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!actionButton) {
        return;
    }
    const row = actionButton.closest('.st-uas-char-item');
    const avatar = row?.dataset.avatar;
    if (!avatar) {
        return;
    }
    const action = actionButton.dataset.action;
    if (deleteMode) {
        if (action === 'switch-character') {
            event.preventDefault();
            if (selectedDeleteAvatars.has(avatar)) {
                selectedDeleteAvatars.delete(avatar);
            } else {
                selectedDeleteAvatars.add(avatar);
            }
            updateDeleteSelectionUI();
            return;
        }
        if (action === 'toggle-char-bind' || action === 'cancel-char-bind' || action === 'confirm-char-bind') {
            event.preventDefault();
            return;
        }
    }
    if (action === 'switch-character') {
        event.preventDefault();
        await switchCharacterTo(avatar);
        return;
    }
    if (action === 'toggle-char-fold') {
        event.preventDefault();
        if (collapsedCharacterMeta.has(avatar)) {
            collapsedCharacterMeta.delete(avatar);
        } else {
            collapsedCharacterMeta.add(avatar);
        }
        const ctx = getContext();
        if (ctx) {
            renderCharacterList(ctx, getState(ctx));
        }
        return;
    }
    if (action === 'toggle-char-bind') {
        event.preventDefault();
        const panel = row.querySelector('.st-uas-char-bind');
        const isOpen = expandedCharacterAvatar === avatar && panel && !panel.hidden;
        if (isOpen) {
            if (bindingEditState?.avatar === avatar && bindingEditState.dirty) {
                toast('info', '已放弃未保存的绑定修改');
            }
            expandedCharacterAvatar = null;
            pendingCharacterBindFocus = '';
            bindingEditState = null;
        } else {
            expandedCharacterAvatar = avatar;
            pendingCharacterBindFocus = actionButton.dataset.focus || 'world';
            ensureCharacterBindingEdit(avatar);
        }
        const ctx = getContext();
        if (ctx) {
            renderCharacterList(ctx, getState(ctx));
        }
        return;
    }
    if (action === 'cancel-char-bind') {
        event.preventDefault();
        cancelCharacterBindingEdit(avatar);
        return;
    }
    if (action === 'confirm-char-bind') {
        event.preventDefault();
        await confirmCharacterBindingEdit(avatar);
    }
}

async function onCharacterListChange(event) {
    const target = event.target;
    const row = target instanceof Element ? target.closest('.st-uas-char-item') : null;
    const avatar = row?.dataset.avatar;
    if (!avatar) {
        return;
    }
    const ctx = getContext();
    if (!ctx) {
        return;
    }

    if (target instanceof HTMLInputElement && target.dataset.role === 'char-delete-checkbox') {
        if (!deleteMode) {
            return;
        }
        if (target.checked) {
            selectedDeleteAvatars.add(avatar);
        } else {
            selectedDeleteAvatars.delete(avatar);
        }
        updateDeleteSelectionUI();
        return;
    }

    if (target instanceof HTMLInputElement && target.dataset.role === 'char-world-checkbox') {
        const edit = ensureCharacterBindingEdit(avatar);
        const selectedWorlds = Array.from(row.querySelectorAll('input[data-role="char-world-checkbox"]:checked'))
            .map(input => input.value)
            .filter(Boolean);
        if (selectedWorlds.length) {
            edit.draft.worldBooks = [...new Set(selectedWorlds)];
        } else {
            delete edit.draft.worldBooks;
        }
        edit.dirty = true;
        updateCharacterBindNote(row, true);
        return;
    }

    if (target instanceof HTMLSelectElement && target.dataset.role === 'char-preset-select') {
        const edit = ensureCharacterBindingEdit(avatar);
        const value = String(target.value || '').trim();
        if (value) {
            edit.draft.preset = value;
        } else {
            delete edit.draft.preset;
        }
        edit.dirty = true;
        updateCharacterBindNote(row, true);
        return;
    }

    if (target instanceof HTMLSelectElement && target.dataset.role === 'char-user-select') {
        const edit = ensureCharacterBindingEdit(avatar);
        const value = String(target.value || '').trim();
        if (value) {
            const personas = getPersonaList(getContext());
            const selectedPersona = personas.find(persona => persona.avatar === value);
            edit.draft.userAvatar = value;
            edit.draft.userName = selectedPersona?.name || value;
        } else {
            delete edit.draft.userAvatar;
            delete edit.draft.userName;
        }
        edit.dirty = true;
        updateCharacterBindNote(row, true);
    }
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
        presetEl.title = '切换 API 地址时不会改动当前预设；角色模板可能按绑定切换预设';
    }

    if (toggleEl) {
        toggleEl.checked = !!state.restoreOnPresetChange;
    }

    renderList(state, target, mainApi);
    syncTabUI();
    renderCharacterList(ctx, state);
    renderExportPanel(ctx, state);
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

            const copyButton = document.createElement('button');
            copyButton.type = 'button';
            copyButton.className = 'st-uas-icon-btn';
            copyButton.dataset.action = 'copy';
            copyButton.title = '复制';
            copyButton.setAttribute('aria-label', `复制 ${entry.name}`);
            const copyIcon = document.createElement('i');
            copyIcon.className = 'fa-solid fa-copy';
            copyIcon.setAttribute('aria-hidden', 'true');
            copyButton.appendChild(copyIcon);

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

            actions.append(editButton, copyButton, deleteButton);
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
    label.textContent = '便捷格';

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
            if (deleteConfirmOpen) {
                if (!deleteInProgress) {
                    closeDeleteConfirmDialog();
                }
                return;
            }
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
