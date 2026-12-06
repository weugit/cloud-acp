# T3 Code Windows 配置示例

按[安装指南](../docs/install.md)下载并解压 Windows x64 便携包。假设解压到 `C:\Tools\Cloud ACP`，在 T3 的「本地 ACP 命令」中填写以下值。

| 字段 | 内容 |
| --- | --- |
| 可执行文件 | `C:\Tools\Cloud ACP\node.exe` |
| 参数 1 | `C:\Tools\Cloud ACP\dist\src\cli.js` |
| 参数 2 | `--vendor` |
| 参数 3 | `smart-router` |

要直连某家云服务，将参数 3 换成对应的[后端 ID](../README.md#三9-个可用提供方--vendor-参数)。Windows 便携包可以直接启动 `node.exe`，路径有空格时直接输入整行。

旧版 npm 安装的 `npx.cmd` 需要 shell。已经通过 npm 安装且暂未切换到便携包时，应在 T3 填 Node 的绝对路径，并把包入口脚本作为首个独立参数。
