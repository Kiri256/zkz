'use strict';

const vscode = require('vscode');
const ifdefFold = require('./ifdef_fold');
const status = require('./status');
const cacheAdmin = require('./cache_admin');
const resultCompactor = require('./result_compactor');
const loadShared = require('./load_shared');
const { resolvePair } = loadShared('pair');
const { restoreCmsis } = require('./cmsis');

function activate(context) {
  status.activate(context);
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.restoreCmsisInclude', async () => {
    try {
      const root = resolvePair().root;
      const result = restoreCmsis(root);
      void loadShared('notice').showNotice(result.skipped
        ? 'CMSIS Include 已存在，未改动工作区'
        : 'CMSIS Include 已恢复到工作区（未暂存、未提交）');
      return result;
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      void loadShared('notice').showFailure(msg);
    }
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.pruneCaches', (args) => {
    try {
      const result = cacheAdmin.pruneCaches(resolvePair().root, args || {});
      const removed = (result.caches || []).reduce((sum, item) => sum + (Number(item.removed) || 0), 0) +
        (Number(result.jobsRemoved) || 0);
      void loadShared('notice').showNotice('缓存已裁剪，删除 ' + removed + ' 项');
      return result;
    } catch (e) {
      const msg = String(e && e.message ? e.message : e);
      void loadShared('notice').showFailure(msg);
      return null;
    }
  }));
  const ensureSettings = () => {
    try { loadShared('yt_settings').ensure(resolvePair().root); } catch (_) { /* unpaired */ }
  };
  ensureSettings();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(ensureSettings));
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.agentContext', (args) => {
    return require('./agent_tools').getCodeContextToolAsync(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.agentImpact', (args) => {
    return require('./agent_tools').checkImpactTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.agentMacroImpact', (args) => {
    return require('./agent_tools').macroImpactTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.agentCheckCpp', (args) => {
    return require('./agent_tools').verifyCppTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.agentArmccPlan', (args) => {
    return require('./armcc_plan').buildArmccPlan(resolvePair().root, args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.agentTargetInputs', (args) => {
    return require('./agent_tools').targetInputsTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('yt-code.agentSymbolImpact', (args) => {
    return require('./agent_tools').symbolImpactTool(args || {});
  }));
  ifdefFold.activate(context, { commandPrefix: 'yt-code' });
  void vscode.commands.executeCommand('setContext', 'ytCode.enabled', true);
  loadShared('agent_mcp').startAgentBridge(vscode, context, {
    name: 'yt-code',
    workspaceMetadata: false,
    tools: [
      {
        name: 'yt_code_context',
        description: '只读查询当前工程上下文或全部配置。action=context 返回机型、Target、编译数据库和宏摘要；action=configurations 列出 F429、H750 的工程与 Target。revision 是 yt-context-v1 分析上下文令牌，不是 Git 提交；compileVerification.status=unverified 表示只读查询没有执行编译。默认摘要包含 lists.macroKeys 常用宏，detail=full 返回完整内容。不改文件。',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['context', 'configurations'], description: '默认 context；configurations 列出工程全部配置和 Target' },
            detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary；full 返回原有完整结果' },
            macroNames: { type: 'array', items: { type: 'string' }, description: '只返回这些宏的值和来源' }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_file_context',
        description: '只读返回指定 C/C++ 文件在某个机型或 Target 下的编译上下文。默认返回摘要；可用 macroNames 取指定宏。revision 同时包含当前配置、目标、文件内容摘要和宏表，发生变化后旧 cursor 失效；compileVerification.status=unverified 表示没有执行编译。detail=full 默认按 16KB 分段，返回 path/value 段和 nextCursor，使用 sections 可只取所需部分。不切换配置。',
        inputSchema: {
          type: 'object',
          properties: {
            file: { type: 'string', description: 'C/C++ 源文件或头文件' },
            flavor: { type: 'string', enum: ['F429', 'H750'], description: '省略时分析当前机型' },
            target: { type: 'string', description: '省略时使用该机型在设置中选定的 Target' },
            detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary；full 返回完整编译参数和宏来源，较大结果自动分段' },
            macroNames: { type: 'array', items: { type: 'string' }, description: '只返回这些宏的值、来源和冲突' },
            sections: {
              type: 'array', items: { type: 'string', enum: [
                'schema', 'readOnly', 'revision', 'revisionInfo', 'compileVerification', 'compileCommands',
                'file', 'source', 'configuration', 'compileCommand',
                'targetFlags', 'fileFlags', 'macroSources', 'macroConflicts', 'effectiveMacros'
              ] }, description: 'detail=full 时只返回这些顶层分段' },
            maxBytes: { type: 'integer', minimum: 1024, maximum: 65536, description: '每页 segment 的目标字节数，默认 16000' },
            cursor: { type: 'string', description: '上一页返回的 nextCursor；文件或配置变化后旧 cursor 失效' }
          },
          required: ['file']
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_explain_preprocessor',
        description: '只读解释 C/C++ 文件指定行范围经过的条件编译。可指定其他机型和 Target，在内存中合入对应目标的宏和文件级宏。返回 active、inactive、unknown、来源、未知原因和使用提示；不把未收录的宏当成 0。该工具只解析源码条件，compileVerification.status=unverified，不代表可编译。',
        inputSchema: {
          type: 'object',
          properties: {
            file: { type: 'string', description: '绝对路径；也可以用相对当前工程根的路径' },
            startLine: { type: 'integer', minimum: 1, description: '起始行，从 1 开始' },
            endLine: { type: 'integer', minimum: 1, description: '结束行；省略时只检查起始行' },
            flavor: { type: 'string', enum: ['F429', 'H750'], description: '省略时分析当前机型' },
            target: { type: 'string', description: '省略时使用对应机型的默认 Target' }
          },
          required: ['file', 'startLine']
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_refresh_compile_commands',
        description: '按当前机型和工程重新生成 compile_commands.json，并返回实际结果和 yt-context-v1 分析上下文令牌。多个刷新会串行合并。会写工作区文件；不编译，不烧录。',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_code_switch_flavor',
        description: '把当前工程切换到 F429 或 H750，等待 compile_commands.json 同步到新机型。目标工程缺失、生成失败或结果不一致时回滚原机型。会写 settings.jsonc 和 compile_commands.json；不编译，不烧录。',
        inputSchema: {
          type: 'object',
          properties: {
            flavor: { type: 'string', enum: ['F429', 'H750'], description: '目标机型' }
          },
          required: ['flavor']
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_check_cpp',
        description: '用独立 clangd 校验一个文件，或用 files 一次批量校验最多 50 个文件。传 overrides 或 compiler=armcc 时经 yt-keil 调用真实 ARMCC 直编该 C 源文件，overrides 只在系统临时预包含头中覆盖 yt_version.h，不改工作区版本头、设置或编译数据库。指定 flavor 或 target 时只用内存编译配置。只有结果对应当前源码、配置和覆盖才返回 verified=true。不生成固件，不烧录。',
        inputSchema: {
          type: 'object',
          properties: {
            file: { type: 'string', description: '校验单个 C/C++ 源文件或头文件；与 files 二选一' },
            files: { type: 'array', maxItems: 50, items: { type: 'string' }, description: '一次批量校验多个文件，减少重复 MCP 调用' },
            maxFiles: { type: 'integer', minimum: 1, maximum: 50, description: '批量校验最多处理多少个文件，默认 32' },
            concurrency: { type: 'integer', minimum: 1, maximum: 2, description: '批量校验并发数，默认 2；2 使用两个持久 clangd 会话' },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: '单文件检查超时；files 批量模式下是整个批次共享的总预算，默认 45000 毫秒' },
            flavor: { type: 'string', enum: ['F429', 'H750'], description: '虚拟校验的机型；会避开修改当前设置' },
            target: { type: 'string', description: '虚拟校验的 Keil Target' },
            detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary，去重重复说明并默认只返回 warning 及以上；full 返回全部诊断' },
            minSeverity: { type: 'string', enum: ['error', 'warning', 'information', 'hint', 'all'], description: '最低返回级别；summary 默认 warning，full 默认 all' },
            maxDiagnostics: { type: 'integer', minimum: 1, maximum: 500, description: '最多返回的诊断条数；summary 默认 20，full 默认不限' },
            showAll: { type: 'boolean', description: '默认摘要只返回相对上次基线新增的诊断；true 时返回当前全部诊断' },
            compiler: { type: 'string', enum: ['auto', 'clangd', 'armcc'], description: 'auto 默认为 clangd；有 overrides 时自动使用真实 ARMCC' },
            overrides: {
              type: 'object', description: '真实 ARMCC 本次编译的 yt_version 宏覆盖，只作用于临时预包含头',
              additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] }
            },
            allowPreincludeRisk: { type: 'boolean', description: '版本头内部条件依赖提前预包含时尚不可知的普通宏时，明确允许继续；默认拒绝并返回 preinclude-risk' }
          },
          anyOf: [{ required: ['file'] }, { required: ['files'] }]
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_check_impact',
        description: '只读检查代码影响。action=file 查找文件或头文件影响的翻译单元并批量校验；action=symbols 根据调用方提供的 changes 或 diff 定位函数并查询引用、调用者和受影响文件。默认 file，不切配置、不写工作区。',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['file', 'symbols'], description: '默认 file；symbols 分析显式改动函数的影响' },
            file: { type: 'string', description: '源文件或头文件' },
            flavor: { type: 'string', enum: ['F429', 'H750'] },
            target: { type: 'string' },
            translationUnits: { type: 'array', items: { type: 'string' }, description: '显式指定翻译单元，跳过静态 include 发现' },
            maxTranslationUnits: { type: 'integer', minimum: 1, maximum: 256, description: '最多检查多少个翻译单元，默认 64；截断时 verified=false' },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000 },
            detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary；full 返回全部单元和完整诊断' },
            checkDiagnostics: { type: 'boolean', description: '默认 true；false 时只发现受影响单元，不启动 clangd' },
            includeWarnings: { type: 'boolean', description: '摘要默认只带错误单元；true 时也把警告单元和警告诊断放进摘要' },
            modules: { type: 'array', items: { type: 'string' }, description: '只分析和分层选择这些模块或目录，如 core_motion、core/core_process、driver' },
            background: { type: 'boolean', description: 'true 时立即返回 jobId，用 yt_job action=status 查询进度和结果' },
            maxFiles: { type: 'integer', minimum: 1, maximum: 20, description: 'action=symbols 时最多分析多少个改动文件' },
            maxFunctions: { type: 'integer', minimum: 1, maximum: 32, description: 'action=symbols 时最多查询多少个函数' },
            changes: {
              type: 'array', description: 'action=symbols 的显式改动文件和行号；与 diff 至少提供一个',
              items: { type: 'object', properties: {
                file: { type: 'string' }, lines: { type: 'array', items: { type: 'integer', minimum: 1 } },
                ranges: { type: 'array', items: { type: 'object', properties: {
                  startLine: { type: 'integer', minimum: 1 }, endLine: { type: 'integer', minimum: 1 }
                } } }
              }, required: ['file'] }
            },
            diff: { type: 'string', description: '统一 diff 文本；由调用方从编辑器或 Git 取得，yt-code 不执行 Git' },
            saveReport: { type: 'boolean', description: 'true 时强制保存完整报告并返回压缩摘要；超过阈值时也会自动落盘' }
          },
          description: 'action=file 时 file 必填；action=symbols 时 file 不需要。'
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_job',
        description: '管理 yt-code 自己的后台任务。action=status 查询进度并默认只返回结果摘要；detail=full 才返回完整结果。action=cancel 请求取消，action=list 只列出最近的 yt-code 任务。',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['status', 'cancel', 'list'] },
            jobId: { type: 'string', description: 'status 和 cancel 必填；后台任务启动工具返回的任务号' },
            detail: { type: 'string', enum: ['summary', 'full'], description: 'status 默认 summary；full 返回完整任务结果' },
            limit: { type: 'integer', minimum: 1, maximum: 100, description: 'list 最多返回多少项，默认 20' }
          },
          required: ['action']
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false }
      },
      {
        name: 'yt_report_get',
        description: '只读读取自动落盘的大型工具结果。省略 section 时返回报告元数据和顶层字段索引；指定 section 后按 offset/limit 分页返回数组，避免一次把完整报告送入上下文。',
        inputSchema: {
          type: 'object',
          properties: {
            reportId: { type: 'string', description: '压缩结果中的 report.id' },
            section: { type: 'string', description: '点分隔字段路径，例如 files 或 delta.risks.added' },
            offset: { type: 'integer', minimum: 0 },
            limit: { type: 'integer', minimum: 1, maximum: 200 }
          },
          required: ['reportId']
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_context_brief',
        description: '生成紧凑的会话交接摘要并写入 .yt/run/reports。汇总机型、Target、编译数据库、调用方提供的改动集、场景预设和最近报告；notes 用于传入本次任务的关键决定和下一步。',
        inputSchema: {
          type: 'object',
          properties: {
            notes: { type: 'array', items: { type: 'string' }, description: '需要带入新会话的关键结论或待办，每项最多 500 字' },
            reportIds: { type: 'array', items: { type: 'string' }, description: '需要在摘要中引用的报告号；省略时引用最近报告' },
            changes: { type: 'array', items: { type: 'object' }, description: '调用方提供的改动文件；yt-code 不读取 Git 工作区' },
            diff: { type: 'string', description: '调用方提供的统一 diff 文本' },
            includeMarkdown: { type: 'boolean', description: '默认 true；false 时只返回摘要文件路径和状态' }
          }
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
      },
      {
        name: 'yt_symbol_context',
        description: '用 clangd 查询指定位置的符号定义、引用、调用层次和当前文件的头文件链接。只读，不修改代码。',
        inputSchema: {
          type: 'object',
          properties: {
            file: { type: 'string' },
            line: { type: 'integer', minimum: 1 },
            column: { type: 'integer', minimum: 1 },
            actions: { type: 'array', items: { type: 'string', enum: ['definition', 'references', 'callHierarchy', 'headers', 'symbols'] } },
            flavor: { type: 'string', enum: ['F429', 'H750'] },
            target: { type: 'string' },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 60000 }
          },
          required: ['file', 'line']
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'yt_config_analysis',
        description: '只读静态配置分析统一入口。action=macro-impact 模拟版本宏变化；action=branch-matrix 根据调用方 changes/diff 计算改动行覆盖；action=feature-atlas 生成功能地图；action=sandbox 比较两套配置；action=rtos-state-map 分析任务、中断和共享状态风险；action=component-boundary 按工程目录检查跨组件 include 和分层违规。所有结果都返回 compileVerification.status=unverified 且不调用编译器，不能据此判断可编译；需要源码诊断请调用 yt_check_cpp。',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['macro-impact', 'branch-matrix', 'feature-atlas', 'sandbox', 'rtos-state-map', 'component-boundary'] },
            macro: { type: 'string', description: 'macro-impact 必填' },
            value: { type: 'string', description: 'macro-impact 必填的新宏值' },
            flavor: { type: 'string', enum: ['F429', 'H750'] },
            target: { type: 'string' },
            modules: { type: 'array', items: { type: 'string' } },
            maxBranches: { type: 'integer', minimum: 1, maximum: 1000 },
            scenarios: {
              type: 'array',
              maxItems: 12,
              items: {
                type: 'object',
                properties: {
                  name: { type: 'string' },
                  flavor: { type: 'string', enum: ['F429', 'H750'] },
                  target: { type: 'string' },
                  overrides: {
                    type: 'object',
                    additionalProperties: {
                      oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }]
                    }
                  }
                }
              },
              description: 'branch-matrix、feature-atlas 可选；省略时读取 code.branchMatrix.scenarios 预设'
            },
            includeCurrent: { type: 'boolean', description: '在场景前补入当前配置' },
            files: { type: 'array', items: { type: 'string' }, description: 'branch-matrix 只保留这些改动文件' },
            from: { type: 'string', description: 'component-boundary 只保留指定来源组件' },
            to: { type: 'string', description: 'component-boundary 只保留指定目标组件' },
            maxViolations: { type: 'integer', minimum: 1, maximum: 2000 },
            changes: {
              type: 'array',
              description: 'branch-matrix 显式指定文件和行范围；与 diff 至少提供一个',
              items: {
                type: 'object',
                required: ['file'],
                properties: {
                  file: { type: 'string' },
                  lines: { type: 'array', items: { type: 'integer', minimum: 1 } },
                  ranges: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['startLine', 'endLine'],
                      properties: {
                        startLine: { type: 'integer', minimum: 1 },
                        endLine: { type: 'integer', minimum: 1 }
                      }
                    }
                  }
                }
              }
            },
            diff: { type: 'string', description: 'branch-matrix 使用的统一 diff 文本；由调用方提供，yt-code 不执行 Git' },
            maxFiles: { type: 'integer', minimum: 1, maximum: 500 },
            maxLines: { type: 'integer', minimum: 1, maximum: 2000 },
            maxBranchesPerFile: { type: 'integer', minimum: 1, maximum: 200 },
            query: { type: 'string', description: 'feature-atlas 或 rtos-state-map 的过滤文字' },
            baseline: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    flavor: { type: 'string', enum: ['F429', 'H750'] },
                    target: { type: 'string' },
                    overrides: {
                      type: 'object',
                      additionalProperties: {
                        oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }]
                      }
                    }
                  }
                }
              ],
              description: 'sandbox 基线场景对象或预设名；省略时为当前配置'
            },
            candidate: {
              oneOf: [
                { type: 'string' },
                {
                  type: 'object',
                  properties: {
                    name: { type: 'string' },
                    flavor: { type: 'string', enum: ['F429', 'H750'] },
                    target: { type: 'string' },
                    overrides: {
                      type: 'object',
                      additionalProperties: {
                        oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }]
                      }
                    }
                  }
                }
              ],
              description: 'sandbox 必填的候选场景对象或预设名'
            },
            includeRisks: { type: 'boolean', description: 'sandbox 默认 true；false 时只比较配置、任务和分支' },
            maxChanges: { type: 'integer', minimum: 1, maximum: 500 },
            detail: { type: 'string', enum: ['summary', 'full'] },
            maxStates: { type: 'integer', minimum: 1, maximum: 200 },
            maxAccesses: { type: 'integer', minimum: 1, maximum: 200 },
            saveReport: { type: 'boolean', description: 'true 时强制保存完整报告并返回压缩摘要；超过阈值时也会自动落盘' }
          },
          required: ['action'],
          description: 'macro-impact 需要 macro/value；sandbox 需要 candidate。'
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      }
    ],
    invoke: invokeAgentTool
  });
}

