/// <reference path="../../types/index.d.ts" />

/**
 * 魔搭 LoRA 助手 — v0.3
 *
 * v0.2 两个致命 bug 的修复：
 *  1) 白屏：Surface 用 fillMaxWidth + 不透明背景，把底层 WebView 完全盖住了。
 *     → 改回 Column 布局，WebView 占 weight，工具栏在它上面。
 *  2) "检测不到状态"：Android WebView 的 evaluateJavascript 不 await Promise，
 *     所以 (async()=>{...})() 永远拿不到值。
 *     → 改成"注入脚本写全局变量 + 轮询读取"，彻底绕开 Promise。
 *
 * 搜索也不再依赖提取 Cookie：直接在已登录的页面上下文里 fetch 官方接口，
 * Cookie 由 WebView 自动携带，天然可用。
 */

const HOST = "https://www.modelscope.cn";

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

const SORTS = [
    { id: "Default", label: "综合" },
    { id: "DownloadsCount", label: "最多下载" },
    { id: "GmtModified", label: "最新" }
];

const TASKS = [
    { id: "", label: "不限类型" },
    { id: "text-to-image", label: "文生图" },
    { id: "image-to-image", label: "图生图" }
];

const FAMILY_OK = ["illustrious", "sdxl", "wai", "pony", "noobai"];

