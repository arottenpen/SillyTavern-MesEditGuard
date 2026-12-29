/**
 * 消息编辑守卫 / Message Edit Guard
 *
 * 在正文编辑框意外消失后，为原生保存流程提供最近的真实编辑快照。
 * 快照只在内存中保留，恢复输入框在当前事件结束后移除。
 */

import {
    chat,
    eventSource,
    event_types,
    saveSettingsDebounced,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { captureDraft, canRestoreDraft } from './core.js';

const MODULE_NAME = 'mes_edit_guard';
const EDIT_TEXTAREA_ID = 'curEditTextarea';
const BRIDGE_CLASS = 'mes_edit_guard_bridge';
const LEGACY_CLASSES = '.mes_edit_guard_sentinel, .mes_edit_guard_restored';

const defaultSettings = Object.freeze({
    enabled: true,
    notify: true,
});

/**
 * @typedef {object} EditSession
 * @property {string} id
 * @property {string} value
 * @property {object} message
 * @property {string} sourceText
 * @property {number|undefined} swipeId
 */

/** @type {Map<string, EditSession>} */
const sessions = new Map();

const stats = {
    bridges: 0,
    skipped: 0,
    missedSnapshots: 0,
    lastEvent: '',
};

function settings() {
    if (!extension_settings[MODULE_NAME]) {
        extension_settings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (extension_settings[MODULE_NAME][key] === undefined) {
            extension_settings[MODULE_NAME][key] = value;
        }
    }
    return extension_settings[MODULE_NAME];
}

function log(...args) {
    console.debug('[MesEditGuard]', ...args);
}

function warn(...args) {
    console.warn('[MesEditGuard]', ...args);
}

function toast(message, type = 'warning') {
    if (!settings().notify) {
        return;
    }
    if (typeof toastr !== 'undefined' && toastr?.[type]) {
        toastr[type](message, '消息编辑守卫');
    }
}

function getMessage(id) {
    const index = Number(id);
    if (!Number.isInteger(index) || index < 0) {
        return undefined;
    }
    return chat[index];
}

function getMessageId(element) {
    return String($(element).closest('.mes').attr('mesid') ?? '');
}

function findRealTextarea(mesBlock) {
    return mesBlock.find(`textarea#${EDIT_TEXTAREA_ID}`);
}

function isEditSessionOpen(mesBlock) {
    const buttons = mesBlock.find('.mes_edit_buttons');
    // 默认隐藏状态来自样式表，需要检查实际可见性。
    return buttons.length > 0 && buttons.is(':visible');
}

function startSessionFromTextarea(textarea) {
    const id = getMessageId(textarea);
    if (!id) {
        return;
    }
    const mes = getMessage(id);
    if (!mes) {
        return;
    }
    const session = captureDraft(mes, textarea.value);
    if (session) {
        sessions.set(id, { id, ...session });
    }
}

/**
 * 只在 .mes_edit_done 当前这次事件里提供 updateMessage() 所需的值。
 * 不使用 id，不伪装成可编辑状态；微任务一到就删除，避免影响全局
 * $('.edit_textarea').length、点击编辑和聊天切换。
 */
function installSaveBridge(mesBlock, session) {
    mesBlock.children(`textarea.${BRIDGE_CLASS}`).remove();
    const textarea = document.createElement('textarea');
    textarea.className = `edit_textarea ${BRIDGE_CLASS}`;
    textarea.style.display = 'none';
    textarea.tabIndex = -1;
    textarea.setAttribute('aria-hidden', 'true');
    textarea.value = session.value;
    mesBlock[0].appendChild(textarea);
    stats.bridges++;
    stats.lastEvent = `恢复草稿 @mesid=${session.id}`;
    refreshStatsUI();
    warn('正文编辑框已被移除，已为本次原生保存恢复草稿', {
        id: session.id,
        chars: session.value.length,
    });
    queueMicrotask(() => textarea.remove());
    toast('已恢复编辑草稿，继续使用原生保存流程。', 'success');
}

function onSaveClick() {
    if (!settings().enabled) {
        return;
    }
    const mesBlock = $(this).closest('.mes_block');
    const id = getMessageId(this);
    if (!id || mesBlock.length === 0) {
        return;
    }

    const realTextarea = findRealTextarea(mesBlock);
    if (realTextarea.length > 0) {
        startSessionFromTextarea(realTextarea[0]);
        return;
    }
    if (!isEditSessionOpen(mesBlock)) {
        return;
    }
    const session = sessions.get(id);
    if (!session) {
        stats.missedSnapshots++;
        stats.lastEvent = '没有可恢复的编辑快照';
        refreshStatsUI();
        return;
    }
    if (!canRestoreDraft(session, getMessage(id))) {
        stats.skipped++;
        stats.lastEvent = '跳过草稿恢复';
        refreshStatsUI();
        return;
    }
    installSaveBridge(mesBlock, session);
}

function onEditInput() {
    if (settings().enabled) {
        startSessionFromTextarea(this);
    }
}

function onChatMutation(records) {
    if (!settings().enabled) {
        return;
    }
    for (const record of records) {
        for (const node of record.addedNodes) {
            if (!(node instanceof HTMLElement)) {
                continue;
            }
            const found = node.id === EDIT_TEXTAREA_ID
                ? node
                : node.querySelector?.(`#${EDIT_TEXTAREA_ID}`);
            if (found instanceof HTMLTextAreaElement && found.isConnected) {
                startSessionFromTextarea(found);
            }
        }
    }
}

function onMessageUpdated(messageId) {
    const id = String(messageId);
    const session = sessions.get(id);
    if (!session) {
        return;
    }
    const mesBlock = $(`#chat .mes[mesid="${id}"] .mes_block`);
    if (mesBlock.length === 0 || !isEditSessionOpen(mesBlock)) {
        sessions.delete(id);
        log('session end', id, 'MESSAGE_UPDATED');
    }
}

function removeTransientTextareas() {
    $(`textarea.${BRIDGE_CLASS}, ${LEGACY_CLASSES}`).remove();
}

function resetAllSessions(reason) {
    if (sessions.size > 0) {
        log('清空全部会话', reason, [...sessions.keys()]);
    }
    sessions.clear();
    removeTransientTextareas();
}

const SETTINGS_HTML = `
<div class="mes_edit_guard_settings">
    <div class="inline-drawer">
        <div class="inline-drawer-toggle inline-drawer-header">
            <b>消息编辑守卫</b>
            <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
        </div>
        <div class="inline-drawer-content">
            <small>正文编辑框意外消失时，恢复尚未保存的草稿。</small>
            <label class="checkbox_label" for="meg_enabled">
                <input id="meg_enabled" type="checkbox"><span>启用</span>
            </label>
            <label class="checkbox_label" for="meg_notify">
                <input id="meg_notify" type="checkbox"><span>出手时弹提示</span>
            </label>
            <hr>
            <div class="mes_edit_guard_stats">
                <div>恢复草稿：<span id="meg_stat_bridges">0</span> 次</div>
                <div>跳过恢复：<span id="meg_stat_skipped">0</span> 次</div>
                <div>漏捕快照：<span id="meg_stat_missed">0</span> 次</div>
                <div>最近一次：<code id="meg_stat_last">（无）</code></div>
            </div>
            <div class="flex-container">
                <div id="meg_selftest" class="menu_button">自检</div>
                <div id="meg_reset_stats" class="menu_button">清零计数</div>
            </div>
        </div>
    </div>
</div>`;

function refreshStatsUI() {
    $('#meg_stat_bridges').text(stats.bridges);
    $('#meg_stat_skipped').text(stats.skipped);
    $('#meg_stat_missed').text(stats.missedSnapshots);
    $('#meg_stat_last').text(stats.lastEvent || '（无）');
}

function runSelfTest() {
    const message = { mes: 'original' };
    const draft = captureDraft(message, 'edited');
    const ok = canRestoreDraft(draft, message) && !canRestoreDraft(captureDraft(message, 'original'), message);
    toast(ok ? '草稿恢复自检通过。' : '草稿恢复自检失败。', ok ? 'success' : 'error');
}

function bindSettingsUI() {
    $('#extensions_settings2').append(SETTINGS_HTML);
    const current = settings();
    $('#meg_enabled').prop('checked', current.enabled);
    $('#meg_notify').prop('checked', current.notify);

    const bind = (selector, key) => $(selector).on('change', function () {
        settings()[key] = !!this.checked;
        saveSettingsDebounced();
        if (key === 'enabled' && !this.checked) {
            resetAllSessions('用户关闭插件');
        }
    });
    bind('#meg_enabled', 'enabled');
    bind('#meg_notify', 'notify');

    $('#meg_selftest').on('click', () => {
        runSelfTest();
        refreshStatsUI();
    });
    $('#meg_reset_stats').on('click', () => {
        stats.bridges = 0;
        stats.skipped = 0;
        stats.missedSnapshots = 0;
        stats.lastEvent = '';
        refreshStatsUI();
    });
    refreshStatsUI();
}

jQuery(async () => {
    settings();
    removeTransientTextareas();

    const chatEl = document.getElementById('chat');
    if (!chatEl) {
        warn('找不到 #chat，插件未启动。');
        return;
    }

    // #chat 比酒馆绑在 document 上的处理器先收到同一次冒泡事件。
    $(chatEl).on('click', '.mes_edit_done', onSaveClick);
    $(chatEl).on('click', '.mes_edit_cancel', function () { sessions.delete(getMessageId(this)); });
    $(document).on('input', `textarea#${EDIT_TEXTAREA_ID}`, onEditInput);

    new MutationObserver(onChatMutation).observe(chatEl, { childList: true, subtree: true });

    eventSource.on(event_types.MESSAGE_UPDATED, onMessageUpdated);
    eventSource.on(event_types.CHAT_CHANGED, () => resetAllSessions('切换聊天'));
    eventSource.on(event_types.MESSAGE_DELETED, () => resetAllSessions('删除消息'));
    eventSource.on(event_types.MESSAGE_SWIPED, () => resetAllSessions('切换 swipe'));

    bindSettingsUI();
    log('编辑草稿恢复已启动。');
});
