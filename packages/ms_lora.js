/* METADATA
{
    "name": "ms_lora",
    "api_version": "2.0.1",
    "description": {
        "zh": "搜索与读取魔搭（ModelScope）上的 SDXL / LoRA 模型信息",
        "en": "Search and read SDXL / LoRA model metadata on ModelScope"
    },
    "enabledByDefault": true,
    "tools": [
        {
            "name": "ms_search",
            "description": {
                "zh": "按关键词搜索魔搭模型并在本地按 LoRA / SDXL 过滤",
                "en": "Search ModelScope models by keyword and filter LoRA / SDXL locally"
            },
            "parameters": [
                {
                    "name": "query",
                    "description": { "zh": "搜索关键词，例如 nahida / 原神 / anime", "en": "Search keyword" },
                    "type": "string",
                    "required": false
                },
                {
                    "name": "page",
                    "description": { "zh": "页码，从 1 开始", "en": "Page number starting at 1" },
                    "type": "number",
                    "required": false
                },
                {
                    "name": "page_size",
                    "description": { "zh": "每页条数，默认 30", "en": "Page size, default 30" },
                    "type": "number",
                    "required": false
                },
                {
                    "name": "only_lora",
                    "description": { "zh": "只返回 LoRA 类模型", "en": "Return LoRA models only" },
                    "type": "boolean",
                    "required": false
                }
            ]
        },
        {
            "name": "ms_detail",
            "description": {
                "zh": "读取单个魔搭模型的详情（基座模型、文件列表、体积）",
                "en": "Read detail of one ModelScope model"
            },
            "parameters": [
                {
                    "name": "repo",
                    "description": { "zh": "仓库全名，例如 spiritblossm11/nahida1", "en": "Full repo id" },
                    "type": "string",
                    "required": true
                }
            ]
        },
        {
            "name": "ms_files",
            "description": {
                "zh": "列出模型的文件及大小，用于挑选要下载的 safetensors",
                "en": "List model files with sizes"
            },
            "parameters": [
                {
                    "name": "repo",
                    "description": { "zh": "仓库全名", "en": "Full repo id" },
                    "type": "string",
                    "required": true
                },
                {
                    "name": "revision",
                    "description": { "zh": "分支，默认 master", "en": "Revision, default master" },
                    "type": "string",
                    "required": false
                }
            ]
        }
    ]
}
*/

/// <reference path="../../types/index.d.ts" />

const API = "https://www.modelscope.cn";

function httpJson(path, opts) {
    const options = opts || {};
    return Tools.Net.http({
        url: API + path,
        method: options.method || "GET",
        headers: Object.assign(
            {
                "Accept": "application/json",
                "User-Agent": "Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/120 Mobile Safari/537.36"
            },
            options.headers || {}
        ),
        body: options.body || undefined,
        validateStatus: true
    });
}

function parseBody(resp) {
    let text = "";
    if (resp && typeof resp === "object") {
        text = resp.content || resp.body || resp.text || "";
    } else if (typeof resp === "string") {
        text = resp;
    }
    if (!text) return null;
    try {
        return JSON.parse(text);
    } catch (e) {
        return null;
    }
}

// 粗略判断是不是 LoRA / SDXL 系模型
function classify(item) {
    const name = String(item.Name || item.name || "").toLowerCase();
    const path = String(item.Path || item.path || "").toLowerCase();
    const task = JSON.stringify(item.Tasks || item.Task || "").toLowerCase();
    const tags = JSON.stringify(item.Tags || "").toLowerCase();
    const blob = [name, path, task, tags].join(" ");

    const isLora = /lora/.test(blob);
    const isSdxl = /sdxl|illustrious|pony|noobai|sd_?xl/.test(blob);
    return { isLora, isSdxl, isAnime: /anime|illustrious|pony|noobai/.test(blob) };
}

