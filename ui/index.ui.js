/// <reference path="../../types/index.d.ts" />

/**
 * 魔搭 LoRA 助手 — 主界面（v0.2）
 *
 * 架构要点（v0.1 的教训）：
 *  - WebView 必须始终在组件树里，否则 controller 未绑定，evaluateJavascript 直接抛错。
 *  - 所以用 Box 叠放：WebView 常驻底层，原生界面覆盖在上层。
 *  - Cookie 提取改为「手动按钮」触发，且只在 WebView 已加载时执行。
 */

const HOST = "https://www.modelscope.cn";

// 分类快捷：直接对应官方的搜索关键词
const PRESETS = [
    { id: "all", label: "全部", kw: "" },
    { id: "lora", label: "LoRA", kw: "lora" },
    { id: "nahida", label: "纳西妲", kw: "nahida" },
    { id: "genshin", label: "原神", kw: "原神" },
    { id: "sdxl", label: "SDXL", kw: "sdxl" },
    { id: "illustrious", label: "Illustrious", kw: "illustrious" },
    { id: "pony", label: "Pony", kw: "pony" },
    { id: "anime", label: "二次元", kw: "anime" }
];

// 排序
const SORTS = [
    { id: "Default", label: "综合" },
    { id: "DownloadsCount", label: "最多下载" },
    { id: "GmtModified", label: "最新" }
];

// 任务类型筛选（官方 URL 用 Tasks 参数；原生侧做客户端过滤）
const TASKS = [
    { id: "", label: "不限类型" },
    { id: "text-to-image", label: "文生图" },
    { id: "image-to-image", label: "图生图" },
    { id: "text-to-video", label: "文生视频" }
];

const FAMILY_OK = ["illustrious", "sdxl", "wai", "pony", "noobai"];

