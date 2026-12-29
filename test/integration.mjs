import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { captureDraft, canRestoreDraft } from '../core.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stRoot = path.resolve(process.argv[2] || path.join(root, '../SillyTavern-1.20.2'));
const stCode = fs.readFileSync(path.join(stRoot, 'public/script.js'), 'utf8');
const emitterCode = fs.readFileSync(path.join(stRoot, 'public/lib/eventemitter.js'), 'utf8');
const newline = String.fromCharCode(10);
const pluginCode = stripImports(fs.readFileSync(path.join(root, 'index.js'), 'utf8'));

function stripImports(source) {
    let importing = false;
    return source.split(newline).filter(line => {
        if (line.startsWith('import ')) importing = true;
        const skip = importing;
        if (importing && line.includes(';')) importing = false;
        return !skip;
    }).join(newline);
}

function nativeFunction(name) {
    const lines = stCode.split(newline);
    const prefixes = ['function ', 'async function ', 'export function ', 'export async function '];
    const start = lines.findIndex(line => prefixes.some(prefix => line.startsWith(prefix + name + '(')));
    assert.ok(start >= 0, 'missing native function ' + name);
    let end = start + 1;
    while (end < lines.length && !prefixes.some(prefix => lines[end].startsWith(prefix))) end++;
    return lines.slice(start, end).join(newline).replace('export ', '');
}
// Minimal DOM boundary for executing the unmodified save functions offline.
class Element {
    constructor(tag = 'div', classes = '', parent = null) {
        this.tagName = tag;
        this.className = classes;
        this.style = {};
        this.attributes = {};
        this.children = [];
        this.parent = null;
        this.value = '';
        this.id = '';
        this.isConnected = true;
        if (parent) parent.appendChild(this);
    }
    appendChild(child) { child.parent = this; child.isConnected = true; this.children.push(child); }
    setAttribute(name, value) { this.attributes[name] = value; }
    remove() {
        if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this);
        this.parent = null;
        this.isConnected = false;
    }
}

