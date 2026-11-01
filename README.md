# 消息编辑守卫 / Message Edit Guard

修复 SillyTavern 1.19.0 的消息编辑污染：保存时如果正文 textarea 已被重渲染拆掉，`updateMessage()` 会退回读取 `.mes_text.text()`，把已经经过「仅格式显示」正则和 Markdown 渲染的展示文本写回 `mes.mes`。隐藏标签、Markdown 标记和空行会在这一步永久丢失。

## 已确认的稳定触发路径

编辑一条同时有正文和思维链的消息，修改思维链后点思维链的 ✓：

1. `scripts/reasoning.js:1321` 调用 `updateMessageBlock()`，重画 `.mes_text` 并拆掉正文 textarea；
2. `reasoning.js:1324` 再触发正文 `.mes_edit_done`；
3. `script.js:8141-8142` 找不到 textarea，改读展示文本；
4. `script.js:8178` 把展示文本写入 `mes.mes`。

第一次保存后界面看起来往往正常，因为界面本来显示的就是处理后文本；第二次进入编辑时，才会看到原文已经被拍平。

## 1.2.5 的防护方式

旧版的常驻“哨兵 textarea”已删除。它复用了全局 `.edit_textarea` 类，会干扰酒馆用 `$('.edit_textarea').length` 判断编辑状态，从而出现编辑框关不掉、点正文无法再次编辑、切换聊天受阻。

新版使用两层防护：

1. **短桥接**：编辑期间只在内存保存正文快照。当 `.mes_edit_done` 真正触发且正文 textarea 已消失时，临时放入一个隐藏的 `.edit_textarea`，只供当前同步调用的 `updateMessage()` 读取；事件栈结束后的第一个微任务立即删除。
2. **保存兜底**：`MESSAGE_EDITED` 监听排在最前面。快照一直保留到 `MESSAGE_UPDATED`，不会因 DOM 重画提前结束。若保存值命中 DOM 展示文本回退指纹，或「仅格式显示」规则本应保留的内容减少，就在 Horae 等后续监听前恢复 `mes.mes` 和当前 swipe。

此外，独立点击思维链铅笔时会建立“仅思维链”会话，并在保存或取消按钮触发后立即结束，不再误报正文快照漏捕。正文编辑状态按按钮的实际可见性判断，避免把 CSS 隐藏按钮误判为“正文也在编辑”。用于定位酒馆本体完整性错误的临时聊天保存追踪已经移除；扩展不包装 `globalThis.fetch`，也不读取聊天文件头。

守卫不接管或重放聊天文件切换。独立保存思维链时，酒馆本身也会保存整个聊天文件；因此它可以暴露已经存在的聊天完整性标识冲突，但守卫的独立思维链路径不会调用保存，也不会修改聊天元数据。

用户主动删除标签不会被复活：快照会随真实 textarea 的 `input` 事件更新，判定基于用户当前编辑内容，而不是进入编辑前的旧文本。

## 安装

把整个目录放入：

```text
SillyTavern/public/scripts/extensions/third-party/SillyTavern-MesEditGuard/
```

刷新酒馆页面。扩展面板里会出现「消息编辑守卫」。

也可以在酒馆的扩展管理器中选择安装扩展，填写以下仓库地址：

```text
https://github.com/arottenpen/SillyTavern-MesEditGuard
```

## 验证

详细步骤见 [验证步骤.md](验证步骤.md)。核心检查是：

1. 备份测试聊天；
2. 修改正文和思维链，点思维链的 ✓；
3. 再次打开同一条消息编辑；
4. 确认隐藏标签、Markdown 和空行仍在；
5. 保存后再点另一条消息正文，并切换聊天，确认不再被 `.edit_textarea` 残留卡住。

正常命中稳定复现路径时，控制台会出现：

```text
[MesEditGuard] 正文编辑框已被重渲染拆掉，已为本次保存放入短桥接
```

自检应显示“短桥接残留：0”和“旧版哨兵残留：0”。

## 浏览器外检查

```text
node --check index.js
node --check core.js
node test/selftest.mjs
```

## 文件

- `index.js`：酒馆事件、快照、短桥接、保存兜底和设置面板。
- `core.js`：不依赖 DOM 的污染判定。
- `test/selftest.mjs`：纯逻辑测试。
- `test/verify-imports.mjs`：安装到酒馆目录后核对 import 路径和导出。

## 许可证

本项目使用 [GPL-3.0-only](LICENSE)。如果发布本项目的修改版本，也必须在 GPL 3.0 下提供对应源码和许可证声明。
