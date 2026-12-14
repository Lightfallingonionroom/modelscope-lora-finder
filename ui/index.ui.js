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
    const [zoom, setZoom] = ctx.useState("zoom", 75);
    const [account, setAccount] = ctx.useState("account", "");
    const [password, setPassword] = ctx.useState("pwd", "");
    const [showCred, setShowCred] = ctx.useState("showCred", false);

    const webRef = ctx.useRef("ctl", null);

    function ctl() {
        if (!webRef.current) {
            webRef.current = ctx.createWebViewController("ms_webview");
        }
        return webRef.current;
    }

    // ---------- 注入 + 轮询（绕开 evaluateJavascript 不 await Promise 的限制）----------
    // body: async 函数体，可用内建 __req()，必须 return 字符串或对象
    //
    // 关键教训：evaluateJavascript 的返回值形态不保证是原始字符串，
    // 直接 String() 一个对象只会得到 "[object Object]"，把真实信息全吞掉。
    // 因此统一用 JSON.stringify(...) 作为探针，并把返回值当「对象或字符串」双路解析。
    const PROBE = "JSON.stringify({" +
        "init:window.__ms_init===true," +
        "e:(typeof window.__ms_err==='string'?window.__ms_err:'')," +
        "r:(typeof window.__ms_res==='string'?window.__ms_res:'')," +
        "tr:typeof window.__ms_res" +
        "})";

    // 解析 evaluateJavascript 的返回值：可能是已 decode 的对象，也可能是 JSON 字符串（或再套一层引号）
    function decodeProbe(raw) {
        if (raw === undefined || raw === null) return null;
        if (typeof raw === "object") return raw;
        let s = String(raw);
        if (!s) return null;
        // 去掉可能的 JSON 字符串外层引号
        if (s.length > 1 && s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') {
            try { s = JSON.parse(s); } catch (e) { return null; }
            if (typeof s === "object") return s;
        }
        try {
            const v = JSON.parse(s);
            return typeof v === "object" ? v : null;
        } catch (e) {
            return null;
        }
    }

    async function pollProbe() {
        try {
            const raw = await ctl().evaluateJavascript(PROBE);
            return decodeProbe(raw);
        } catch (e) {
            return null;
        }
    }

    async function pageEval(body, timeoutMs) {
        const limit = timeoutMs || 8000;

        // 第一步：注入，并立刻验证脚本是否真的被执行
        try {
            await ctl().evaluateJavascript(
                "window.__ms_init=false;window.__ms_res=null;window.__ms_err=null;" +
                "(async function(){" +
                "  var __req = function(method, url, body) {" +
                "    return new Promise(function(resolve) {" +
                "      var x = new XMLHttpRequest();" +
                "      x.open(method, url, true);" +
                "      x.withCredentials = true;" +
                "      x.setRequestHeader('Accept','application/json');" +
                "      if (body) x.setRequestHeader('Content-Type','application/json');" +
                "      x.timeout = 20000;" +
                "      x.onload = function(){ resolve({status:x.status, text:String(x.responseText||'')}); };" +
                "      x.onerror = function(){ resolve({status:-1, text:'network_error'}); };" +
                "      x.ontimeout = function(){ resolve({status:-2, text:'timeout'}); };" +
                "      x.onabort = function(){ resolve({status:-4, text:'abort'}); };" +
                "      try { x.send(body || null); } catch(err) { resolve({status:-3, text:'send_error:'+String(err)}); }" +
                "    });" +
                "  };" +
                "  window.__ms_init = true;" +
                "  try {" +
                "    var __v = await (async function(){" + body + "})();" +
                "    window.__ms_res = (typeof __v === 'string') ? __v : JSON.stringify(__v);" +
                "  } catch(e) {" +
                "    window.__ms_err = (function(err){" +
                "      try {" +
                "        if (err && err.message) return String(err.message);" +
                "        if (err && err.stack) return String(err.stack).slice(0,200);" +
                "        try { return JSON.stringify(err); } catch(e2) { return Object.prototype.toString.call(err); }" +
                "      } catch(e3) { return 'unserializable_error'; }" +
                "    })(e);" +
                "  }" +
                "})();"
            );
        } catch (e) {
            return { __error: "注入失败：" + String((e && e.message) || e) };
        }

        // 第二步：轮询探针
        let waited = 0;
        let everInit = false;
        while (waited < limit) {
            await Tools.System.sleep(200);
            waited += 200;
            const p = await pollProbe();
            if (!p) continue;
            if (p.init) everInit = true;
            if (p.e) return { __error: p.e };
            if (p.r) {
                try {
                    return JSON.parse(p.r);
                } catch (e) {
                    return { __raw: p.r.slice(0, 300) };
                }
            }
        }

        // 超时：区分「脚本没跑」和「跑了但没结果」
        if (!everInit) {
            return { __error: "脚本未生效（__ms_init 未置位）：WebView 可能未就绪或已停止渲染" };
        }
        return { __error: "超时（" + limit + "ms）：脚本已执行但请求未返回" };
    }

    // evaluateJavascript 可能返回 JSON 转义字符串（带首尾引号）
    function stripQuotes(s) {
        if (s && s.length > 1 && s.charAt(0) === '"' && s.charAt(s.length - 1) === '"') {
            try { return JSON.parse(s); } catch (e) { return s; }
        }
        return s;
    }

    // ---------- 接口探测：在页面内主动试打候选端点，回显真实响应 ----------
    async function sniffApi() {
        setChecking(true);
        setErrMsg("");
        const lines = [];
        try {
            // 先让页面处于同源环境
            const href = decodeProbe(await ctl().evaluateJavascript("JSON.stringify({u:location.href})"));
            if (!href || String(href.u || "").indexOf("modelscope.cn") < 0) {
                try { await ctl().loadUrl(HOST + "/models"); } catch (e) {}
                await Tools.System.sleep(4000);
            }

            // 携带完整 AIGC 模型库参数的候选请求
            const r = await pageEval(`
                var results = [];
                var payload = {
                    pageSize: 30,
                    pageNumber: 1,
                    filter: "all",
                    SingleCriterion: [],
                    modelType: "",
                    modelName: "lora",
                    subVisionFoundation: "",
                    SortBy: "AigcDefault",
                    tag: "",
                    publishTime: ""
                };
                var body = JSON.stringify(payload);

                var tried = [
                    ["POST", "/api/v1/models"],
                    ["POST", "/api/v1/models/list"],
                    ["POST", "/api/v1/dolphin/models"],
                    ["POST", "/api/v1/models/search"],
                    ["POST", "/api/v1/explore/models"]
                ];
                for (var i = 0; i < tried.length; i++) {
                    var m = tried[i][0], u = tried[i][1];
                    var a = await __req(m, u, body);
                    var j = null; try { j = JSON.parse(a.text); } catch(e) {}
                    results.push({
                        url: u,
                        status: a.status,
                        code: (j && j.Code) || null,
                        msg: (j && j.Message) || String(a.text).slice(0, 60),
                        hasModels: !!(j && j.Models),
                        n: (j && j.Models) ? j.Models.length : 0
                    });
                }
                return JSON.stringify({ ok: true, results: results });
            `, 40000);

            if (r && r.ok) {
                const rs = r.results || [];
                rs.forEach(function (x) {
                    lines.push(
                        x.url + "\n  " + x.status +
                        (x.code ? (" / " + x.code) : "") +
                        (x.hasModels ? (" ✓ 拿到 " + x.n + " 条") : (" " + String(x.msg || "").slice(0, 40)))
                    );
                });
                const hit = rs.filter(function (x) { return x.hasModels; })[0];
                if (hit) {
                    lines.unshift("★ 可用端点：" + hit.url);
                }
            } else {
                lines.push("探测失败：" + ((r && (r.__error || r.__raw)) || "无返回"));
            }
        } catch (e) {
            lines.push("异常：" + String((e && e.message) || e));
        }
        setChecking(false);
        const text = lines.join("\n");
        setErrMsg(text.replace(/\n/g, " ｜ "));
        await ctx.showToast(text.slice(0, 800));
    }

    // ---------- 代填登录（本地保存账号密码，一键填入登录页表单）----------
    // 说明：魔搭登录走阿里系 hasLogin iframe，没有可直调的纯密码接口，
    // 所以这里做「代填」——把账号密码自动写进页面输入框，你只需点一下登录按钮。
    async function fillLoginForm() {
        setChecking(true);
        setErrMsg("");
        const r = await pageEval(`
            var acc = ${JSON.stringify(account || "")};
            var pwd = ${JSON.stringify(password || "")};
            if (!acc || !pwd) return JSON.stringify({ ok:false, msg:"请先在插件里填写账号和密码" });

            // 递归穿透 iframe 找输入框
            function collectInputs(doc, out) {
                try {
                    var els = doc.querySelectorAll("input");
                    for (var i = 0; i < els.length; i++) out.push(els[i]);
                    var fr = doc.querySelectorAll("iframe");
                    for (var j = 0; j < fr.length; j++) {
                        try { if (fr[j].contentDocument) collectInputs(fr[j].contentDocument, out); } catch(e) {}
                    }
                } catch(e) {}
                return out;
            }

            var inputs = collectInputs(document, []);
            if (inputs.length === 0) return JSON.stringify({ ok:false, msg:"页面上没找到输入框，请等页面加载完再试" });

            // 分类：密码框 / 账号框
            var pwdEl = null, accEl = null;
            for (var k = 0; k < inputs.length; k++) {
                var it = inputs[k];
                var t = String(it.type || "").toLowerCase();
                var ph = String(it.placeholder || "") + String(it.name || "") + String(it.id || "");
                if (t === "password") { pwdEl = it; continue; }
                if (/账号|手机|邮箱|account|user|phone|mail|login/i.test(ph) && !accEl) accEl = it;
            }
            if (!accEl) {
                for (var m = 0; m < inputs.length; m++) {
                    var tt = String(inputs[m].type || "").toLowerCase();
                    if (tt === "text" || tt === "tel" || tt === "email") { accEl = inputs[m]; break; }
                }
            }
            if (!accEl) return JSON.stringify({ ok:false, msg:"没找到账号输入框" });
            if (!pwdEl) return JSON.stringify({ ok:false, msg:"没找到密码框，可能需要先点『密码登录』" });

            // React 受控组件必须用原生 setter + 派发 input 事件
            function setVal(el, val) {
                var proto = el.tagName === "TEXTAREA" ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
                var desc = Object.getOwnPropertyDescriptor(proto, "value");
                if (desc && desc.set) desc.set.call(el, val); else el.value = val;
                el.dispatchEvent(new Event("input", { bubbles: true }));
                el.dispatchEvent(new Event("change", { bubbles: true }));
            }
            accEl.focus();
            setVal(accEl, acc);
            pwdEl.focus();
            setVal(pwdEl, pwd);
            setVal(pwdEl, pwd);

            return JSON.stringify({ ok:true, acc: accEl.value, pwdLen: String(pwdEl.value).length });
        `, 15000);

        setChecking(false);
        if (r && r.ok) {
            setErrMsg("已代填账号密码，请点页面上的「登录」按钮");
            await ctx.showToast("已填入账号密码，点页面上的登录按钮即可");
        } else {
            const msg = (r && (r.msg || r.__error)) || "代填失败";
            setErrMsg(msg);
            await ctx.showToast(msg);
        }
        return r;
    }

    // 环境自检：明确告诉你 WebView 的 JS / Cookie 到底是什么状态
    async function selfTest() {
        setChecking(true);
        const lines = [];

        // 1) 基础：JS 能否执行
        let jsOk = false;
        try {
            const raw = await ctl().evaluateJavascript("JSON.stringify({v: 1+1, u: location.href, t: document.title})");
            const p = decodeProbe(raw);
            if (p && p.v === 2) {
                jsOk = true;
                lines.push("JS 执行：正常");
                lines.push("当前页：" + String(p.u || "").slice(0, 70));
            } else {
                lines.push("JS 执行：返回异常 " + JSON.stringify(p).slice(0, 80));
            }
        } catch (e) {
            lines.push("JS 执行：抛错 " + String((e && e.message) || e));
        }

        // 2) 可见 Cookie（HttpOnly 的读不到，这是正常的）
        if (jsOk) {
            try {
                const raw = await ctl().evaluateJavascript("JSON.stringify({c: document.cookie||''})");
                const p = decodeProbe(raw);
                const ck = (p && p.c) || "";
                lines.push("可见 Cookie：" + (ck ? (ck.slice(0, 80) + "…") : "(空，可能是 HttpOnly)"));
            } catch (e) {}
        }

        // 3) 真实请求：同一个页面里 XHR 是否能通
        if (jsOk) {
            const r = await pageEval(`
                var a = await __req("POST", "/api/v1/models", JSON.stringify({PageNumber:1,PageSize:1,Name:"",SortBy:"Default",Target:"",SingleCriterion:""}));
                var j = null; try { j = JSON.parse(a.text); } catch(e) {}
                return JSON.stringify({status:a.status, code:(j&&j.Code)||null, msg:(j&&j.Message)||String(a.text).slice(0,60)});
            `, 25000);
            if (r && r.status) {
                lines.push("接口探测：HTTP " + r.status + (r.code ? (" / Code " + r.code) : ""));
                if (r.status === 200 && r.code === 200) {
                    setLoggedIn(true);
                    lines.push("结论：已登录，可以搜索 ✓");
                } else if (r.code === 10010101003 || r.status === 401) {
                    lines.push("结论：请求发出去了，但服务端认为未登录");
                } else {
                    lines.push("结论：" + (r.msg || "未知"));
                }
            } else {
                lines.push("接口探测：失败 " + ((r && r.__error) || "无返回"));
            }
        }

        setChecking(false);
        const text = lines.join("\n");
        setErrMsg(text.replace(/\n/g, " ｜ "));
        await ctx.showToast(text);
        return jsOk;
    }

    // 检查登录状态：多接口探测，找到能证明"已登录"的那个
    const CHECK_BODY = `
        var probes = [];
        // 1) 用户信息（最可靠，登录后返回真实用户名）
        var b = await __req("GET", "/api/v1/users/current", null);
        var jb = null; try { jb = JSON.parse(b.text); } catch(e) {}
        var uname = jb && jb.Data && (jb.Data.UserName || jb.Data.Name || jb.Data.NickName);
        probes.push({name:"users", status:b.status, code: jb && jb.Code,
                     msg: (uname && uname !== "current") ? uname : (jb && jb.Message)});
        if (jb && jb.Code === 200 && uname && uname !== "current") {
            return JSON.stringify({ok:true, via:"users", name:uname});
        }

        // 2) 模型详情（公开接口，能证明网络与 Cookie 通道正常）
        var c = await __req("GET", "/api/v1/models/spiritblossm11/nahida1", null);
        var jc = null; try { jc = JSON.parse(c.text); } catch(e) {}
        probes.push({name:"detail", status:c.status, code: jc && jc.Code, msg: jc && jc.Message});
        if (jc && jc.Code === 200) {
            return JSON.stringify({ok:true, via:"detail"});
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

    // 搜索：走 AIGC 模型库接口（已从魔搭前端 chunk 挖出真实参数结构）
    async function doSearch(pageNo) {
        const p = pageNo || 1;
        setLoading(true);
        setErrMsg("");
        const payload = JSON.stringify({
            pageSize: 30,
            pageNumber: p,
            filter: "all",
            SingleCriterion: [],
            modelType: "",
            modelName: query || "",
            subVisionFoundation: "",
            SortBy: sortBy === "Default" ? "AigcDefault" : sortBy,
            tag: "",
            publishTime: ""
        });
        const body = `
            var tried = ["/api/v1/models/aigc", "/api/v1/models"];
            var last = null;
            for (var i = 0; i < tried.length; i++) {
                var r = await __req("POST", tried[i], ${JSON.stringify(payload)});
                var j = null; try { j = JSON.parse(r.text); } catch(e) {}
                last = { url: tried[i], status: r.status, json: j, raw: String(r.text).slice(0,150) };
                if (j && j.Code === 200) {
                    var d = j.Data || {};
                    var list = j.Models || d.Models || d.Model || d.List || [];
                    var total = j.TotalCount || d.TotalCount || list.length;
                    return JSON.stringify({
                        ok: true, via: tried[i], total: total,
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
                }
                // 401 说明登录态失效，不必再试下一个
                if (j && j.Code === 10010101003) break;
            }
            return JSON.stringify({
                ok: false,
                url: last && last.url,
                status: last && last.status,
                code: last && last.json && last.json.Code,
                msg: (last && last.json && last.json.Message) || (last && last.raw) || ""
            });
        `;
        const r = await pageEval(body, 30000);
        setLoading(false);
        if (!r || r.ok !== true) {
            if (r && r.code === 10010101003) {
                setLoggedIn(false);
                setErrMsg("未登录或登录已过期。请在网页里登录后再试。");
            } else {
                setErrMsg("搜索失败：" + ((r && (r.msg || r.raw || r.__error)) || "未知") +
                    (r && r.status ? (" (HTTP " + r.status + " " + (r.url || "") + ")") : ""));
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
        const bar = ctx.UI.Row({ paddingHorizontal: 6, paddingVertical: 3, spacing: 4 }, [
            ctx.UI.TextButton({
                text: checking ? "…" : "自检",
                compact: true,
                onClick: function () { selfTest(); }
            }),
            ctx.UI.TextButton({
                text: "完成→",
                compact: true,
                enabled: !checking,
                onClick: function () { finishLogin(); }
            }),
            ctx.UI.TextButton({
                text: "登录页",
                compact: true,
                onClick: function () { ctl().loadUrl(HOST + "/login").catch(function () {}); }
            }),
            ctx.UI.TextButton({
                text: "代填",
                compact: true,
                onClick: function () { setShowCred(!showCred); }
            }),
            ctx.UI.TextButton({
                text: "－",
                compact: true,
                onClick: async function () {
                    const z = Math.max(40, (zoom || 75) - 15);
                    setZoom(z);
                    try { await ctl().evaluateJavascript("document.body.style.zoom='" + (z / 100) + "'"); } catch (e) {}
                }
            }),
            ctx.UI.TextButton({
                text: "＋",
                compact: true,
                onClick: async function () {
                    const z = Math.min(150, (zoom || 75) + 15);
                    setZoom(z);
                    try { await ctl().evaluateJavascript("document.body.style.zoom='" + (z / 100) + "'"); } catch (e) {}
                }
            })
        ]);

        if (!showCred) return bar;

        // 账号密码面板（仅在展开时占用空间，平时不遮挡网页）
        return ctx.UI.Column({ spacing: 4, padding: 6 }, [
            bar,
            ctx.UI.Row({ spacing: 4 }, [
                ctx.UI.TextField({
                    value: account,
                    onValueChange: setAccount,
                    placeholder: "手机号/账号",
                    singleLine: true,
                    weight: 1
                }),
                ctx.UI.TextField({
                    value: password,
                    onValueChange: setPassword,
                    placeholder: "密码",
                    singleLine: true,
                    isPassword: true,
                    weight: 1
                }),
                ctx.UI.Button({
                    text: "填入",
                    compact: true,
                    onClick: function () { fillLoginForm(); }
                })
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
            useWideViewPort: false,
            loadWithOverviewMode: false,
            textZoom: zoom,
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
                // 进入页面后立即应用缩放
                try {
                    ctl().evaluateJavascript("document.body.style.zoom='" + (zoom / 100) + "'").catch(function () {});
                } catch (e) {}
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
