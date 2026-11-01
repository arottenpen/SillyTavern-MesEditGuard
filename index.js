/**
 * 消息编辑守卫 / Message Edit Guard
 *
 * SillyTavern 1.19.0 的 updateMessage() 在找不到 .edit_textarea 时，会把
 * .mes_text 的展示文本当成消息原文保存。展示文本已经经过 markdownOnly
 * 正则和 Markdown 渲染，因此会永久丢失隐藏标签、Markdown 和空行。
 *
 * 本扩展不再常驻伪造 textarea。它只做两件事：
 * 1. 编辑期间把真实 textarea 的值保存在内存快照里；保存按钮触发而真实
 *    textarea 已被重渲染拆掉时，放入一个只活到当前事件栈结束的短桥接 textarea。
 * 2. MESSAGE_EDITED 阶段仍用快照核对保存结果；命中 DOM 回退指纹或仅展示
 *    规则内容凭空丢失时，在 Horae 等后续监听之前恢复原文。
 */

import {
    chat,
    eventSource,
    event_types,
    extractMessageBias,
    removeMacros,
    saveSettingsDebounced,
    substituteParams,
    substituteParamsExtended,
} from '../../../../script.js';
import { extension_settings } from '../../../extensions.js';
import { power_user } from '../../../power-user.js';
import { system_message_types } from '../../../system-messages.js';
import { getRegexedString, getRegexScripts, regex_placement, RegexProvider, substitute_find_regex } from '../../regex/engine.js';
import { analyzeSave, pickDisplayOnlyScripts } from './core.js';

const MODULE_NAME = 'mes_edit_guard';
const EDIT_TEXTAREA_ID = 'curEditTextarea';
const BRIDGE_CLASS = 'mes_edit_guard_bridge';
const LEGACY_CLASSES = '.mes_edit_guard_sentinel, .mes_edit_guard_restored';

const defaultSettings = Object.freeze({
    enabled: true,
    autoRepair: true,
    notify: true,
});

/**
 * @typedef {object} EditSession
 * @property {string} id
 * @property {string} value
 * @property {number} selStart
 * @property {number} selEnd
 * @property {string|null} fallbackSource
 * @property {boolean} reasoningOnly
 */

/** @type {Map<string, EditSession>} */
const sessions = new Map();

const stats = {
    bridges: 0,
    repairs: 0,
    suspicious: 0,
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
    // 酒馆默认通过样式表隐藏按钮，element.style.display 此时是空字符串，
    // 不能据此判断按钮可见。思维链独立编辑与正文编辑内触发思维链编辑，
    // 正好依赖这个区别来决定是否保留正文快照。
    return buttons.length > 0 && buttons.is(':visible');
}

function getPlacement(mes) {
    if (mes?.is_user) {
        return regex_placement.USER_INPUT;
    }
    if (mes?.extra?.type === 'narrator') {
        return regex_placement.SLASH_COMMAND;
    }
    return regex_placement.AI_OUTPUT;
}

function createSession(id, value, reason) {
    const text = String(value ?? '');
    const session = {
        id,
        value: text,
        selStart: text.length,
        selEnd: text.length,
        fallbackSource: null,
        reasoningOnly: false,
    };
    sessions.set(id, session);
    log('session start', id, `${text.length} chars`, reason);
    return session;
}

function ensureSessionFromMessage(id, reason) {
    const existing = sessions.get(id);
    if (existing) {
        return existing;
    }
    const mes = getMessage(id);
    if (!mes || typeof mes.mes !== 'string') {
        return undefined;
    }
    return createSession(id, mes.mes, reason);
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
    let value = String(textarea.value ?? '');
    if (value === '' && typeof mes.mes === 'string' && mes.mes !== '') {
        value = mes.mes;
        warn('编辑框取到空值，退回用 mes.mes 建立快照', id);
    }
    const session = sessions.get(id) ?? createSession(id, value, '发现真实编辑框');
    session.value = value;
    session.selStart = textarea.selectionStart ?? value.length;
    session.selEnd = textarea.selectionEnd ?? value.length;
    session.fallbackSource = null;
}

