/**
 * 纯逻辑核心：不引用任何 SillyTavern 模块、不触碰 DOM。
 * 目的是可以直接用 node 跑测试，见 test/selftest.mjs。
 */

/**
 * 数一个正则在字符串里匹配了几次。
 * 对 global/sticky 正则会先把 lastIndex 归零，并防止零长匹配造成死循环。
 * @param {RegExp} regex
 * @param {string} text
 * @returns {number}
 */
export function countMatches(regex, text) {
    if (!(regex instanceof RegExp) || typeof text !== 'string' || text.length === 0) {
        return 0;
    }
    if (!regex.global && !regex.sticky) {
        return regex.test(text) ? 1 : 0;
    }
    regex.lastIndex = 0;
    let count = 0;
    let match;
    while ((match = regex.exec(text)) !== null) {
        count++;
        if (match.index === regex.lastIndex) {
            regex.lastIndex++;
        }
        if (count > 10000) {
            break;
        }
    }
    regex.lastIndex = 0;
    return count;
}

/**
 * 从正则脚本列表里挑出“只影响显示”的规则。
 * 这些规则的效果本来只应该出现在 .mes_text 里，绝不该写回 mes.mes。
 * 注意 getRegexScripts() 不过滤 disabled，必须自己滤。
 * @param {Array<object>} scripts
 * @param {number} placement
 * @returns {Array<object>}
 */
export function pickDisplayOnlyScripts(scripts, placement) {
    if (!Array.isArray(scripts)) {
        return [];
    }
    return scripts.filter(script => script
        && !script.disabled
        && script.markdownOnly === true
        && Array.isArray(script.placement)
        && script.placement.includes(placement)
        && typeof script.findRegex === 'string'
        && script.findRegex.length > 0);
}

/**
 * 判断这次保存是不是把“仅展示”的结果写回了原文。
 *
 * 判据（必须三者同时成立才算丢失，所以几乎不可能误判）：
 *   before > 0   —— 用户编辑框里的原文确实有这段内容；
 *   expected > 0 —— 走正常管线（不跑 markdownOnly 规则）保存后它本该还在；
 *   after < expected —— 实际写进 mes.mes 的文本里它少了。
 *
 * @param {object} params
 * @param {string} params.rawText 编辑框里的原始文本（快照）
 * @param {string} params.savedText 酒馆实际写进 mes.mes 的文本
 * @param {string} params.expectedText 用 rawText 重放正常管线得到的文本
 * @param {Array<{name: string, regex: RegExp}>} params.rules 仅展示规则
 * @param {string|null} [params.fallbackText] 用 DOM 展示文本重放保存管线后的结果
 * @returns {{status: 'ok'|'poisoned'|'suspicious', shouldRepair: boolean, lostRules: Array<object>, matchesDomFallback: boolean}}
 */
export function analyzeSave({ rawText, savedText, expectedText, fallbackText = null, rules }) {
    const lostRules = [];
    for (const rule of (Array.isArray(rules) ? rules : [])) {
        if (!rule || !(rule.regex instanceof RegExp)) {
            continue;
        }
        const before = countMatches(rule.regex, rawText);
        if (before === 0) {
            continue;
        }
        const expected = countMatches(rule.regex, expectedText);
        if (expected === 0) {
            continue;
        }
        const after = countMatches(rule.regex, savedText);
        if (after < expected) {
            lostRules.push({ name: rule.name, before, expected, after });
        }
    }

    if (savedText === expectedText) {
        return { status: 'ok', shouldRepair: false, lostRules: [], matchesDomFallback: false };
    }

    // updateMessage() 的毒分支会把 .mes_text.text() 当输入，再跑一遍正常保存管线。
    // 实际保存值与这个结果完全一致时，即使没有 markdownOnly 规则，也能识别
    // markdown / 空行被 DOM 文本拍平的污染。
    const matchesDomFallback = typeof fallbackText === 'string'
        && fallbackText !== expectedText
        && savedText === fallbackText;

    if (matchesDomFallback || lostRules.length > 0) {
        return { status: 'poisoned', shouldRepair: true, lostRules, matchesDomFallback };
    }

    // 保存值与正确结果、DOM 回退结果都不同。可能有随机宏或别的扩展改写，
    // 没有足够证据时只报告，不自动覆盖用户数据。
    return { status: 'suspicious', shouldRepair: false, lostRules, matchesDomFallback };
}
