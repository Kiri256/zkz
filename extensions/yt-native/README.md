# yt Native

让真源工作区保持 UTF-8，仓库中的文件继续使用原来的 GBK、ASCII 或 UTF-8 编码。

## 功能

| 位置 | 编码与用途 |
| --- | --- |
| 编辑器和 Agent 工作区 | UTF-8，可直接编辑和搜索 |
| Git 仓库对象 | 保留文件原编码 |
| `.yt/keil-native/` | 供 Keil 编译的仓库编码副本 |

扩展在 Git 检出时把源文件转换为 UTF-8，在暂存和提交时转换回原编码。编码按文件记录在本地 `.yt/run/encoding-table.json`，不写入仓库。

## 使用

打开真源并确认工作区干净后，启用过滤器即可正常工作。

- **过滤器 开 / 关**：启用或停用编码转换。关闭时工作区恢复为 Git 仓库编码，未提交修改保留。
- **刷新编码表**：在换分支、重命名或编码异常后重新建立编码映射。
- **同步 Keil 编烧树**：把当前真源完整写入 `.yt/keil-native/`，包括 `H750/` 下的工程目录；库目录使用链接。
- **开关本地配置**：让 `native.paths` 中列出的文件只保留本机修改，不出现在普通 Git 差异中。
- **恢复本地配置**：恢复未完成操作留下的本地配置副本。

状态栏显示过滤器开关、编码表和编码异常数量。状态中显示已修改但补丁为空时，通常表示工作区编码与索引编码不一致。

## 命令

| 命令 | 用途 |
| --- | --- |
| `yt-native.enable` | 启用过滤器并建立编码表 |
| `yt-native.disable` | 停用过滤器并恢复仓库编码 |
| `yt-native.refreshTable` | 刷新编码表 |
| `yt-native.syncKeilTree` | 同步 Keil 编烧树 |
| `yt-native.toggleLocalConfig` | 开关本地配置保护 |
| `yt-native.recoverLocal` | 恢复本地配置快照 |

提交和推送前会检查编码不一致的文件，并阻止错误编码写入仓库。

## Git 子模块

产品仓存在 `.gitmodules` 时，扩展会把产品仓和所有已初始化子模块当作独立 Git 仓库处理。

- 启用和关闭过滤器会同步应用于每个子模块仓库，各自维护 `.yt/run/` 编码表、Git 配置和钩子。
- 文件审计按文件最近的 Git 仓库根判断跟踪状态，`process_screw/yt_screw.c` 会在 `process_screw` 仓库内提交，不按产品仓路径判断。
- Keil 编烧树会收录子模块源码，并按子模块自己的编码表写回原编码。
- `yt_native_status` 返回各子模块实际提交、Gitlink、脏状态，以及子模块自己的过滤器状态。

## MCP

扩展提供 `yt-native` MCP：

| 工具 | 用途 |
| --- | --- |
| `yt_native_status` | 返回过滤器、编码表、异常文件和编烧树状态 |
| `yt_preflight` | 统一任务入口；`stage=before-edit/after-edit/pre-delivery/diagnose` 分别返回安全编辑与影响候选、刷新构建建议、交付一致性和错误归属证据；每条建议带工具、参数、证据和工作区修订 |
| `yt_native_file_status` | 判断单个文件能否安全编辑和提交 |
| `yt_native_check_files` | 模拟编码往返并报告会丢失的字符 |

`native.enabled` 未开启时，上述 MCP 工具直接返回 `skipped=true`，不读取编码表或工作区快照。

状态和文件审计 MCP 默认返回摘要，使用 `detail=full` 查看完整问题清单、编码模拟和文件内容明细。批量检查摘要最多展开 20 个需关注文件和 40 条告警，其余数量通过 `omittedAttentionFiles`、`warningsOmitted` 和截断标记返回。

## 设置

设置位于 `.yt/settings.jsonc`：

- `native.enabled`：是否启用过滤器。
- `native.glob`：参与编码转换的文件模式，默认 `*.c,*.h`。
- `native.local`：是否启用本地配置保护。
- `native.paths`：本地配置路径列表。
- `lists.libraryDirNames`：库目录列表，这些目录不进行编码转换。

## 限制

- 只转换配置的源文件类型，不处理工程文件及其他二进制文件。
- 库目录不经过过滤器，不能像普通真源一样直接用 UTF-8 写入。
- 没有在当前编辑器启用过滤器时，真源可能是原始 GBK；此时不要按 UTF-8 批量改写。
- 切换分支或修改编码规则后，应刷新编码表再继续编辑。

## 共享状态字段

`yt_native_status` 等只读状态结果统一携带 `workspaceRevision`、`generatedAt`、`cached` 和 `partial`。传 `detail=full` 时增加 `gitRevision`、`encodingRevision`、`codeRevision` 和 `buildRevision`。缓存命中保持首次生成时间；构建、读取或快照不完整时保留原结果并标记 `partial=true`。