function Screen(ctx) {
    const [mode, setMode] = ctx.useState("mode", "web"); // web | native
    const [query, setQuery] = ctx.useState("query", "");
    const [preset, setPreset] = ctx.useState("preset", "all");
    const [sortBy, setSortBy] = ctx.useState("sort", "Default");
    const [taskFilter, setTaskFilter] = ctx.useState("task", "");
    const [familyOnly, setFamilyOnly] = ctx.useState("familyOnly", true);

    const [items, setItems] = ctx.useState("items", []);
    const [loading, setLoading] = ctx.useState("loading", false);
    const [errMsg, setErrMsg] = ctx.useState("errMsg", "");
    const [page, setPage] = ctx.useState("page", 1);
    const [total, setTotal] = ctx.useState("total", 0);

    const [loggedIn, setLoggedIn] = ctx.useState("loggedIn", false);
    const [checking, setChecking] = ctx.useState("checking", false);
    const [detail, setDetail] = ctx.useState("detail", null);
    const [webUrl, setWebUrl] = ctx.useState("webUrl", HOST + "/models");
    const [pageReady, setPageReady] = ctx.useState("pageReady", false);

    const webRef = ctx.useRef("ctl", null);

    function ctl() {
        if (!webRef.current) {
            webRef.current = ctx.createWebViewController("ms_webview");
        }
        return webRef.current;
    }

    // ---------- 注入 + 轮询（绕开 evaluateJavascript 不 await Promise 的限制）----------
    // body: async 函数体，可 await 内建的 __req()，必须 return 字符串或对象
    // 内建 __req 用 XHR 而非 fetch：WebView 里 XHR 带 Cookie 更可靠，也更少被 CSP 拦截
    async function pageEval(body, timeoutMs) {
        const limit = timeoutMs || 8000;
        try {
            await ctl().evaluateJavascript(
                "window.__ms_res=null;window.__ms_err=null;" +
                "(async function(){" +
                "  var __req = function(method, url, body) {" +
                "    return new Promise(function(resolve) {" +
                "      var x = new XMLHttpRequest();" +
                "      x.open(method, url, true);" +
                "      x.withCredentials = true;" +
                "      x.setRequestHeader('Accept','application/json');" +
                "      if (body) x.setRequestHeader('Content-Type','application/json');" +
                "      x.timeout = 20000;" +
                "      x.onload = function(){ resolve({status: x.status, text: String(x.responseText||'')}); };" +
                "      x.onerror = function(){ resolve({status: -1, text: 'network_error'}); };" +
                "      x.ontimeout = function(){ resolve({status: -2, text: 'timeout'}); };" +
                "      try { x.send(body || null); } catch(err) { resolve({status:-3, text:String(err)}); }" +
                "    });" +
                "  };" +
                "  try {" +
                "    var __v = await (async function(){" + body + "})();" +
                "    window.__ms_res = (typeof __v === 'string') ? __v : JSON.stringify(__v);" +
                "  } catch(e) {" +
                "    window.__ms_err = (function(err){" +
                "      try {" +
                "        if (err && err.stack) return String(err.message||'') + ' | ' + String(err.stack).slice(0,300);" +
                "        if (err && err.message) return String(err.message);" +
                "        try { return JSON.stringify(err); } catch(e2) { return Object.prototype.toString.call(err); }" +
                "      } catch(e3) { return 'unserializable_error'; }" +
                "    })(e);" +
                "  }" +
                "})();"
            );
            let waited = 0;
            while (waited < limit) {
                await Tools.System.sleep(150);
                waited += 150;
                const errRaw = await ctl().evaluateJavascript("window.__ms_err||''");
                const errStr = String(errRaw === undefined || errRaw === null ? "" : errRaw);
                if (errStr.length > 0) {
                    return { __error: stripQuotes(errStr) };
                }
                const raw = await ctl().evaluateJavascript(
                    "window.__ms_res===null||window.__ms_res===undefined?'':String(window.__ms_res)"
                );
                const rawStr = stripQuotes(String(raw === undefined || raw === null ? "" : raw));
                if (rawStr.length > 0) {
                    try {
                        return JSON.parse(rawStr);
                    } catch (e) {
                        return { __raw: rawStr.slice(0, 300) };
                    }
                }
            }
            return { __error: "超时（" + limit + "ms）" };
        } catch (e) {
            return { __error: "调用异常：" + String((e && e.message) || e) };
        }
    }

    // evaluateJavascript 可能返回 JSON 转义字符串（带首尾引号）
    function stripQuotes(s) {
        if (s && s.length > 1 && s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') {
            try { return JSON.parse(s); } catch (e) { return s; }
        }
        return s;
    }

    // 检查登录状态：多接口探测，找到能证明"已登录"的那个
    const CHECK_BODY = `
        var probes = [];
        // 1) 模型列表 POST（最可靠，未登录必 401）
        var a = await __req("POST", "/api/v1/models", JSON.stringify({
            PageNumber:1, PageSize:1, Name:"", SortBy:"Default", Target:"", SingleCriterion:""
        }));
        var ja = null; try { ja = JSON.parse(a.text); } catch(e) {}
        probes.push({name:"models", status:a.status, code: ja && ja.Code, msg: ja && ja.Message});
        if (ja && ja.Code === 200) return JSON.stringify({ok:true, via:"models"});

        // 2) 用户信息
        var b = await __req("GET", "/api/v1/users/current", null);
        var jb = null; try { jb = JSON.parse(b.text); } catch(e) {}
        probes.push({name:"users", status:b.status, code: jb && jb.Code, msg: jb && jb.Message});
        var uname = jb && jb.Data && (jb.Data.UserName || jb.Data.Name || jb.Data.NickName);
        if (jb && jb.Code === 200 && uname && uname !== "current") {
            return JSON.stringify({ok:true, via:"users", name:uname});
        }

        return JSON.stringify({ok:false, probes: probes});
    `;

    async function checkLogin(silent) {
        setChecking(true);
        const r = await pageEval(CHECK_BODY, 25000);
        setChecking(false);
        const ok = !!(r && r.ok === true);
        setLoggedIn(ok);
        if (!silent) {
            if (ok) {
                await ctx.showToast("已登录 ✓" + (r.via ? (" (" + r.via + ")") : ""));
            } else if (r && r.probes) {
                const lines = r.probes.map(function (p) {
                    return p.name + ": " + (p.status || "?") +
                        (p.code ? ("/" + p.code) : "") +
                        (p.msg ? (" " + String(p.msg).slice(0, 40)) : "");
                }).join("\n");
                await ctx.showToast("未登录或鉴权失败：\n" + lines);
                setErrMsg("检测结果 —— " + lines.replace(/\n/g, " ｜ "));
            } else {
                const why = (r && (r.__error || r.msg || r.__raw)) || "未知";
                await ctx.showToast("检测失败：" + why);
                setErrMsg("检测失败：" + why);
            }
        }
        return ok;
    }

    // 搜索：在页面里用 XHR，天然带 Cookie
    async function doSearch(pageNo) {
        const p = pageNo || 1;
        setLoading(true);
        setErrMsg("");
        const payload = JSON.stringify({
            PageNumber: p, PageSize: 30, Name: query || "",
            SortBy: sortBy || "Default", Target: "", SingleCriterion: ""
        });
        const body = `
            var r = await __req("POST", "/api/v1/models", ${JSON.stringify(payload)});
            var j = null; try { j = JSON.parse(r.text); } catch(e) {}
            if (!j) return JSON.stringify({ok:false, status:r.status, raw:String(r.text).slice(0,200)});
            if (j.Code !== 200) return JSON.stringify({ok:false, code:j.Code, msg:j.Message, status:r.status});
            var d = j.Data || {};
            var list = d.Models || d.Model || d.List || [];
            return JSON.stringify({
                ok: true, total: d.TotalCount || list.length,
                list: list.map(function(m){
                    return {
                        owner: m.Path || "", name: m.Name || "",
                        chineseName: m.ChineseName || "",
                        aigcType: m.AigcType || "",
                        downloads: m.Downloads || 0, stars: m.Stars || 0,
                        updated: m.LastUpdatedTime || "",
                        tasks: m.Tasks || [], tags: m.Tags || []
                    };
                })
            });
        `;
        const r = await pageEval(body, 20000);
        setLoading(false);
        if (!r || r.ok !== true) {
            if (r && r.code === 10010101003) {
                setLoggedIn(false);
                setErrMsg("未登录或登录已过期。请先在上方页面登录，再点「检测」。");
            } else {
                setErrMsg("搜索失败：" + ((r && (r.msg || r.raw || r.__error)) || "未知错误") +
                    (r && r.status ? (" (HTTP " + r.status + ")") : ""));
            }
            return;
        }
        setTotal(r.total || 0);
        setPage(p);
        setItems((r.list || []).map(function (m) {
            const blob = (m.owner + " " + m.name + " " + m.chineseName + " " +
                JSON.stringify(m.tags) + " " + JSON.stringify(m.tasks)).toLowerCase();
            return {
                repo: m.owner ? m.owner + "/" + m.name : m.name,
                name: m.name,
                chineseName: m.chineseName,
                aigcType: m.aigcType,
                downloads: m.downloads,
                stars: m.stars,
                updated: String(m.updated || "").replace("T", " ").replace("Z", ""),
                tasks: m.tasks,
                isLora: /lora/.test(blob),
                familyMatch: FAMILY_OK.some(function (k) { return blob.indexOf(k) >= 0; })
            };
        }));
    }

    // 「完成登录」：必须先检测通过才允许切换
    async function finishLogin() {
        setChecking(true);
        const r = await pageEval(CHECK_BODY, 25000);
        setChecking(false);
        const ok = !!(r && r.ok === true);
        setLoggedIn(ok);
        if (!ok) {
            let why;
            if (r && r.probes) {
                why = "鉴权失败：" + r.probes.map(function (p) {
                    return p.name + "=" + (p.status || "?") + (p.code ? ("/" + p.code) : "");
                }).join(", ");
            } else {
                why = "检测失败：" + ((r && (r.__error || r.msg)) || "未知");
            }
            await ctx.showToast(why);
            setErrMsg(why);
            return; // 关键：检测不通过就不返回
        }
        setMode("native");
        await ctx.showToast("登录已确认 ✓");
        doSearch(1);
    }

    function webSearch() {
        const url = HOST + "/models?Query=" + encodeURIComponent(query || "") +
            "&SortBy=" + encodeURIComponent(sortBy || "Default");
        setWebUrl(url);
        setMode("web");
        ctl().loadUrl(url).catch(function () {});
    }

    async function openDetail(m) {
        setDetail({ loading: true, repo: m.repo });
        const body = `
            var r = await __req("GET", "/api/v1/models/${m.repo}", null);
            var j = null; try { j = JSON.parse(r.text); } catch(e) {}
            if (!j || j.Code !== 200) return JSON.stringify({ok:false, msg:(j && j.Message) || ("HTTP " + r.status)});
            var d = j.Data || {};
            return JSON.stringify({ok:true,
                chineseName:d.ChineseName||"", aigcType:d.AigcType||"",
                baseModel:d.BaseModel||"", subVision:d.SubVisionFoundation||"",
                downloads:d.Downloads||0, stars:d.Stars||0,
                storageSize:d.StorageSize||0,
                triggerWords:d.TriggerWords||"", license:d.License||"",
                description:String(d.Description||"").slice(0,400)});
        `;
        const r = await pageEval(body, 15000);
        if (r && r.ok) {
            setDetail(Object.assign({ repo: m.repo }, r));
        } else {
            setDetail({ repo: m.repo, error: (r && (r.msg || r.__error)) || "读取失败" });
        }
    }

    function visibleList() {
        return (items || []).filter(function (m) {
            if (familyOnly && !m.familyMatch) return false;
            if (taskFilter && (m.tasks || []).indexOf(taskFilter) < 0) return false;
            return true;
        });
    }

    // ---------- UI ----------
    function chips(list, activeId, onPick) {
        return ctx.UI.FlowRow({ runSpacing: 8 }, list.map(function (it) {
            const btn = ctx.UI.FilledTonalButton({
                text: it.label,
                compact: true,
                onClick: function () { onPick(it); }
            });
            btn.props.key = "chip_" + it.id;
            return btn;
        }));
    }

    function loginBanner() {
        if (loggedIn) return null;
        return ctx.UI.Card({}, [ctx.UI.Column({ padding: 10, spacing: 4 }, [
            ctx.UI.Text({ text: "① 在上方页面点「登录」完成魔搭账号登录", fontSize: 11 }),
            ctx.UI.Text({ text: "② 登录后点「检测登录状态」确认", fontSize: 11 }),
            ctx.UI.Text({ text: "③ 通过后点「开始搜索」进入列表", fontSize: 11 })
        ])]);
    }

    function webTopBar() {
        return ctx.UI.Column({ padding: 6, spacing: 4 }, [
            ctx.UI.Row({ spacing: 6 }, [
                ctx.UI.Text({ text: loggedIn ? "已登录✓" : "未登录", fontSize: 11 }),
                ctx.UI.Button({
                    text: checking ? "检测中" : "检测",
                    compact: true,
                    onClick: function () { checkLogin(false); }
                }),
                ctx.UI.Button({
                    text: "完成 →",
                    compact: true,
                    enabled: !checking,
                    onClick: function () { finishLogin(); }
                }),
                ctx.UI.TextButton({ text: "登录页", compact: true, onClick: function () { ctl().loadUrl(HOST + "/login").catch(function () {}); } }),
                ctx.UI.TextButton({ text: "找LoRA", compact: true, onClick: function () { ctl().loadUrl(HOST + "/models?Query=lora&SortBy=DownloadsCount").catch(function () {}); } })
            ])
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
        }
        rows.push(ctx.UI.Row({ spacing: 8 }, [
            ctx.UI.TextButton({ text: "网页打开", compact: true, onClick: function () {
                setMode("web");
                ctl().loadUrl(HOST + "/models/" + detail.repo).catch(function () {});
                setDetail(null);
            } }),
            ctx.UI.TextButton({ text: "关闭", compact: true, onClick: function () { setDetail(null); } })
        ]));
        return ctx.UI.Card({}, [ctx.UI.Column({ padding: 12, spacing: 5 }, rows)]);
    }

    function resultBody() {
        const list = visibleList();
        if (loading) {
            return ctx.UI.Box({ padding: 30, fillMaxWidth: true }, [
                ctx.UI.Column({ spacing: 10, fillMaxWidth: true }, [
                    ctx.UI.CircularProgressIndicator({}),
                    ctx.UI.Text({ text: "搜索中…", fontSize: 12 })
                ])
            ]);
        }
        if (list.length === 0) {
            return ctx.UI.Box({ padding: 20, fillMaxWidth: true }, [
                ctx.UI.Text({
                    text: items.length > 0
                        ? "筛选后没有结果，试试关掉「仅同族」。"
                        : "点上面「搜索」开始。要搜 IP 角色（如 nahida、原神）直接输入即可。",
                    fontSize: 12
                })
            ]);
        }
        const lazy = ctx.lazyItems(
            { key: "lora_list", itemCount: list.length, itemExtent: 88, initialItemCount: 8, variableExtent: true },
            function (i) {
                const node = itemCard(list[i]);
                node.props.key = "item_" + list[i].repo;
                return node;
            }
        );
        return ctx.UI.LazyColumn({ spacing: 8, content: lazy.content, viewport: lazy.viewport });
    }

    function nativeTopBar() {
        return ctx.UI.Column({ padding: 8, spacing: 6 }, [
            ctx.UI.Row({ spacing: 6 }, [
                ctx.UI.Text({ text: "魔搭 LoRA 助手", fontSize: 16, fontWeight: "700" }),
                ctx.UI.Text({ text: loggedIn ? "已登录 ✓" : "未登录", fontSize: 10 }),
                ctx.UI.Button({ text: "返回网页", compact: true, weight: 1, onClick: function () { setMode("web"); } })
            ]),
            ctx.UI.Row({ spacing: 6 }, [
                ctx.UI.TextField({
                    value: query,
                    onValueChange: setQuery,
                    placeholder: "搜模型名 / 标签 / IP 角色",
                    singleLine: true,
                    imeAction: "search",
                    onSubmitted: function () { doSearch(1); },
                    weight: 1
                }),
                ctx.UI.Button({ text: "搜索", compact: true, onClick: function () { doSearch(1); } })
            ]),
            ctx.UI.Row({ spacing: 6 }, [
                ctx.UI.TextButton({ text: "网页搜索", compact: true, onClick: webSearch }),
                ctx.UI.TextButton({ text: "下一页", compact: true, enabled: listOk(items), onClick: function () { doSearch(page + 1); } }),
                ctx.UI.Text({ text: total ? ("共 " + total + " · 第 " + page + " 页") : "", fontSize: 10, weight: 1 })
            ]),
            ctx.UI.Text({ text: "分类", fontSize: 10 }),
            chips(PRESETS, preset, function (it) {
                setPreset(it.id); setQuery(it.kw); doSearch(1);
            }),
            ctx.UI.Text({ text: "排序", fontSize: 10 }),
            chips(SORTS, sortBy, function (it) { setSortBy(it.id); doSearch(1); }),
            ctx.UI.Text({ text: "类型", fontSize: 10 }),
            chips(TASKS, taskFilter, function (it) { setTaskFilter(it.id); }),
            ctx.UI.Row({ spacing: 6 }, [
                ctx.UI.Switch({ checked: familyOnly, onCheckedChange: setFamilyOnly }),
                ctx.UI.Text({ text: "仅同族基座（Illustrious / SDXL）", fontSize: 10 })
            ]),
            errMsg ? ctx.UI.Card({}, [ctx.UI.Column({ padding: 10, spacing: 4 }, [
                ctx.UI.Text({ text: errMsg, fontSize: 11 }),
                ctx.UI.Button({ text: "去登录", compact: true, onClick: function () { setMode("web"); } })
            ])]) : null,
            detailCard()
        ].filter(Boolean));
    }

    function listOk(arr) { return (arr || []).length > 0; }

    // 布局策略：
    //  - WebView 始终 fillMaxSize 常驻底层（绝不被压成 1px，否则渲染暂停 JS 也停）
    //  - web 模式：只叠一个顶部工具栏（不透明、高度自适应），不遮挡网页主体
    //  - native 模式：叠一个全屏不透明面板，完整盖住 WebView
    const webMode = mode === "web";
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
            zIndex: 0,
            onPageFinished: function () {
                setPageReady(true);
            }
        }),
        webMode
            ? ctx.UI.Surface({
                fillMaxWidth: true,
                zIndex: 10,
                containerColor: ctx.MaterialTheme.colorScheme.surface
            }, webTopBar())
            : ctx.UI.Surface({
                fillMaxSize: true,
                zIndex: 20,
                containerColor: ctx.MaterialTheme.colorScheme.surface
            }, ctx.UI.Column({ fillMaxSize: true, spacing: 0 }, [
                nativeTopBar(),
                ctx.UI.Box({ weight: 1, fillMaxWidth: true }, [resultBody()])
            ]))
    ]);
}

exports.default = Screen;
