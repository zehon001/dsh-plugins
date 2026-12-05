# DSH Plugins

DeepSeek Harness 插件合集。

| 插件 | 用途 |
| --- | --- |
| [DSH Agent 桥接插件](plugins/dsh-agent-bridge/) | 通过私有 Unix socket 连接本机 PAO，也可为 Blueprint Studio 等本机工具提供回环 REST 和 SSE。 |

## 从插件市场安装

在 DSH 桌面版的「插件 → 发现 → 添加索引源」粘贴 Raw 地址，再安装 DSH Agent 桥接插件。首次使用时，可在「插件 → 已安装 → 实验性插件」启用「自定义插件索引」以显示「发现」。

[https://raw.githubusercontent.com/zehon001/dsh-plugins/main/marketplace.json](https://raw.githubusercontent.com/zehon001/dsh-plugins/main/marketplace.json)

连接 PAO 时，在「已安装 → DSH Agent 桥接插件」启用插件，打开相应组件的「配置」，开启「允许本机 PAO 连接」并保存。 [发现与握手](plugins/dsh-agent-bridge/README.md#本机发现与握手)

## 本地安装

克隆仓库后，可在目标 DSH profile 中安装本地插件。参见
[安装与配置](plugins/dsh-agent-bridge/README.md#安装)。

[marketplace.json](marketplace.json) 使用 Git 来源记录插件版本，固定到对应提交和插件路径。
仓库结构参考 [kadaliao/dsh-plugins](https://github.com/kadaliao/dsh-plugins)。
