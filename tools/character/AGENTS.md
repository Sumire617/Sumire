# Character — 角色卡提示词调试台

## 是什么

网页版写卡实验台：左侧编辑角色卡字段 → 右侧实时预览按配方拼装出的完整 messages → 中间发送到 OpenAI 兼容端点多轮对话，验证卡片行为。目的：把「改字段 → 看拼装 → 试行为」从脚本升级成可视化闭环。

## 启动

```
go build -o character.exe
character.exe            # 自动打开浏览器；参数：-port 6320 -no-open
```

- 服务只绑 127.0.0.1:6320。上游默认 `http://127.0.0.1:3425`（Magpie，回环免鉴权），页面「设置」里可改任意 OpenAI 兼容端点。
- 代理是必须的，不是可选项：实测 Magpie 不处理 OPTIONS 预检且无 CORS 头，浏览器无法直连。

## 结构

| 文件 | 职责 |
| ---- | ---- |
| `app.html` | 全部 UI 与逻辑；单文件内联 CSS/JS，主题色板引用 `docs/assets` 共享主题（见下） |
| `server.go` | `go:embed app.html`；静态页 + `/assets/*` 共享主题资产 + `/api/models`、`/api/chat` 反代（SSE 逐块 flush） |

## 主题

- `app.html` 的 `<head>` 引入 `/assets/tokens.css`、`/assets/theme.js`、`/assets/theme.css`，由 `server.go` 从 `../../docs/assets` 读盘提供（白名单 4 个文件，`go:embed` 不能引用上级目录，所以不内嵌）。
- `app.html` 的 `:root` 只做别名映射（`--bg2/--bg3/--tx/--acc/...` → tokens 的 `--panel/--fg/--accent/...`），不再定义自己的色板；新增颜色一律引用 token。
- 五套主题（coral-noir / phosphor / blueprint / ink-paper / glacier）由 `theme.js` 的右下角 ◐ 切换，存 `site-theme`；原来的 `charlab.theme` 与顶栏 ☀/🌙 按钮已移除。

## 扩展点（改这些地方）

1. **`FIELDS` / `FIELD_GROUPS`**（app.html）— 卡片字段 schema，渲染、字数统计、持久化全由 schema 驱动，加字段只改数组。
2. **`RECIPES`**（app.html）— 装配配方注册表。`assemble()` 返回 `[{role, content, sources, phi?}]`；`content` 是实际发送内容，`sources` 仅用于预览标注来源字段——**保证所见即所发**。新配方（Operit 风格等）在这里注册。
3. **`ADAPTERS`**（app.html）— 外部格式导入导出。已有 ST V2/V3 卡导入的最小适配（`description+personality→persona`，世界书暂忽略）；导出目前只有 native 格式。
4. **localStorage 键**：`charlab.card` / `charlab.settings` / `charlab.history` / `charlab.recipe` / `charlab.netlog`（抓包记录，上限 30 条，配额超限自动丢最旧）；主题走共享的 `site-theme`。

## 设计约定

- 不内置任何预设卡：首次启动即全空白卡（`blankCard()`），内容完全由用户写或经导入产生。
- 原生卡格式 `charlab/native@v1`，字段：name、user_name、persona（种子＋动力学）、scenario、system_prompt、mes_example、first_mes、status_bar、post_history。
- `{{user}}`/`{{char}}` 在装配时替换（先卡内字段，后设置里的显示名）。
- 聊天视图把回复末尾的【…·内部】状态栏块折叠显示，数据层保留原文。
- 请求失败不写入 history（避免错误文本混进下轮上下文）。
- 页面尾部 `window.__charlab` 暴露 card / history / RECIPES / getMessages，供自动化测试调用。
