/**
 * 纯逻辑核心：不引用任何 SillyTavern 模块、不触碰 DOM。
 * 目的是可以直接用 node 跑测试，见 test/selftest.mjs。
 */

/**
 * Capture input from a real editor. Empty input is a valid draft.
 * @param {object} message
 * @param {string} value
 * @returns {{message: object, sourceText: string, swipeId: number|undefined, value: string}|undefined}
 */
export function captureDraft(message, value) {
    if (!message || typeof message.mes !== 'string' || typeof value !== 'string') return undefined;
    return { message, sourceText: message.mes, swipeId: message.swipe_id, value };
}

/**
 * Restore only an unsaved draft whose underlying message is unchanged.
 * @param {ReturnType<typeof captureDraft>} session
 * @param {object} message
 * @returns {boolean}
 */
export function canRestoreDraft(session, message) {
    return !!session
        && session.message === message
        && session.swipeId === message?.swipe_id
        && typeof session.value === 'string'
        && session.sourceText === message.mes
        && session.value !== message.mes;
}