// 执行本扩展 MCP 上的工具。返回给代理的文本。扩展宿主调用。
/** 执行 MCP 工具并把结构化结果序列化为紧凑 JSON。 */
async function invokeAgentTool(name, args) {
  const tools = require('./agent_tools');
  let value;
  if (name === 'yt_code_context') {
    const input = args && typeof args === 'object' ? args : {};
    value = await tools.codeContextToolAsync(input);
  }
  else if (name === 'yt_file_context') value = tools.fileContextTool(args);
  else if (name === 'yt_explain_preprocessor') value = tools.explainPreprocessorTool(args);
  else if (name === 'yt_refresh_compile_commands') value = await tools.refreshCompileCommandsTool(args);
  else if (name === 'yt_code_switch_flavor') value = await tools.switchFlavorTool(args);
  else if (name === 'yt_check_cpp') value = await tools.verifyCppTool(args);
  else if (name === 'yt_check_impact') value = args && args.background && (!args.action || args.action === 'file')
    ? tools.startImpactJob(args) : await tools.checkImpactTool(args);
  else if (name === 'yt_job') value = tools.jobActionTool(args);
  else if (name === 'yt_report_get') value = tools.reportGetTool(args);
  else if (name === 'yt_context_brief') value = tools.contextBriefTool(args);
  else if (name === 'yt_symbol_context') value = await tools.symbolContextTool(args);
  else if (name === 'yt_config_analysis') value = tools.configAnalysisTool(args);
  else throw new Error('未知工具 ' + name);
  const rawText = JSON.stringify(value);
  let text = rawText;
  try {
    const compacted = resultCompactor.maybeCompressResult(resolvePair().root, name, value, args);
    if (compacted.compressed) text = compacted.text;
  } catch (_) { /* 落盘失败时保留原结果，避免丢失工具输出 */ }
  const fullFromValue = !!(value && value.cached === true);
  const partialReuse = !!(value && (value.baselineSource === 'saved'
    || value.coverage && value.coverage.unitCache && value.coverage.unitCache.hits > 0));
  const cacheKind = value && (value.cacheKind || (value.cache && value.cache.kind))
    || (fullFromValue ? 'full-hit' : (partialReuse ? 'legacy-cache' : 'none'));
  const fullHit = cacheKind === 'full-hit';
  return {
    ytMcpResult: true, text: text, cached: fullHit,
    legacyCached: !fullHit && (fullFromValue || partialReuse), cacheKind: cacheKind
  };
}

function deactivate() {
  try { require('./clangd_check').closeClangdSessions(); } catch (_) { /* ignore */ }
  try { status.deactivate(); } catch (_) { /* ignore */ }
  void vscode.commands.executeCommand('setContext', 'ytCode.enabled', false);
}

module.exports = { activate, deactivate, invokeAgentTool };
