# 魔搭 LoRA 助手 · ModelScope LoRA Finder

Operit2 侧边栏插件：在手机上用原生界面浏览、搜索、筛选 **ModelScope（魔搭）** 上的 SDXL / LoRA 模型，内嵌官方登录，免去在手机浏览器里翻墙式找 LoRA 的痛苦。

## 为什么这样做

魔搭的模型搜索接口 `POST /api/v1/models` **必须登录**（未登录返回 `401 / Code=10010101003`），而它的登录接口 `/api/v1/login` 带有阿里系风控字段（`AccessToken` 不能为空），**没有可用的纯账号密码接口**。

因此本插件的架构是：

```
内嵌 WebView（ms_lora_ui）
   └─ 加载 https://www.modelscope.cn/models
       ├─ 用户在这里正常登录（插件不接触密码）
       ├─ 登录态以 Cookie 形式留在 WebView
       └─ 在同源上下文里用 fetch 调 /api/v1/models
           → 天然携带 Cookie，无需提取 HttpOnly Cookie

原生 Compose 界面
   └─ 拿到 JSON 后用 Compose 渲染
       → 筛选 / 分类 / 分页都是本地行为，手机上好点
```

## 功能

- **侧边栏 / 工具箱入口**：`surface: main_sidebar_plugins`，点开即用
- **内嵌官方站**：完整 WebView，可登录、可浏览、可搜索
- **原生结果列表**：LoRA / SDXL / 基座同族标记、下载量、收藏数、更新时间
- **分类快捷标签**：全部 / 纳西妲 / 原神 / LoRA / SDXL / Illustrious / Pony / 二次元
- **同族筛选**：只看 `illustrious / sdxl / wai / pony / noobai` 基座的模型，和你本机的 waiIllustriousSDXL_v170 兼容
- **详情面板**：类型、基座、触发词、体积、下载量
- **AI 工具**：`ms_lora:ms_search`、`ms_lora:ms_detail`、`ms_lora:ms_files`

## 目录结构

```
modelscope_browser/
├── manifest.json          # ToolPkg 清单（api_version 2.0.1）
├── main.js                # 注册 UI 路由 + 侧边栏入口
├── packages/
│   └── ms_lora.js         # AI 工具：搜索 / 详情 / 文件列表
├── ui/
│   └── index.ui.js        # Compose DSL 主界面
└── resources/             # 预留
```

## 已知限制

1. **AI 工具侧搜索需要登录**。`ms_search` 走的是宿主 HTTP 客户端（无 Cookie），所以会被 401 拦下；`ms_detail` / `ms_files` 是公开接口，AI 侧可以直接用。
2. **界面侧搜索依赖 WebView 已加载**。首次打开需要先点「登录」让 WebView 加载一次，之后 Cookie 才在上下文里可用。
3. 魔搭前端是 Umi 单页应用，数据接口随版本变动，若官方改路径需同步调整。

## 安装

```text
package import <path>/ms_lora.toolpkg
package enable com.operit.modelscope_lora
```

或在 Operit2 的「包管理 → 导入包」里选择 `ms_lora.toolpkg`。

## 相关

配合本机 [Nightmare](https://github.com/AbrahamPaulJ/nightmare-mobile) 的本地 HTTP API（默认 `:8820`）可以直接用搜到的 LoRA 出图。
