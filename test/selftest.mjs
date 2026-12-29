/**
 * 纯逻辑测试，不需要酒馆、不需要浏览器：
 *   node test/selftest.mjs
 */
import assert from 'node:assert/strict';
import { captureDraft, canRestoreDraft } from '../core.js';

let pass = 0;
function it(name, fn) {
    try {
        fn();
        pass++;
        console.log(`✅ ${name}`);
    } catch (err) {
        console.error(`❌ ${name}\n   ${err.message}`);
        process.exitCode = 1;
    }
}

it('真实草稿保留消息引用、原文和当前 swipe', () => {
    const message = { mes: 'original', swipe_id: 0 };
    const draft = captureDraft(message, 'edited');
    assert.equal(draft.message, message);
    assert.equal(draft.sourceText, 'original');
    assert.equal(draft.swipeId, 0);
    assert.equal(draft.value, 'edited');
    assert.equal(canRestoreDraft(draft, message), true);
});

it('空草稿属于有效的主动清空', () => {
    const message = { mes: 'original' };
    assert.equal(canRestoreDraft(captureDraft(message, ''), message), true);
});

it('未编辑和已经自动保存的内容均不恢复', () => {
    const message = { mes: 'original' };
    assert.equal(canRestoreDraft(captureDraft(message, 'original'), message), false);
    const draft = captureDraft(message, 'edited');
    message.mes = 'edited';
    assert.equal(canRestoreDraft(draft, message), false);
});

it('第三方改写底层原文后不覆盖', () => {
    const message = { mes: 'original' };
    const draft = captureDraft(message, 'edited');
    message.mes = 'external edit';
    assert.equal(canRestoreDraft(draft, message), false);
});

it('相同文本的新消息对象不能复用旧草稿', () => {
    const message = { mes: 'original' };
    const draft = captureDraft(message, 'edited');
    assert.equal(canRestoreDraft(draft, { mes: 'original' }), false);
    assert.equal(canRestoreDraft(draft, undefined), false);
});

it('swipe 变化后不复用同一消息的草稿', () => {
    const message = { mes: 'original', swipe_id: 0 };
    const draft = captureDraft(message, 'edited');
    message.swipe_id = 1;
    assert.equal(canRestoreDraft(draft, message), false);
});

it('无真实草稿时不从展示文本猜测', () => {
    const message = { mes: 'original' };
    assert.equal(canRestoreDraft(undefined, message), false);
    assert.equal(captureDraft(message, undefined), undefined);
    assert.equal(captureDraft(undefined, 'edited'), undefined);
});

it('Markdown、隐藏标签、连续空行保持逐字一致', () => {
    const value = '**正文**\n\n\n<hidden>keep</hidden>';
    const message = { mes: 'original' };
    assert.equal(captureDraft(message, value).value, value);
});

console.log(`\n${pass} 项通过${process.exitCode ? '，有失败项' : '，全部通过'}`);