function onEditRequested() {
    if (!settings().enabled) {
        return;
    }
    const id = getMessageId(this);
    if (id) {
        ensureSessionFromMessage(id, '编辑按钮触发前');
    }
}

function onReasoningEditRequested() {
    if (!settings().enabled) {
        return;
    }
    const id = getMessageId(this);
    if (!id) {
        return;
    }
    const mesBlock = $(this).closest('.mes_block');
    const session = ensureSessionFromMessage(id, '思维链编辑按钮触发前');
    if (session) {
        // messageEdit() 会先显示正文编辑按钮，再触发思维链编辑，最后才 append 正文 textarea。
        // 因此“按钮未显示且没有正文 textarea”才是真正的独立思维链编辑。
        session.reasoningOnly = !isEditSessionOpen(mesBlock) && findRealTextarea(mesBlock).length === 0;
        log('思维链编辑模式', id, session.reasoningOnly ? '独立编辑' : '随正文编辑');
    }
}

function syncSessionFromTextarea(textarea) {
    const id = getMessageId(textarea);
    const session = sessions.get(id);
    if (!session) {
        startSessionFromTextarea(textarea);
        return sessions.get(id);
    }
    session.value = String(textarea.value ?? '');
    session.selStart = textarea.selectionStart ?? session.value.length;
    session.selEnd = textarea.selectionEnd ?? session.value.length;
    session.fallbackSource = null;
    session.reasoningOnly = false;
    return session;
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
    stats.lastEvent = `保存前短桥接 @mesid=${session.id}`;
    refreshStatsUI();
    warn('正文编辑框已被重渲染拆掉，已为本次保存放入短桥接', {
        id: session.id,
        chars: session.value.length,
    });
    queueMicrotask(() => textarea.remove());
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

    const isMessageSave = $(this).hasClass('mes_edit_done');
    let session = sessions.get(id);
    const realTextarea = findRealTextarea(mesBlock);
    if (realTextarea.length > 0) {
        session = syncSessionFromTextarea(realTextarea[0]);
    } else if (!session) {
        session = ensureSessionFromMessage(id, '保存时补建快照');
        if (session && isMessageSave) {
            stats.missedSnapshots++;
            refreshStatsUI();
            warn('保存前没有捕获到编辑会话，使用当前 mes.mes 作为保守快照', id);
        } else if (session) {
            session.reasoningOnly = true;
            log('独立思维链保存时补建会话', id);
        }
    }

    // 独立思维链编辑没有正文 updateMessage()，只确认已捕获并及时结束会话。
    // 不依赖 MESSAGE_REASONING_EDITED：内容没变化时 reasoning.js 会提前 return，事件不会发出。
    if (!isMessageSave) {
        if (session?.reasoningOnly) {
            log('捕获独立思维链保存点击', id, '已交给酒馆原生保存流程');
            queueMicrotask(() => endStandaloneReasoningSession(id, '独立思维链保存点击已处理'));
        }
        return;
    }

    if (!session || realTextarea.length > 0) {
        return;
    }

    session.fallbackSource = mesBlock.find('.mes_text').text();
    installSaveBridge(mesBlock, session);
}

function onEditInput() {
    if (settings().enabled) {
        syncSessionFromTextarea(this);
    }
}

function onEditSelectionChange() {
    const session = sessions.get(getMessageId(this));
    if (!session) {
        return;
    }
    session.selStart = this.selectionStart ?? session.selStart;
    session.selEnd = this.selectionEnd ?? session.selEnd;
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
            if (found instanceof HTMLTextAreaElement) {
                startSessionFromTextarea(found);
            }
        }
    }
}

function replayPipeline(mes, rawText) {
    let text = getRegexedString(rawText, getPlacement(mes), {
        characterOverride: mes?.extra?.type === 'narrator' ? undefined : mes.name,
        isEdit: true,
    });
    if (power_user.trim_spaces) {
        text = text.trim();
    }
    const bias = substituteParams(extractMessageBias(text));
    text = substituteParams(text);
    if (bias) {
        text = removeMacros(text);
    }
    return { text, bias };
}

