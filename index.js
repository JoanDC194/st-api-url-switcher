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

let initialized = false;
let isApplying = false;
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
    return { id, name, url };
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

/* ---------------------------- 核心逻辑 ---------------------------- */

function applyEntryById(id, options = {}) {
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

    const url = normalizeUrl(entry.url);
    const oai = getOaiSettings(ctx);
    const input = document.querySelector(target.selector);

    isApplying = true;
    try {
        if (oai) {
            oai[target.field] = url;
        }
        if (input) {
            input.value = url;
            input.dispatchEvent(new Event('input', { bubbles: true }));
        }
    } catch (error) {
        console.warn(`[${MODULE_NAME}] 应用地址失败`, error);
        isApplying = false;
        return false;
    }
    isApplying = false;

    state.activeId = entry.id;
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
    if (normalizeUrl(current) === normalizeUrl(entry.url)) {
        return;
    }
    applyEntryById(entry.id, { reconnect: true, silent: true });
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
                    <div class="st-uas-subtitle">只切换主聊天接口地址，不会切换当前预设</div>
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
    refreshUI();
    const panel = overlay.querySelector('.st-uas-panel');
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
    const errorEl = document.getElementById('st-uas-form-error');
    const saveButton = document.getElementById('st-uas-form-save');
    if (!form || !nameInput || !urlInput) {
        return;
    }

    formMode = mode;
    editingId = mode === 'edit' ? (data.id ?? null) : null;
    nameInput.value = data.name ?? '';
    urlInput.value = data.url ?? '';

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

function onSubmitForm(event) {
    event.preventDefault();
    const ctx = getContext();
    if (!ctx) {
        return;
    }
    const state = getState(ctx);
    const nameInput = document.getElementById('st-uas-name-input');
    const urlInput = document.getElementById('st-uas-url-input');
    const name = (nameInput?.value ?? '').trim().slice(0, 40);
    const url = normalizeUrl(urlInput?.value);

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

    if (formMode === 'edit' && editingId) {
        const entry = state.entries.find(item => item.id === editingId);
        if (!entry) {
            closeForm();
            refreshUI();
            return;
        }
        const wasActive = state.activeId === entry.id;
        const urlChanged = normalizeUrl(entry.url) !== url;
        entry.name = name;
        entry.url = url;
        const target = getUrlTarget(ctx);
        const current = target.supported ? getCurrentUrl(ctx, target) : '';
        if (current && normalizeUrl(current) === url) {
            state.activeId = entry.id;
        }
        saveState(ctx);
        closeForm();
        if (wasActive && urlChanged) {
            applyEntryById(entry.id);
            toast('success', '已保存修改并切换到新地址，预设未改动');
        } else {
            refreshUI();
            toast('success', '已保存修改');
        }
        return;
    }

    const entry = { id: createId(), name, url };
    state.entries.push(entry);
    const target = getUrlTarget(ctx);
    const current = target.supported ? getCurrentUrl(ctx, target) : '';
    if (normalizeUrl(current) === url) {
        state.activeId = entry.id;
    }
    saveState(ctx);
    closeForm();
    refreshUI();
    toast('success', `已保存「${entry.name}」`);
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
        if (applyEntryById(id)) {
            toast('success', `已切换到「${entry.name}」，当前预设未改动`);
            closePanel();
        }
    } else if (action === 'edit') {
        const entry = getState().entries.find(item => item.id === id);
        if (entry) {
            openForm('edit', { id: entry.id, name: entry.name, url: entry.url });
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
            ? `已选地址：${activeEntry.name}（只切换 API 地址，不改预设）`
            : '保存并切换主聊天 API 地址（不切换预设）';
        const current = wandItem.querySelector('.st-uas-wand-current');
        if (current) {
            current.textContent = activeEntry ? `· ${activeEntry.name}` : '';
        }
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

        mainButton.append(nameLine, urlLine);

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
    label.textContent = 'API 地址切换';

    const current = document.createElement('span');
    current.className = 'st-uas-wand-current';

    item.append(icon, label, current);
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