function Screen(ctx) {
    // 视图模式：web = 显示网页，native = 显示原生列表
    const [mode, setMode] = ctx.useState("mode", "web");
    const [query, setQuery] = ctx.useState("query", "");
    const [preset, setPreset] = ctx.useState("preset", "all");
    const [sortBy, setSortBy] = ctx.useState("sortBy", "Default");
    const [taskFilter, setTaskFilter] = ctx.useState("task", "");
    const [familyOnly, setFamilyOnly] = ctx.useState("familyOnly", true);

    const [items, setItems] = ctx.useState("items", []);
    const [loading, setLoading] = ctx.useState("loading", false);
    const [errMsg, setErrMsg] = ctx.useState("errMsg", "");
    const [page, setPage] = ctx.useState("page", 1);
    const [total, setTotal] = ctx.useState("total", 0);

    const [cookie, setCookie] = ctx.useState("cookie", "");
    const [cookieState, setCookieState] = ctx.useState("cookieState", "none"); // none | ok | fail
    const [detail, setDetail] = ctx.useState("detail", null);
    const [webUrl, setWebUrl] = ctx.useState("webUrl", HOST + "/models");

    const webRef = ctx.useRef("ctl", null);

    // ---------- WebView 控制 ----------
    function ctl() {
        if (!webRef.current) {
            webRef.current = ctx.createWebViewController("ms_webview");
        }
        return webRef.current;
    }

    async function evalJs(script) {
        const raw = await ctl().evaluateJavascript(script);
        return raw;
    }

    // 提取 Cookie：document.cookie + localStorage/sessionStorage 里的 token
    async function extractCookie() {
        try {
            const raw = await evalJs(`
                (function(){
                    var out = { cookie: document.cookie || "", storage: [] };
                    try {
                        for (var i=0; i<localStorage.length; i++) {
                            var k = localStorage.key(i);
                            var v = localStorage.getItem(k) || "";
                            if (/token|session|ticket|auth|login|user/i.test(k)) {
                                out.storage.push(k + "=" + v.slice(0, 200));
                            }
                        }
                    } catch(e) {}
                    return JSON.stringify(out);
                })()
            `);
            const data = typeof raw === "string" ? JSON.parse(raw) : raw;
            const ck = (data && data.cookie) || "";
            const st = (data && data.storage) || [];
            const merged = [ck].concat(st).filter(Boolean).join("; ");
            if (merged) {
                setCookie(merged);
                setCookieState("ok");
                return { ok: true, cookie: merged };
            }
            setCookieState("fail");
            return { ok: false, reason: "document.cookie 为空（登录态可能是 HttpOnly）" };
        } catch (e) {
            setCookieState("fail");
            return { ok: false, reason: String((e && e.message) || e) };
        }
    }

    // ---------- 搜索（原生列表，需要 Cookie）----------
    async function nativeSearch(pageNo) {
        const p = pageNo || 1;
        setLoading(true);
        setErrMsg("");
        try {
            if (!cookie) {
                setErrMsg("还没有 Cookie。请先「进入魔搭」登录，再点「返回并提取 Cookie」。");
                setLoading(false);
                return;
            }
            const body = JSON.stringify({
                PageNumber: p,
                PageSize: 30,
                Name: query || "",
                SortBy: sortBy || "Default",
                Target: "",
                SingleCriterion: ""
            });
            const resp = await Tools.Net.http({
                url: HOST + "/api/v1/models",
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    "Accept": "application/json",
                    "Cookie": cookie,
                    "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36",
                    "Referer": HOST + "/models"
                },
                body: body,
                validateStatus: true
            });
            let j = null;
            try { j = JSON.parse(resp.content || ""); } catch (e) {}
            if (!j) {
                setErrMsg("接口返回非 JSON：" + String(resp.content || "").slice(0, 150));
                setLoading(false);
                return;
            }
            if (j.Code !== 200) {
                setErrMsg(
                    j.Code === 10010101003
                        ? "Cookie 无效或已过期，请重新进入魔搭登录后再提取。"
                        : ("接口错误 " + j.Code + "：" + (j.Message || ""))
                );
                setLoading(false);
                return;
            }
            const d = j.Data || {};
            const list = d.Models || d.Model || d.List || [];
            setTotal(d.TotalCount || list.length);
            setPage(p);
            setItems(list.map(function (m) {
                const owner = m.Path || "";
                const name = m.Name || "";
                const blob = (owner + " " + name + " " + JSON.stringify(m.Tags || []) + " " + JSON.stringify(m.Tasks || []) + " " + (m.ChineseName || "")).toLowerCase();
                return {
                    repo: owner ? owner + "/" + name : name,
                    owner: owner,
                    name: name,
                    chineseName: m.ChineseName || "",
                    aigcType: m.AigcType || "",
                    downloads: m.Downloads || 0,
                    stars: m.Stars || 0,
                    updated: (m.LastUpdatedTime || "").replace("T", " ").replace("Z", ""),
                    tasks: m.Tasks || [],
                    isLora: /lora/.test(blob),
                    familyMatch: FAMILY_OK.some(function (k) { return blob.indexOf(k) >= 0; })
                };
            }));
        } catch (e) {
            setErrMsg("请求异常：" + String((e && e.message) || e));
        } finally {
            setLoading(false);
        }
    }

    // 网页搜索：直接导航官方 URL（不依赖 Cookie，100% 可用）
    function webSearch(presetKw) {
        const kw = presetKw !== undefined ? presetKw : query;
        const url = HOST + "/models?Query=" + encodeURIComponent(kw || "") + "&SortBy=" + encodeURIComponent(sortBy);
        setWebUrl(url);
        setMode("web");
        // WebView 常驻，直接导航
        ctl().loadUrl(url).catch(function () {});
    }

    async function openDetail(m) {
        if (!cookie) {
            setDetail({ repo: m.repo, error: "需要先提取 Cookie 才能读取详情。" });
            return;
        }
        setDetail({ loading: true, repo: m.repo });
        try {
            const resp = await Tools.Net.http({
                url: HOST + "/api/v1/models/" + m.repo,
                method: "GET",
                headers: { "Accept": "application/json", "Cookie": cookie, "Referer": HOST + "/models" },
                validateStatus: true
            });
            let j = null;
            try { j = JSON.parse(resp.content || ""); } catch (e) {}
            if (!j || j.Code !== 200) {
                setDetail({ repo: m.repo, error: (j && (j.Message || ("错误 " + j.Code))) || "读取失败" });
                return;
            }
            const d = j.Data || {};
            setDetail({
                repo: m.repo,
                chineseName: d.ChineseName || "",
                aigcType: d.AigcType || "",
                baseModel: d.BaseModel || "",
                subVision: d.SubVisionFoundation || "",
                downloads: d.Downloads || 0,
                stars: d.Stars || 0,
                storageSize: d.StorageSize || 0,
                triggerWords: d.TriggerWords || "",
                license: d.License || "",
                description: String(d.Description || d.ReadMeContent || "").slice(0, 400)
            });
        } catch (e) {
            setDetail({ repo: m.repo, error: String((e && e.message) || e) });
        }
    }

    // ---------- 本地过滤 ----------
    function visibleList() {
        return (items || []).filter(function (m) {
            if (familyOnly && !m.familyMatch) return false;
            if (taskFilter && (m.tasks || []).indexOf(taskFilter) < 0) return false;
            return true;
        });
    }

    // ---------- 渲染片段 ----------
    function chips(list, activeId, onPick) {
        return ctx.UI.FlowRow({ runSpacing: 8 }, list.map(function (it) {
            const active = activeId === it.id;
            const btn = ctx.UI.FilledTonalButton({
                text: it.label,
                compact: true,
                onClick: function () { onPick(it); }
            });
            btn.props.key = "chip_" + it.id;
            return btn;
        }));
    }

    function webBar() {
        return ctx.UI.Card({}, [
            ctx.UI.Column({ padding: 10, spacing: 6 }, [
                ctx.UI.Row({ spacing: 8 }, [
                    ctx.UI.Button({
                        text: "← 返回并提取 Cookie",
                        compact: true,
                        onClick: async function () {
                            const r = await extractCookie();
                            setMode("native");
                            await ctx.showToast(r.ok ? "Cookie 已提取，可以搜索了" : ("提取失败：" + r.reason));
                        }
                    }),
                    ctx.UI.Text({ text: "在下方页面登录魔搭", fontSize: 11, weight: 1 })
                ]),
                ctx.UI.Row({ spacing: 8 }, [
                    ctx.UI.Button({ text: "模型库", compact: true, onClick: function () { ctl().loadUrl(HOST + "/models"); } }),
                    ctx.UI.Button({ text: "找 LoRA", compact: true, onClick: function () { ctl().loadUrl(HOST + "/models?Query=lora&SortBy=DownloadsCount"); } }),
                    ctx.UI.Button({ text: "我的", compact: true, onClick: function () { ctl().loadUrl(HOST + "/my/overview"); } })
                ])
            ])
        ]);
    }

    function nativeHeader() {
        const badge = cookieState === "ok" ? "Cookie 已就绪" : (cookieState === "fail" ? "Cookie 提取失败" : "未提取 Cookie");
        return ctx.UI.Row({ spacing: 8 }, [
            ctx.UI.Text({ text: "魔搭 LoRA 助手", fontSize: 17, fontWeight: "700" }),
            ctx.UI.Text({ text: badge, fontSize: 10 }),
            ctx.UI.Button({ text: "进入魔搭", compact: true, weight: 1, onClick: function () { setMode("web"); } }),
            ctx.UI.Button({
                text: "提取",
                compact: true,
                onClick: async function () {
                    const r = await extractCookie();
                    await ctx.showToast(r.ok ? "已提取" : ("失败：" + r.reason));
                }
            })
        ]);
    }

    function itemCard(m) {
        const tags = [];
        if (m.isLora) tags.push("LoRA");
        if (m.familyMatch) tags.push("★同族");
        if (m.aigcType) tags.push(m.aigcType);
        return ctx.UI.Card({
            modifier: ctx.Modifier.clickable(function () { openDetail(m); })
        }, [
            ctx.UI.Column({ padding: 10, spacing: 3 }, [
                ctx.UI.Text({ text: m.repo, fontSize: 14, fontWeight: "600", maxLines: 2 }),
                m.chineseName ? ctx.UI.Text({ text: m.chineseName, fontSize: 11 }) : null,
                ctx.UI.Text({ text: tags.join(" · "), fontSize: 10 }),
                ctx.UI.Text({ text: "⬇" + m.downloads + "  ★" + m.stars + "  " + m.updated, fontSize: 10 })
            ].filter(Boolean))
        ]);
    }

    function detailCard() {
        if (!detail) return null;
        if (detail.loading) {
            return ctx.UI.Card({}, [ctx.UI.Column({ padding: 12, spacing: 6 }, [
                ctx.UI.CircularProgressIndicator({}),
                ctx.UI.Text({ text: "读取 " + detail.repo, fontSize: 12 })
            ])]);
        }
        const rows = [];
        if (detail.error) {
            rows.push(ctx.UI.Text({ text: "读取失败：" + detail.error, fontSize: 12 }));
        } else {
            rows.push(ctx.UI.Text({ text: detail.repo, fontSize: 15, fontWeight: "700" }));
            if (detail.chineseName) rows.push(ctx.UI.Text({ text: detail.chineseName, fontSize: 12 }));
            rows.push(ctx.UI.Text({ text: "类型 " + (detail.aigcType || "-") + " ｜ 基座 " + (detail.baseModel || detail.subVision || "-"), fontSize: 11 }));
            if (detail.triggerWords) rows.push(ctx.UI.Text({ text: "触发词：" + String(detail.triggerWords).slice(0, 200), fontSize: 11 }));
            rows.push(ctx.UI.Text({ text: "下载 " + detail.downloads + " · 收藏 " + detail.stars + " · " + (detail.storageSize ? Math.round(detail.storageSize / 1048576) + "MB" : "-"), fontSize: 11 }));
            if (detail.description) rows.push(ctx.UI.Text({ text: String(detail.description).slice(0, 300), fontSize: 11 }));
        }
        rows.push(ctx.UI.Row({ spacing: 8 }, [
            ctx.UI.TextButton({
                text: "在网页打开", compact: true,
                onClick: function () {
                    ctl().loadUrl(HOST + "/models/" + detail.repo).catch(function () {});
                    setMode("web");
                    setDetail(null);
                }
            }),
            ctx.UI.TextButton({ text: "关闭", compact: true, onClick: function () { setDetail(null); } })
        ]));
        return ctx.UI.Card({}, [ctx.UI.Column({ padding: 12, spacing: 5 }, rows)]);
    }

    function nativeBody() {
        const list = visibleList();
        const content = [];
        if (loading) {
            content.push(ctx.UI.Box({ padding: 30, fillMaxWidth: true }, [
                ctx.UI.Column({ spacing: 10, fillMaxWidth: true }, [
                    ctx.UI.CircularProgressIndicator({}),
                    ctx.UI.Text({ text: "搜索中…", fontSize: 12 })
                ])
            ]));
        } else if (list.length === 0) {
            content.push(ctx.UI.Box({ padding: 20, fillMaxWidth: true }, [
                ctx.UI.Text({
                    text: items.length > 0
                        ? "筛选后没有结果，试试关掉「仅同族」。"
                        : "还没有结果。输入关键词点搜索；或先「进入魔搭」用网页搜索（网页模式不依赖 Cookie）。",
                    fontSize: 12
                })
            ]));
        } else {
            const lazy = ctx.lazyItems(
                { key: "lora_list", itemCount: list.length, itemExtent: 88, initialItemCount: 8, variableExtent: true },
                function (i) {
                    const node = itemCard(list[i]);
                    node.props.key = "item_" + list[i].repo;
                    return node;
                }
            );
            content.push(ctx.UI.LazyColumn({ spacing: 8, content: lazy.content, viewport: lazy.viewport }));
        }
        return content;
    }

    function nativeScreen() {
        return ctx.UI.Column({ fillMaxSize: true, spacing: 8, padding: 10 }, [
            nativeHeader(),
            ctx.UI.Row({ spacing: 6 }, [
                ctx.UI.TextField({
                    value: query,
                    onValueChange: setQuery,
                    placeholder: "搜模型名 / 标签 / IP 角色",
                    singleLine: true,
                    imeAction: "search",
                    onSubmitted: function () { nativeSearch(1); },
                    weight: 1
                }),
                ctx.UI.Button({ text: "搜索", compact: true, onClick: function () { nativeSearch(1); } })
            ]),
            ctx.UI.Row({ spacing: 6 }, [
                ctx.UI.TextButton({ text: "网页搜索", compact: true, onClick: function () { webSearch(); } }),
                ctx.UI.TextButton({ text: "下一页", compact: true, enabled: list_ok(items), onClick: function () { nativeSearch(page + 1); } }),
                ctx.UI.Text({ text: total ? ("共 " + total + " · 第 " + page + " 页") : "", fontSize: 10, weight: 1 })
            ]),
            ctx.UI.Text({ text: "分类", fontSize: 10 }),
            chips(PRESETS, preset, function (it) {
                setPreset(it.id);
                setQuery(it.kw);
                nativeSearch(1);
            }),
            ctx.UI.Text({ text: "排序", fontSize: 10 }),
            chips(SORTS, sortBy, function (it) { setSortBy(it.id); nativeSearch(1); }),
            ctx.UI.Text({ text: "类型", fontSize: 10 }),
            chips(TASKS, taskFilter, function (it) { setTaskFilter(it.id); }),
            ctx.UI.Row({ spacing: 6 }, [
                ctx.UI.Switch({ checked: familyOnly, onCheckedChange: setFamilyOnly }),
                ctx.UI.Text({ text: "仅同族基座（Illustrious/SDXL）", fontSize: 10 })
            ]),
            errMsg ? ctx.UI.Card({}, [ctx.UI.Column({ padding: 10, spacing: 4 }, [
                ctx.UI.Text({ text: errMsg, fontSize: 11 }),
                ctx.UI.Row({ spacing: 6 }, [
                    ctx.UI.Button({ text: "进入魔搭登录", compact: true, onClick: function () { setMode("web"); } }),
                    ctx.UI.Button({ text: "网页搜索", compact: true, onClick: function () { webSearch(); } })
                ])
            ])]) : null,
            detailCard(),
            ctx.UI.Box({ weight: 1, fillMaxWidth: true }, nativeBody())
        ]);
    }

    function list_ok(arr) {
        return (arr || []).length > 0;
    }

    function webScreen() {
        return ctx.UI.Column({ fillMaxSize: true, spacing: 0 }, [
            ctx.UI.Column({ padding: 8 }, [webBar()])
        ]);
    }

    // 完整结构：WebView 常驻底层 + 原生面板覆盖
    // 只存在一个 WebView 节点（key 唯一），保证 controller 始终绑定
    return ctx.UI.Box({ fillMaxSize: true }, [
        ctx.UI.WebView({
            key: "ms_webview",
            url: webUrl,
            javaScriptEnabled: true,
            domStorageEnabled: true,
            databaseEnabled: true,
            acceptThirdPartyCookies: true,
            useWideViewPort: true,
            loadWithOverviewMode: true,
            supportZoom: true,
            allowFileAccess: false,
            allowContentAccess: false,
            javaScriptCanOpenWindowsAutomatically: true,
            supportMultipleWindows: true,
            controller: ctl(),
            fillMaxSize: true,
            zIndex: 0
        }),
        mode === "web"
            ? ctx.UI.Surface({ fillMaxWidth: true, zIndex: 10, containerColor: ctx.MaterialTheme.colorScheme.surface }, webScreen())
            : ctx.UI.Surface({ fillMaxSize: true, zIndex: 10, containerColor: ctx.MaterialTheme.colorScheme.surface }, nativeScreen())
    ]);
}

exports.default = Screen;
