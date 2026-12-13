const Screen = require("./ui/index.ui.js").default;

function registerToolPkg() {
    // 注册 UI 路由
    ToolPkg.registerUiRoute({
        id: "ms_lora_ui",
        runtime: "compose_dsl",
        screen: Screen,
        title: { zh: "魔搭 LoRA 助手", en: "ModelScope LoRA", default: "ModelScope LoRA" }
    });

    // 挂到主侧边栏
    ToolPkg.registerNavigationEntry({
        id: "ms_lora_sidebar",
        route: "toolpkg:com.operit.modelscope_lora:ui:ms_lora_ui",
        surface: "main_sidebar_plugins",
        icon: "Search",
        order: 10,
        title: { zh: "魔搭 LoRA", en: "ModelScope LoRA", default: "ModelScope LoRA" }
    });

    // 同时挂到工具箱，方便从工具页进入
    ToolPkg.registerToolboxUiModule({
        id: "ms_lora_toolbox",
        runtime: "compose_dsl",
        screen: Screen,
        params: {},
        title: { zh: "魔搭 LoRA 助手", en: "ModelScope LoRA", default: "ModelScope LoRA" }
    });

    return true;
}

exports.registerToolPkg = registerToolPkg;