function matches(node, selector) {
    const id = selector.match(/#([A-Za-z0-9_-]+)/)?.[1];
    const cls = selector.match(/\.([A-Za-z0-9_-]+)/)?.[1];
    const mesid = selector.match(/\[mesid="([0-9]+)"\]/)?.[1];
    const tag = selector.match(/^[a-z]+/)?.[0];
    return (!id || node.id === id)
        && (!cls || node.className.split(' ').includes(cls))
        && (!mesid || node.attributes.mesid === mesid)
        && (!tag || node.tagName === tag)
        && (!selector.includes(':visible') || node.style.display !== 'none');
}

function descendants(node) { return node.children.flatMap(c => [c, ...descendants(c)]); }

async function harness() {
    const chatEl = new Element(); chatEl.id = 'chat';
    const row = new Element('div', 'mes', chatEl); row.attributes.mesid = '0';
    const block = new Element('div', 'mes_block', row);
    const text = new Element('div', 'mes_text', block);
    const buttons = new Element('div', 'mes_edit_buttons', block);
    const saveButton = new Element('div', 'mes_edit_done', buttons);
    const cancelButton = new Element('div', 'mes_edit_cancel', buttons);
    new Element('div', 'mes_buttons', block);
    new Element('div', 'mes_bias', block);
    const editor = new Element('textarea', 'edit_textarea', text); editor.id = 'curEditTextarea';
    const original = '<hidden>keep</hidden>\n\n**original**';
    editor.value = original;
    const message = { mes: original, name: 'Assistant', is_user: false, extra: {}, swipe_id: 0, swipes: [original] };
    const handlers = [];
    let initialize;

    class Collection extends Array {
        closest(selector) {
            let node = this[0];
            while (node && !matches(node, selector)) node = node.parent;
            return wrap(node ? [node] : []);
        }
        find(selector) { return wrap(this.flatMap(n => descendants(n).filter(c => matches(c, selector)))); }
        children(selector) { return wrap(this.flatMap(n => n.children.filter(c => matches(c, selector)))); }
        filter(selector) { return wrap(Array.prototype.filter.call(this, n => matches(n, selector))); }
        attr(name) { return this[0]?.attributes[name]; }
        val(value) { if (arguments.length === 0) return this[0]?.value; for (const n of this) n.value = value; return this; }
        is(selector) { return this.some(n => matches(n, selector)); }
        empty() { for (const n of this) for (const c of [...n.children]) c.remove(); return this; }
        html(value) { this.empty(); return this.append(value); }
        append(value) { if (value instanceof Element) this[0]?.appendChild(value); return this; }
        css(key, value) { for (const n of this) n.style[key] = value; return this; }
        remove() { for (const n of this) n.remove(); return this; }
        text() { return this; }
        prop() { return this; }
        trigger() { return this; }
        on(event, selector, fn) { handlers.push({ target: this[0], event, selector, fn: fn ?? selector }); return this; }
    }
    function wrap(nodes) { const c = new Collection(); c.push(...nodes); return c; }
    const document = { getElementById: id => id === 'chat' ? chatEl : null, createElement: tag => new Element(tag) };
    function $(value) {
        if (typeof value === 'function') { initialize = value; return; }
        if (value instanceof Collection) return value;
        if (typeof value !== 'string') return wrap(value ? [value] : []);
        if (value.startsWith('#chat .mes[')) return wrap([block]);
        return wrap(value.split(',').flatMap(s => [chatEl, ...descendants(chatEl)].filter(n => matches(n, s.trim()))));
    }
    const state = { saves: 0, regexCalls: 0, regex: value => value, notices: [] };
    const context = {
        $, jQuery: $, document, HTMLElement: Element, HTMLTextAreaElement: Element,
        queueMicrotask, structuredClone, captureDraft, canRestoreDraft,
        chat: [message], chat_metadata: {}, chatElement: $(chatEl),
        this_edit_mes_id: 0, this_edit_mes_chname: 'Assistant',
        extension_settings: {}, saveSettingsDebounced() {},
        MutationObserver: class { observe() {} },
        localStorage: { getItem() { return null; } },
        console: { debug() {}, trace() {}, log() {}, warn() {}, error(...args) { throw new Error(args.join(' ')); } },
        toastr: { success: (...args) => state.notices.push(args) },
        event_types: { MESSAGE_EDITED: 'message_edited', MESSAGE_UPDATED: 'message_updated', CHAT_CHANGED: 'chat_changed', MESSAGE_DELETED: 'message_deleted', MESSAGE_SWIPED: 'message_swiped' },
        power_user: { trim_spaces: false }, regex_placement: { USER_INPUT: 1, AI_OUTPUT: 2, SLASH_COMMAND: 3 },
        system_message_types: { NARRATOR: 'narrator' },
        getRegexedString(value) { state.regexCalls++; return state.regex(value); },
        substituteParams: value => value, extractMessageBias: () => '', removeMacros: value => value,
        ensureSwipes() {}, messageFormatting: value => value,
        updateReasoningUI() {}, appendMediaToMessage() {}, addCopyToCodeBlocks() {}, showSwipeButtons() {},
        async saveChatConditional() { state.saves++; },
    };
    vm.createContext(context);
    vm.runInContext(emitterCode.replace('export { EventEmitter }', ''), context);
    context.eventSource = vm.runInContext('new EventEmitter()', context);
    for (const name of ['updateMessage', 'updateMessageBlock', 'messageEditCancel', 'messageEditDone']) vm.runInContext(nativeFunction(name), context);
    vm.runInContext(pluginCode + '\nglobalThis.guard = { onEditInput, onChatMutation, onSaveClick, resetAllSessions, sessions, stats, runSelfTest };', context);
    await initialize();
    function click(button) {
        for (const h of handlers) if (h.target === chatEl && h.event === 'click' && typeof h.selector === 'string' && matches(button, h.selector)) h.fn.call(button);
    }
    return { context, state, message, editor, original, block, buttons, handlers,
        type(value) { editor.value = value; context.guard.onEditInput.call(editor); },
        redraw() { context.updateMessageBlock(0, message); },
        async save(guard = true) { if (guard) click(saveButton); await context.messageEditDone($(saveButton)); },
        async cancel() { click(cancelButton); await context.messageEditCancel(0); },
        bridgeCount() { return descendants(chatEl).filter(n => n.className.includes('mes_edit_guard_bridge')).length; },
    };
}

const edited = '<hidden>keep</hidden>\n\n**edited**\n\n\n_tail_';
let passed = 0;
async function check(name, fn) { await fn(); passed++; console.log(`✅ ${name}`); }

await check('官方单独处理拆框会保住原文，但未保存草稿丢失', async () => {
    const h = await harness(); h.type(edited); h.redraw(); await h.save(false);
    assert.equal(h.message.mes, h.original); assert.equal(h.state.saves, 0);
    assert.equal(h.context.this_edit_mes_id, undefined);
});

for (const value of [edited, '**主动删除标签**', '']) {
    await check(`拆框后原生保存恢复草稿，长度 ${value.length}`, async () => {
        const h = await harness(); h.type(value); h.redraw(); await h.save();
        assert.equal(h.message.mes, value); assert.equal(h.message.swipes[0], value);
        assert.equal(h.state.saves, 1); assert.equal(h.state.regexCalls, 1);
        assert.equal(h.bridgeCount(), 0); assert.equal(h.context.guard.sessions.size, 0);
    });
}

await check('真实编辑框仍在时正常保存，守卫不桥接', async () => {
    const h = await harness(); h.type(edited); await h.save();
    assert.equal(h.message.mes, edited); assert.equal(h.context.guard.stats.bridges, 0);
});

await check('正常保存正则由本体执行一次', async () => {
    const h = await harness(); h.type(edited); h.redraw(); h.state.regex = value => value.replace('edited', 'processed');
    await h.save(); assert.equal(h.message.mes, edited.replace('edited', 'processed')); assert.equal(h.state.regexCalls, 1);
});

await check('保存事件中其他扩展的合法改写保留', async () => {
    const h = await harness(); h.type(edited); h.redraw();
    h.context.eventSource.on('message_edited', () => { h.message.mes += ' external'; });
    await h.save(); assert.equal(h.message.mes, edited + ' external');
    assert.equal(h.context.eventSource.events.message_edited.length, 1);
});

await check('未修改、已自动保存、无快照均不恢复', async () => {
    for (const mode of ['unchanged', 'autosaved', 'missing']) {
        const h = await harness();
        if (mode !== 'missing') h.type(mode === 'unchanged' ? h.original : edited);
        if (mode === 'autosaved') { h.message.mes = edited; h.message.swipes[0] = edited; }
        const expected = h.message.mes; h.redraw(); await h.save();
        assert.equal(h.message.mes, expected); assert.equal(h.context.guard.stats.bridges, 0);
    }
});

await check('底层改写或替换消息后不回填旧草稿', async () => {
    for (const mode of ['changed', 'replaced', 'swiped']) {
        const h = await harness(); h.type(edited); h.redraw();
        if (mode === 'changed') h.message.mes = 'external';
        if (mode === 'replaced') h.context.chat[0] = { ...h.message };
        if (mode === 'swiped') h.message.swipe_id = 1;
        const expected = h.context.chat[0].mes; await h.save();
        assert.equal(h.context.chat[0].mes, expected); assert.equal(h.context.guard.stats.bridges, 0);
    }
});

await check('取消、切聊天、删消息和换 swipe 均清理草稿', async () => {
    const h = await harness(); h.type(edited); await h.cancel();
    assert.equal(h.context.guard.sessions.size, 0); assert.equal(h.message.mes, h.original);
    for (const event of ['chat_changed', 'message_deleted', 'message_swiped']) {
        const next = await harness(); next.type(edited); await next.context.eventSource.emit(event);
        assert.equal(next.context.guard.sessions.size, 0);
    }
});

await check('移除后的旧编辑框不能被延迟的观察回调重新捕获', async () => {
    const h = await harness(); h.type(edited); h.redraw();
    h.editor.value = 'stale detached value';
    h.context.guard.onChatMutation([{ addedNodes: [h.editor] }]);
    await h.save();
    assert.equal(h.message.mes, edited);
});

await check('原生保存未执行时临时输入框也在微任务后移除', async () => {
    const h = await harness(); h.type(edited); h.redraw();
    h.context.guard.onSaveClick.call(h.block.children.find(n => n.className === 'mes_edit_buttons').children[0]);
    assert.equal(h.bridgeCount(), 1);
    await Promise.resolve();
    assert.equal(h.bridgeCount(), 0);
    assert.equal(h.message.mes, h.original);
});

await check('禁用插件和独立思维链编辑没有恢复副作用', async () => {
    const h = await harness(); h.type(edited); h.redraw(); h.context.extension_settings.mes_edit_guard.enabled = false; await h.save();
    assert.equal(h.message.mes, h.original); assert.equal(h.context.guard.stats.bridges, 0);
    assert.ok(!h.handlers.some(x => typeof x.selector === 'string' && x.selector.includes('reasoning')));
});

console.log(`\n${passed} 组离线集成检查通过。DOM 和存盘边界为替身，保存及重画函数使用 ${path.basename(stRoot)} 实际源码。`);