function getDisplayOnlyRules(placement) {
    const scripts = pickDisplayOnlyScripts(getRegexScripts({ allowedOnly: true }), placement);
    const rules = [];
    for (const script of scripts) {
        let source = script.findRegex;
        if (Number(script.substituteRegex) === substitute_find_regex.RAW) {
            source = substituteParamsExtended(source);
        }
        const regex = RegexProvider.instance.get(source);
        if (regex) {
            rules.push({ name: script.scriptName || script.id || '(未命名规则)', regex });
        }
    }
    return rules;
}

function onMessageEdited(messageId) {
    if (!settings().enabled) {
        return;
    }
    const id = String(messageId);
    const session = sessions.get(id);
    if (!session) {
        stats.missedSnapshots++;
        stats.lastEvent = `MESSAGE_EDITED 无快照 @mesid=${id}`;
        refreshStatsUI();
        warn('MESSAGE_EDITED without tracked session', id, '（无法安全核对）');
        return;
    }
    const mes = getMessage(id);
    if (!mes || typeof mes.mes !== 'string') {
        return;
    }

    const mesBlock = $(`#chat .mes[mesid="${id}"] .mes_block`);
    let fallbackSource = session.fallbackSource;
    if (fallbackSource === null && mesBlock.length > 0 && findRealTextarea(mesBlock).length === 0) {
        fallbackSource = mesBlock.find('.mes_text').text();
    }

    const { text: expectedText, bias } = replayPipeline(mes, session.value);
    const fallbackText = fallbackSource === null
        ? null
        : replayPipeline(mes, fallbackSource).text;
    const rules = getDisplayOnlyRules(getPlacement(mes));
    const verdict = analyzeSave({
        rawText: session.value,
        savedText: mes.mes,
        expectedText,
        fallbackText,
        rules,
    });

    if (verdict.status === 'ok') {
        return;
    }
    if (verdict.status === 'suspicious') {
        stats.suspicious++;
        stats.lastEvent = `保存结果异常但未自动覆盖 @mesid=${id}`;
        refreshStatsUI();
        warn('保存结果与快照不一致，但无法确认是 DOM 污染；未自动覆盖', {
            id,
            snapshotChars: session.value.length,
            savedChars: mes.mes.length,
        });
        return;
    }
    repairMessage(verdict, { id, mes, expectedText, bias, session });
}

function repairMessage(verdict, { id, mes, expectedText, bias, session }) {
    const lost = verdict.lostRules.map(rule => `${rule.name}: ${rule.expected}→${rule.after}`);
    const reason = verdict.matchesDomFallback
        ? '命中 DOM 展示文本回退指纹'
        : `仅展示规则内容丢失：${lost.join('; ')}`;

    if (!settings().autoRepair) {
        stats.lastEvent = `检测到污染但自动修复已关闭 @mesid=${id}`;
        toast(`第 ${id} 条消息的原文被展示文本污染了，自动修复已关闭。`, 'error');
        return;
    }

    mes.mes = expectedText;
    if (mes.swipe_id !== undefined && Array.isArray(mes.swipes) && mes.swipe_id in mes.swipes) {
        mes.swipes[mes.swipe_id] = expectedText;
    }
    mes.extra ??= {};
    if (mes.is_system || mes.is_user || mes.extra?.type === system_message_types.NARRATOR) {
        mes.extra.bias = bias ?? null;
    } else {
        mes.extra.bias = null;
    }

    stats.repairs++;
    stats.lastEvent = `已修复 @mesid=${id}（${reason}）`;
    refreshStatsUI();
    warn('修复了被展示文本污染的原文', {
        id,
        reason,
        lostRules: verdict.lostRules,
        restoredChars: expectedText.length,
        snapshotChars: session.value.length,
    });
    toast(`第 ${id} 条消息的原文刚被展示文本覆盖，已从编辑快照恢复。`, 'success');
}