async function ms_search(params) {
    const query = params.query || "";
    const page = Number(params.page || 1);
    const page_size = Number(params.page_size || 30);

    const body = JSON.stringify({
        PageNumber: page,
        PageSize: page_size,
        Name: query,
        SortBy: "Default",
        Target: "",
        SingleCriterion: ""
    });

    const resp = await httpJson("/api/v1/models", { method: "POST", body: body });
    const json = parseBody(resp);

    if (!json) {
        return {
            success: false,
            message: "接口无响应或返回非 JSON，可能需要在插件侧边栏内登录魔搭",
            raw_status: resp && resp.statusCode
        };
    }

    if (json.Code !== 200) {
        return {
            success: false,
            code: json.Code,
            message: json.Message || "魔搭接口返回错误",
            hint: json.Code === 10010101003
                ? "该接口需要登录。请打开插件侧边栏，在网页里登录魔搭后再试；AI 工具侧可改用 ms_detail / ms_files 读取公开模型。"
                : undefined
        };
    }

    const data = json.Data || {};
    const models = data.Models || data.Model || data.List || [];
    const list = models.map(function (m) {
        const c = classify(m);
        return {
            name: (m.Path || m.Owner ? (m.Path ? m.Path + "/" : "") + (m.Name || "") : m.Name) || "",
            repo: m.Path && m.Name ? m.Path + "/" + m.Name : (m.Name || ""),
            downloads: m.Downloads || 0,
            likes: m.Stars || m.Likes || 0,
            updated: m.LastUpdatedTime || m.UpdatedAt || "",
            tasks: m.Tasks || [],
            is_lora: c.isLora,
            is_sdxl: c.isSdxl
        };
    }).filter(function (x) {
        return params.only_lora ? x.is_lora : true;
    });

    return {
        success: true,
        total: data.TotalCount || list.length,
        page: page,
        page_size: page_size,
        count: list.length,
        models: list
    };
}

async function ms_detail(params) {
    const repo = String(params.repo || "").trim();
    if (!repo || repo.indexOf("/") < 0) {
        return { success: false, message: "repo 需形如 owner/name，例如 spiritblossm11/nahida1" };
    }
    const resp = await httpJson("/api/v1/models/" + repo);
    const json = parseBody(resp);
    if (!json || json.Code !== 200) {
        return { success: false, code: json && json.Code, message: (json && json.Message) || "读取失败" };
    }
    const d = json.Data || {};
    return {
        success: true,
        repo: repo,
        name: d.Name,
        chinese_name: d.ChineseName,
        aigc_type: d.AigcType,
        aigc_attributes: d.AigcAttributes,
        downloads: d.Downloads,
        stars: d.Stars,
        updated: d.LastUpdatedTime,
        license: d.License,
        tasks: d.Tasks,
        tags: d.Tags,
        readme_hint: (d.ReadMeContent || "").slice(0, 1500)
    };
}

async function ms_files(params) {
    const repo = String(params.repo || "").trim();
    const revision = String(params.revision || "master").trim();
    if (!repo || repo.indexOf("/") < 0) {
        return { success: false, message: "repo 需形如 owner/name" };
    }
    const resp = await httpJson(
        "/api/v1/models/" + repo + "/repo/files?Revision=" + encodeURIComponent(revision) + "&Recursive=true"
    );
    const json = parseBody(resp);
    if (!json || json.Code !== 200) {
        return { success: false, code: json && json.Code, message: (json && json.Message) || "读取文件列表失败" };
    }
    const files = (json.Data && json.Data.Files) || [];
    return {
        success: true,
        repo: repo,
        revision: revision,
        total: files.length,
        files: files.map(function (f) {
            return {
                name: f.Path || f.Name,
                size: f.Size,
                size_mb: f.Size ? Math.round((f.Size / 1048576) * 10) / 10 : 0
            };
        })
    };
}

function wrap(fn) {
    return async function (params) {
        return await fn(params || {});
    };
}

exports.ms_search = wrap(ms_search);
exports.ms_detail = wrap(ms_detail);
exports.ms_files = wrap(ms_files);
