# RTOS Views 本地补丁

本机安装的 `mcu-debug.rtos-views` 0.0.18 增加了一项错误结果过滤，用于在工程未启用可选 FreeRTOS 宏时继续收集任务信息。

## 原因

H750 固件没有启用可选的 `configQUEUE_REGISTRY_SIZE`，因此 AXF 中不存在 `xQueueRegistry`。任务列表所需的 `uxCurrentNumberOfTasks`、`pxReadyTaskLists` 等符号都存在，任务数据本身正常。

RTOS Views 0.0.18 刷新时仍会查询 `xQueueRegistry`。Cortex-Debug 在 `hover` 上下文下对不存在的变量返回 `<error>`，但 RTOS Views 把这个字符串误当成有效变量，并继续读取其子变量，最终抛出：

```text
Failed to get variable reference for xQueueRegistry
```

该异常中止了整个 `FreeRTOS.refresh()`，界面因此显示“Unable to collect full RTOS information”。问题不在 J-Link、复位、DWT 或 FreeRTOS 任务损坏。

## 修改

修改文件 `dist/extension.js` 中的 `RTOSVarHelper.tryInitOrUpdate()`。在变量求值并保存到 `this.value`、`this.varReference` 后，增加如下判断：

```js
if (typeof this.value === "string" && (this.value === "<error>" || this.value.startsWith("<-"))) {
  this.value = void 0;
  this.varReference = 0;
}
```

当求值结果为 `<error>` 或以 `<-` 开头的字符串时，将其视为无值，并把变量引用设为 `0`。

## 效果

- `xQueueRegistry` 等可选变量会被视为不存在，刷新时跳过。
- `uxCurrentNumberOfTasks` 等必要变量仍正常读取。
- 缺少必要变量时仍会失败，不会误判为 FreeRTOS。

修改后已实际显示 7 个任务。固件没有改动，不需要重新编译或烧录。栈使用量、运行时间和队列信息仍显示 `???`，因为固件未启用对应可选宏，不影响任务状态查看。

## 本机应用范围

| 编辑器 | 已安装文件 | 状态 |
| --- | --- | --- |
| VS Code | `%USERPROFILE%\.vscode\extensions\mcu-debug.rtos-views-0.0.18\dist\extension.js` | 已应用 |
| Cursor | `%USERPROFILE%\.cursor\extensions\mcu-debug.rtos-views-0.0.18-universal\dist\extension.js` | 已应用 |

两份文件的 `tryInitOrUpdate()` 中，新增判断当前位于第 1448 行。这是对已安装扩展的本地补丁，不在 zkz 仓库的扩展源码中；扩展升级或重装后可能被覆盖，届时需要按新版文件重新确认。
