/**
 * 纯逻辑测试，不需要酒馆、不需要浏览器：
 *   node test/selftest.mjs
 */
import assert from 'node:assert/strict';
import { analyzeSave, countMatches, pickDisplayOnlyScripts } from '../core.js';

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

/* ---------- countMatches ---------- */

it('countMatches：global 正则数全部命中', () => {
    assert.equal(countMatches(/<t>[\s\S]*?<\/t>/g, 'a<t>1</t>b<t>2</t>'), 2);
});

it('countMatches：非 global 正则最多算 1', () => {
    assert.equal(countMatches(/<t>/, '<t><t><t>'), 1);
});

it('countMatches：零长匹配不死循环', () => {
    assert.equal(countMatches(/(?:)/g, 'abc'), 4);
});

it('countMatches：重复调用结果稳定（lastIndex 被重置）', () => {
    const re = /<t>/g;
    assert.equal(countMatches(re, '<t><t>'), 2);
    assert.equal(countMatches(re, '<t><t>'), 2);
});

it('countMatches：空串 / 非字符串返回 0', () => {
    assert.equal(countMatches(/a/g, ''), 0);
    assert.equal(countMatches(/a/g, null), 0);
    assert.equal(countMatches('not a regex', 'aaa'), 0);
});

/* ---------- pickDisplayOnlyScripts ---------- */

const horaeLike = [
    { scriptName: 'horae_hide', markdownOnly: true, promptOnly: true, placement: [2], findRegex: '/<horae>[\\s\\S]*?<\\/horae>/g', disabled: false },
    { scriptName: 'horae_think', markdownOnly: false, promptOnly: false, placement: [2], findRegex: '/<think>/g', disabled: false },
    { scriptName: 'disabled_one', markdownOnly: true, promptOnly: true, placement: [2], findRegex: '/x/g', disabled: true },
    { scriptName: 'prompt_only', markdownOnly: false, promptOnly: true, placement: [2], findRegex: '/y/g', disabled: false },
    { scriptName: 'user_input_only', markdownOnly: true, promptOnly: false, placement: [1], findRegex: '/z/g', disabled: false },
    { scriptName: 'no_regex', markdownOnly: true, promptOnly: true, placement: [2], findRegex: '', disabled: false },
];

it('pickDisplayOnlyScripts：只挑 markdownOnly 且位置匹配且未禁用的', () => {
    const picked = pickDisplayOnlyScripts(horaeLike, 2).map(s => s.scriptName);
    assert.deepEqual(picked, ['horae_hide']);
});

it('pickDisplayOnlyScripts：USER_INPUT 位置挑到对应规则', () => {
    const picked = pickDisplayOnlyScripts(horaeLike, 1).map(s => s.scriptName);
    assert.deepEqual(picked, ['user_input_only']);
});

it('pickDisplayOnlyScripts：输入不是数组时返回空', () => {
    assert.deepEqual(pickDisplayOnlyScripts(undefined, 2), []);
});

/* ---------- analyzeSave ---------- */

const rules = [{ name: '<horae>', regex: /<horae>[\s\S]*?<\/horae>/g }];
const RAW = '开场白。\n<horae>{"time":"子时"}</horae>\n正文继续。';
// 被 .mes_text 污染后的样子：标签块整段没了，markdown 也被拍平
const POISONED = '开场白。\n\n正文继续。';

it('analyzeSave：仅展示规则内容丢失 → poisoned 且应修复', () => {
    const v = analyzeSave({ rawText: RAW, savedText: POISONED, expectedText: RAW, rules });
    assert.equal(v.status, 'poisoned');
    assert.equal(v.shouldRepair, true);
    assert.equal(v.lostRules.length, 1);
    assert.deepEqual(
        { before: v.lostRules[0].before, expected: v.lostRules[0].expected, after: v.lostRules[0].after },
        { before: 1, expected: 1, after: 0 },
    );
});

it('analyzeSave：正常保存 → ok，不动手', () => {
    const v = analyzeSave({ rawText: RAW, savedText: RAW, expectedText: RAW, rules });
    assert.equal(v.status, 'ok');
    assert.equal(v.shouldRepair, false);
});

it('analyzeSave：用户自己删掉了标签 → ok（快照里也没有，不该复活）', () => {
    const edited = '开场白。\n正文继续。';
    const v = analyzeSave({ rawText: edited, savedText: edited, expectedText: edited, rules });
    assert.equal(v.status, 'ok');
});

it('analyzeSave：DOM 回退指纹一致时，即使没有规则也能识别 markdown 污染', () => {
    const raw = '**粗体**\n\n第二段';
    const flattened = '粗体第二段';
    const v = analyzeSave({
        rawText: raw,
        savedText: flattened,
        expectedText: raw,
        fallbackText: flattened,
        rules: [],
    });
    assert.equal(v.status, 'poisoned');
    assert.equal(v.shouldRepair, true);
    assert.equal(v.matchesDomFallback, true);
});

it('analyzeSave：无法归因的不同结果 → suspicious，只报告', () => {
    const v = analyzeSave({ rawText: RAW, savedText: '别的扩展改写', expectedText: RAW, fallbackText: POISONED, rules: [] });
    assert.equal(v.status, 'suspicious');
    assert.equal(v.shouldRepair, false);
});

it('analyzeSave：两块里只丢了一块也算丢（after < expected）', () => {
    const raw2 = '<horae>a</horae>中间<horae>b</horae>';
    const saved2 = '<horae>a</horae>中间';
    const v = analyzeSave({ rawText: raw2, savedText: saved2, expectedText: raw2, rules });
    assert.equal(v.status, 'poisoned');
    assert.deepEqual(
        { expected: v.lostRules[0].expected, after: v.lostRules[0].after },
        { expected: 2, after: 1 },
    );
});

it('analyzeSave：规则本来就该在正常管线里删掉的内容 → ok（expected 为 0，不插手）', () => {
    // 模拟一条既 markdownOnly 又会被别的规则在正常管线里处理掉的内容：
    // expectedText 里已经没有了，说明「正常保存后它本来就不该在」，不算丢失。
    const v = analyzeSave({ rawText: RAW, savedText: POISONED, expectedText: POISONED, rules });
    assert.equal(v.status, 'ok');
});

it('analyzeSave：幂等删除型规则也能判出来（这正是 diff 法失效的场景）', () => {
    // 规则把 <horae>...</horae> 删掉，跑在自己输出上结果不变（幂等）。
    // 所以不能靠「再跑一遍看变不变」判断，只能靠快照比对 —— 这里验证靠快照确实能判出来。
    const del = text => text.replace(/<horae>[\s\S]*?<\/horae>\n?/g, '');
    assert.equal(del(del(RAW)), del(RAW), '前提：该规则是幂等的');
    const v = analyzeSave({ rawText: RAW, savedText: del(RAW), expectedText: RAW, rules });
    assert.equal(v.status, 'poisoned');
});

console.log(`\n${pass} 项通过${process.exitCode ? '，有失败项' : '，全部通过'}`);