function onMessageUpdated(messageId) {
    const id = String(messageId);
    const session = sessions.get(id);
    if (!session) {
        return;
    }
    const mesBlock = $(`#chat .mes[mesid="${id}"] .mes_block`);
    // 独立思维链编辑时正文按钮本来就是隐藏的，不能拿正文按钮状态判定会话结束。
    if (session.reasoningOnly && mesBlock.find('.reasoning_edit_textarea').length > 0) {
        return;
    }
    if (mesBlock.length === 0 || !isEditSessionOpen(mesBlock)) {
        sessions.delete(id);
        log('session end', id, 'MESSAGE_UPDATED');
    }
}

function endStandaloneReasoningSession(id, reason) {
    if (sessions.get(id)?.reasoningOnly) {
        sessions.delete(id);
        log('session end', id, reason);
    }
}

function onReasoningEdited(messageId) {
    log('MESSAGE_REASONING_EDITED 开始派发', String(messageId), '后续监听器可能继续修改并保存聊天');
}

function onReasoningCancelClick() {
    const id = getMessageId(this);
    if (id && sessions.get(id)?.reasoningOnly) {
        log('捕获独立思维链取消', id);
        queueMicrotask(() => endStandaloneReasoningSession(id, '独立思维链取消'));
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
            <small>防止酒馆把正则和 Markdown 处理后的展示文本写回消息原文。</small>
            <label class="checkbox_label" for="meg_enabled">
                <input id="meg_enabled" type="checkbox"><span>启用</span>
            </label>
            <label class="checkbox_label" for="meg_repair">
                <input id="meg_repair" type="checkbox"><span>自动修复被污染的原文</span>
            </label>
            <label class="checkbox_label" for="meg_notify">
                <input id="meg_notify" type="checkbox"><span>出手时弹提示</span>
            </label>
            <hr>
            <div class="mes_edit_guard_stats">
                <div>保存前短桥接：<span id="meg_stat_bridges">0</span> 次</div>
                <div>修复原文：<span id="meg_stat_repairs">0</span> 次</div>
                <div>可疑未处理：<span id="meg_stat_suspicious">0</span> 次</div>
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
    $('#meg_stat_repairs').text(stats.repairs);
    $('#meg_stat_suspicious').text(stats.suspicious);
    $('#meg_stat_missed').text(stats.missedSnapshots);
    $('#meg_stat_last').text(stats.lastEvent || '（无）');
}

function runSelfTest() {
    const lines = [];
    let pass = 0;
    let fail = 0;
    const check = (name, ok, detail = '') => {
        ok ? pass++ : fail++;
        lines.push(`${ok ? '✅' : '❌'} ${name}${detail ? ` —— ${detail}` : ''}`);
    };

    const tagRule = [{ name: '测试规则 <t>', regex: /<t>[\s\S]*?<\/t>/g }];
    const raw = '正文一\n<t>隐藏内容</t>\n正文二';
    const poisoned = '正文一\n\n正文二';

    const v1 = analyzeSave({ rawText: raw, savedText: poisoned, expectedText: raw, rules: tagRule });
    check('识别仅展示规则污染', v1.status === 'poisoned' && v1.shouldRepair, `status=${v1.status}`);

    const v2 = analyzeSave({ rawText: raw, savedText: raw, expectedText: raw, rules: tagRule });
    check('正常保存不误报', v2.status === 'ok' && !v2.shouldRepair, `status=${v2.status}`);

    const v3 = analyzeSave({
        rawText: '**粗体**\n\n第二段',
        savedText: '粗体第二段',
        expectedText: '**粗体**\n\n第二段',
        fallbackText: '粗体第二段',
        rules: [],
    });
    check('识别 Markdown/空行被 DOM 拍平', v3.status === 'poisoned' && v3.matchesDomFallback, `status=${v3.status}`);

    const v4 = analyzeSave({ rawText: raw, savedText: '未知改写', expectedText: raw, fallbackText: poisoned, rules: [] });
    check('无法归因的改写不自动覆盖', v4.status === 'suspicious' && !v4.shouldRepair, `status=${v4.status}`);

    reportSelfTestEnv(lines);
    const header = fail === 0 ? `自检通过 (${pass}/${pass + fail})` : `自检失败 ${fail} 项`;
    console.log(`[MesEditGuard] ${header}\n${lines.join('\n')}`);
    toast(`${header}，详情见控制台。`, fail === 0 ? 'success' : 'error');
}

function reportSelfTestEnv(lines) {
    const hooked = eventSource.events?.[event_types.MESSAGE_EDITED]?.includes(onMessageEdited);
    lines.push(`${hooked ? '✅' : '⚠️'} MESSAGE_EDITED 监听${hooked ? '已就位' : '未找到（兜底可能没生效）'}`);
    const index = eventSource.events?.[event_types.MESSAGE_EDITED]?.indexOf(onMessageEdited);
    if (typeof index === 'number' && index >= 0) {
        lines.push(`${index === 0 ? '✅' : '⚠️'} 监听顺序 index=${index}${index === 0 ? '（最先）' : '（不是第一个）'}`);
    }

    const rulesAI = getDisplayOnlyRules(regex_placement.AI_OUTPUT);
    lines.push(`ℹ️ AI 输出位置的「仅格式显示」规则：${rulesAI.length} 条${rulesAI.length ? ` → ${rulesAI.map(rule => rule.name).join(', ')}` : ''}`);
    lines.push(`ℹ️ 活跃编辑会话：${sessions.size}，短桥接残留：${document.querySelectorAll(`textarea.${BRIDGE_CLASS}`).length}`);
    lines.push(`ℹ️ 旧版哨兵残留：${document.querySelectorAll(LEGACY_CLASSES).length}（应为 0）`);
}

function bindSettingsUI() {
    $('#extensions_settings2').append(SETTINGS_HTML);
    const current = settings();
    $('#meg_enabled').prop('checked', current.enabled);
    $('#meg_repair').prop('checked', current.autoRepair);
    $('#meg_notify').prop('checked', current.notify);

    const bind = (selector, key) => $(selector).on('change', function () {
        settings()[key] = !!this.checked;
        saveSettingsDebounced();
        if (key === 'enabled' && !this.checked) {
            resetAllSessions('用户关闭插件');
        }
    });
    bind('#meg_enabled', 'enabled');
    bind('#meg_repair', 'autoRepair');
    bind('#meg_notify', 'notify');

    $('#meg_selftest').on('click', () => {
        runSelfTest();
        refreshStatsUI();
    });
    $('#meg_reset_stats').on('click', () => {
        stats.bridges = 0;
        stats.repairs = 0;
        stats.suspicious = 0;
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
    $(chatEl).on('click', '.mes_edit', onEditRequested);
    $(chatEl).on('click', '.mes_reasoning_edit', onReasoningEditRequested);
    $(chatEl).on('click', '.mes_edit_done, .mes_reasoning_edit_done', onSaveClick);
    $(chatEl).on('click', '.mes_reasoning_edit_cancel', onReasoningCancelClick);
    $(document).on('input', `textarea#${EDIT_TEXTAREA_ID}`, onEditInput);
    $(document).on('keyup mouseup select', `textarea#${EDIT_TEXTAREA_ID}`, onEditSelectionChange);

    new MutationObserver(onChatMutation).observe(chatEl, { childList: true, subtree: true });

    eventSource.makeFirst(event_types.MESSAGE_EDITED, onMessageEdited);
    eventSource.on(event_types.MESSAGE_UPDATED, onMessageUpdated);
    eventSource.makeFirst(event_types.MESSAGE_REASONING_EDITED, onReasoningEdited);
    eventSource.on(event_types.CHAT_CHANGED, () => resetAllSessions('切换聊天'));
    eventSource.on(event_types.MESSAGE_DELETED, () => resetAllSessions('删除消息'));
    eventSource.on(event_types.MESSAGE_SWIPED, () => resetAllSessions('切换 swipe'));

    bindSettingsUI();
    log('已启动。短桥接 + 持久快照防护就位。');
});
