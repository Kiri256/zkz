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
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.restoreCmsisInclude', async () => {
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
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.pruneCaches', (args) => {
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
    try { loadShared('zkz_settings').ensure(resolvePair().root); } catch (_) { /* unpaired */ }
  };
  ensureSettings();
  context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(ensureSettings));
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.agentContext', (args) => {
    return require('./agent_tools').getCodeContextTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.agentImpact', (args) => {
    return require('./agent_tools').checkImpactTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.agentMacroImpact', (args) => {
    return require('./agent_tools').macroImpactTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.agentCheckCpp', (args) => {
    return require('./agent_tools').verifyCppTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.agentArmccPlan', (args) => {
    return require('./armcc_plan').buildArmccPlan(resolvePair().root, args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.agentTargetInputs', (args) => {
    return require('./agent_tools').targetInputsTool(args || {});
  }));
  context.subscriptions.push(vscode.commands.registerCommand('zkz-code.agentSymbolImpact', (args) => {
    return require('./agent_tools').symbolImpactTool(args || {});
  }));
  ifdefFold.activate(context, { commandPrefix: 'zkz-code' });
  void vscode.commands.executeCommand('setContext', 'zkzCode.enabled', true);
  loadShared('agent_mcp').startAgentBridge(vscode, context, {
    name: 'zkz-code',
    tools: [
      {
        name: 'zkz_code_context',
        description: '只读查询当前工程的分支、机型、Keil 目标和 compile_commands 状态。默认摘要自动包含 lists.macroKeys 常用宏；macroNames 可覆盖选择，detail=full 返回完整宏表。不改文件。',
        inputSchema: {
          type: 'object',
          properties: {
            detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary；full 返回原有完整结果' },
            macroNames: { type: 'array', items: { type: 'string' }, description: '只返回这些宏的值和来源' }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_list_configurations',
        description: '只读列出 F429、H750 的工程、全部 Keil Target、源文件数、原始宏和未转换的编译选项。不切换机型，不改文件。',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_file_context',
        description: '只读返回指定 C/C++ 文件在某个机型或 Target 下的编译上下文。默认返回摘要；可用 macroNames 取指定宏，detail=full 返回完整参数和来源。不切换配置。',
        inputSchema: {
          type: 'object',
          properties: {
            file: { type: 'string', description: 'C/C++ 源文件或头文件' },
            flavor: { type: 'string', enum: ['F429', 'H750'], description: '省略时分析当前机型' },
            target: { type: 'string', description: '省略时使用该机型在设置中选定的 Target' },
            detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary；full 返回完整编译参数和宏来源' },
            macroNames: { type: 'array', items: { type: 'string' }, description: '只返回这些宏的值、来源和冲突' }
          },
          required: ['file']
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_explain_preprocessor',
        description: '只读解释 C/C++ 文件指定行范围经过的条件编译。可指定其他机型和 Target，在内存中合入对应目标的宏和文件级宏。返回 active、inactive、unknown、来源、未知原因和使用提示；不把未收录的宏当成 0。',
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
        name: 'zkz_refresh_compile_commands',
        description: '按当前分支、机型和工程重新生成 compile_commands.json，并返回实际结果和 revision。多个刷新会串行合并。会写工作区文件；不编译，不烧录。',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_code_switch_flavor',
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
        name: 'zkz_check_cpp',
        description: '用独立 clangd 校验一个文件；传 overrides 或 compiler=armcc 时经 zkz-keil 调用真实 ARMCC 直编该 C 源文件，overrides 只在系统临时预包含头中覆盖 yt_version.h，不改工作区版本头、设置或编译数据库。指定 flavor 或 target 时只用内存编译配置。只有结果对应当前源码、配置和覆盖才返回 verified=true。不生成固件，不烧录。',
        inputSchema: {
          type: 'object',
          properties: {
            file: { type: 'string', description: '要校验的 C/C++ 源文件或头文件' },
            timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: '等待 clangd 或真实 ARMCC 返回的最长时间，默认 45000 毫秒' },
            flavor: { type: 'string', enum: ['F429', 'H750'], description: '虚拟校验的机型；会避开修改当前设置' },
            target: { type: 'string', description: '虚拟校验的 Keil Target' },
            detail: { type: 'string', enum: ['summary', 'full'], description: '默认 summary，去重重复说明并默认只返回 warning 及以上；full 返回全部诊断' },
            minSeverity: { type: 'string', enum: ['error', 'warning', 'information', 'hint', 'all'], description: '最低返回级别；summary 默认 warning，full 默认 all' },
            maxDiagnostics: { type: 'integer', minimum: 1, maximum: 500, description: '最多返回的诊断条数；summary 默认 20，full 默认不限' },
            showAll: { type: 'boolean', description: '默认摘要只返回相对上次基线新增的诊断；true 时返回当前全部诊断' },
            seedBaseline: { type: 'boolean', description: '默认 true；没有基线且文件与 Git HEAD 不同时，用 HEAD 旧文本生成首次基线' },
            compiler: { type: 'string', enum: ['auto', 'clangd', 'armcc'], description: 'auto 默认为 clangd；有 overrides 时自动使用真实 ARMCC' },
            overrides: {
              type: 'object', description: '真实 ARMCC 本次编译的 yt_version 宏覆盖，只作用于临时预包含头',
              additionalProperties: { oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }] }
            },
            allowPreincludeRisk: { type: 'boolean', description: '版本头内部条件依赖提前预包含时尚不可知的普通宏时，明确允许继续；默认拒绝并返回 preinclude-risk' }
          },
          required: ['file']
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_check_impact',
        description: '只读查找头文件可能影响的翻译单元并批量校验。默认返回摘要、诊断增量、受影响单元和精确后续调用参数；detail=full 返回完整诊断。checkDiagnostics=false 只发现不启动 clangd。可指定其他机型或 Target，不切配置、不写工作区。',
        inputSchema: {
          type: 'object',
          properties: {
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
            background: { type: 'boolean', description: 'true 时立即返回 jobId，用 zkz_job_status 查询进度和结果' },
            saveReport: { type: 'boolean', description: 'true 时强制保存完整报告并返回压缩摘要；超过阈值时也会自动落盘' }
          },
          required: ['file']
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_job_status',
        description: '查询后台任务状态。任务完成时返回 result，失败时返回 error。',
        inputSchema: {
          type: 'object',
          properties: { jobId: { type: 'string', description: 'zkz_check_impact background=true 返回的任务号' } },
          required: ['jobId']
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_job_cancel',
        description: '请求取消一个后台任务，返回当前任务状态。',
        inputSchema: {
          type: 'object', properties: { jobId: { type: 'string' } }, required: ['jobId']
        },
        annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true }
      },
      {
        name: 'zkz_job_list',
        description: '列出当前工程最近的后台任务，包括 code 和 Keil 任务。',
        inputSchema: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 } } },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_cache_status',
        description: '只读查看影响面缓存、基线、clangd 单元缓存、后台任务和 MCP 指标。',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_report_get',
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
        name: 'zkz_context_brief',
        description: '生成紧凑的会话交接摘要并写入 .zkz/run/reports。汇总当前分支、机型、Target、编译数据库、Git 改动、场景预设和最近报告；notes 用于传入本次任务的关键决定和下一步，可在新会话中直接继续工作。',
        inputSchema: {
          type: 'object',
          properties: {
            notes: { type: 'array', items: { type: 'string' }, description: '需要带入新会话的关键结论或待办，每项最多 500 字' },
            reportIds: { type: 'array', items: { type: 'string' }, description: '需要在摘要中引用的报告号；省略时引用最近报告' },
            includeMarkdown: { type: 'boolean', description: '默认 true；false 时只返回摘要文件路径和状态' }
          }
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false }
      },
      {
        name: 'zkz_symbol_context',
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
        name: 'zkz_symbol_impact',
        description: '根据 Git 改动行定位当前函数，用 clangd 查询引用、调用者和受影响文件。只读。',
        inputSchema: { type: 'object', properties: {
          maxFiles: { type: 'integer', minimum: 1, maximum: 20 },
          maxFunctions: { type: 'integer', minimum: 1, maximum: 32 },
          flavor: { type: 'string', enum: ['F429', 'H750'] },
          target: { type: 'string' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 60000 }
        } },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_macro_impact',
        description: '只读模拟修改一个 yt_version 宏，返回条件编译分支状态发生变化的文件、行和条件。可指定机型、Target 或模块。',
        inputSchema: {
          type: 'object',
          properties: {
            macro: { type: 'string' },
            value: { type: 'string' },
            flavor: { type: 'string', enum: ['F429', 'H750'] },
            target: { type: 'string' },
            modules: { type: 'array', items: { type: 'string' } },
            maxBranches: { type: 'integer', minimum: 1, maximum: 1000 },
            saveReport: { type: 'boolean', description: 'true 时强制保存完整报告并返回压缩摘要；超过阈值时也会自动落盘' }
          },
          required: ['macro', 'value']
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_branch_matrix',
        description: '只读计算改动行在一组虚拟机型或 Target 配置下的条件编译覆盖矩阵。默认按相同状态合并连续行并给出文件级结论；场景可用显式参数或 .zkz/settings.jsonc 的 code.branchMatrix.scenarios，覆盖只作用于 yt_version.h 的首个定义。',
        inputSchema: {
          type: 'object',
          properties: {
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
              description: '省略时读取 code.branchMatrix.scenarios 预设；没有预设时分析当前配置'
            },
            includeCurrent: {
              type: 'boolean',
              description: 'true 时在所选场景前补入当前配置场景'
            },
            files: {
              type: 'array', items: { type: 'string' },
              description: '只保留这些相对或绝对路径中的 Git 改动文件；仍有改动行时以 Git diff 为准'
            },
            changes: {
              type: 'array',
              description: '显式指定文件和行范围；省略时读取 Git 改动行',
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
            maxFiles: { type: 'integer', minimum: 1, maximum: 100 },
            maxLines: { type: 'integer', minimum: 1, maximum: 2000 },
            detail: { type: 'string', enum: ['summary', 'full'] },
            saveReport: { type: 'boolean', description: 'true 时强制保存完整报告并返回压缩摘要；超过阈值时也会自动落盘' }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_rtos_state_map',
        description: '只读扫描 FreeRTOS 任务、中断入口、共享状态访问和保护区间。区分外设 ISR 与系统异常，支持 code.rtosStateMap.callbackOwners 回调归属和 ignoreStates 忽略规则，并将中断累计、任务清零的计时器模式降为低等级提示。',
        inputSchema: {
          type: 'object',
          properties: {
            modules: { type: 'array', items: { type: 'string' } },
            query: { type: 'string', description: '按变量名、函数名或文件路径过滤状态' },
            detail: { type: 'string', enum: ['summary', 'full'] },
            maxStates: { type: 'integer', minimum: 1, maximum: 200 },
            maxAccesses: { type: 'integer', minimum: 1, maximum: 200 },
            saveReport: { type: 'boolean', description: 'true 时强制保存完整报告并返回压缩摘要；超过阈值时也会自动落盘' }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_feature_atlas',
        description: '只读扫描整个工程生成配置功能地图：每个文件进入哪些配置的 Target、条件分支在哪些配置生效、只在单一配置存在的独占功能，以及各配置实际创建的任务。场景来源与 zkz_branch_matrix 相同。',
        inputSchema: {
          type: 'object',
          properties: {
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
              description: '省略时读取 code.branchMatrix.scenarios 预设；没有预设时只分析当前配置'
            },
            includeCurrent: { type: 'boolean', description: 'true 时补入当前配置场景' },
            modules: { type: 'array', items: { type: 'string' } },
            query: { type: 'string', description: '按文件、条件表达式、任务名或场景名过滤' },
            detail: { type: 'string', enum: ['summary', 'full'], description: 'summary 只返回有差异的分支；full 返回全部条件分支' },
            maxFiles: { type: 'integer', minimum: 1, maximum: 500 },
            maxBranchesPerFile: { type: 'integer', minimum: 1, maximum: 200 },
            saveReport: { type: 'boolean', description: 'true 时强制保存完整报告并返回压缩摘要；超过阈值时也会自动落盘' }
          }
        },
        annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true }
      },
      {
        name: 'zkz_config_sandbox',
        description: '只读比较两个虚拟配置，不修改 yt_version.h 或设置。返回宏变化、任务增减、Target 翻译单元差异、条件分支激活/停用、按模块统计和并发风险候选差异；基线默认当前配置，候选可指定宏覆盖或预设名。',
        inputSchema: {
          type: 'object',
          properties: {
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
              description: '基线场景对象或 code.branchMatrix.scenarios 中的预设名；省略时为当前配置'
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
              description: '候选场景对象或预设名'
            },
            modules: { type: 'array', items: { type: 'string' }, description: '限制并发风险扫描的模块' },
            includeRisks: { type: 'boolean', description: '默认 true；false 时只分析配置、任务和分支差异' },
            maxChanges: { type: 'integer', minimum: 1, maximum: 500, description: '每类变化最多返回多少项；detail=full 最多 2000 项' },
            detail: { type: 'string', enum: ['summary', 'full'] },
            saveReport: { type: 'boolean', description: 'true 时强制保存完整报告并返回压缩摘要；超过阈值时也会自动落盘' }
          },
          required: ['candidate']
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
  const started = Date.now();
  let value;
  if (name === 'zkz_code_context') value = tools.getCodeContextTool(args);
  else if (name === 'zkz_list_configurations') value = tools.listConfigurationsTool(args);
  else if (name === 'zkz_file_context') value = tools.fileContextTool(args);
  else if (name === 'zkz_explain_preprocessor') value = tools.explainPreprocessorTool(args);
  else if (name === 'zkz_refresh_compile_commands') value = await tools.refreshCompileCommandsTool(args);
  else if (name === 'zkz_code_switch_flavor') value = await tools.switchFlavorTool(args);
  else if (name === 'zkz_check_cpp') value = await tools.verifyCppTool(args);
  else if (name === 'zkz_check_impact') value = args && args.background ? tools.startImpactJob(args) : await tools.checkImpactTool(args);
  else if (name === 'zkz_job_status') value = tools.jobStatusTool(args);
  else if (name === 'zkz_job_cancel') value = tools.jobCancelTool(args);
  else if (name === 'zkz_job_list') value = tools.jobListTool(args);
  else if (name === 'zkz_cache_status') value = cacheAdmin.cacheStatus(resolvePair().root);
  else if (name === 'zkz_report_get') value = tools.reportGetTool(args);
  else if (name === 'zkz_context_brief') value = tools.contextBriefTool(args);
  else if (name === 'zkz_symbol_context') value = await tools.symbolContextTool(args);
  else if (name === 'zkz_symbol_impact') value = await tools.symbolImpactTool(args);
  else if (name === 'zkz_macro_impact') value = tools.macroImpactTool(args);
  else if (name === 'zkz_branch_matrix') value = tools.branchMatrixTool(args);
  else if (name === 'zkz_feature_atlas') value = tools.featureAtlasTool(args);
  else if (name === 'zkz_config_sandbox') value = tools.configSandboxTool(args);
  else if (name === 'zkz_rtos_state_map') value = tools.rtosStateMapTool(args);
  else throw new Error('未知工具 ' + name);
  const rawText = JSON.stringify(value);
  let text = rawText;
  let compressed = null;
  try {
    const compacted = resultCompactor.maybeCompressResult(resolvePair().root, name, value, args);
    if (compacted.compressed) {
      text = compacted.text;
      compressed = compacted;
    }
  } catch (_) { /* 落盘失败时保留原结果，避免丢失工具输出 */ }
  if (name !== 'zkz_cache_status') {
    try {
      const cached = !!(value && (value.cached === true || value.baselineSource === 'saved'
        || value.coverage && value.coverage.unitCache && value.coverage.unitCache.hits > 0));
      const metric = { ms: Date.now() - started, bytes: text.length, cached: cached };
      if (compressed) metric.rawBytes = compressed.rawBytes;
      cacheAdmin.recordMetric(resolvePair().root, name, metric);
    } catch (_) { /* 指标失败不影响工具 */ }
  }
  return text;
}

function deactivate() {
  try { status.deactivate(); } catch (_) { /* ignore */ }
  void vscode.commands.executeCommand('setContext', 'zkzCode.enabled', false);
}

module.exports = { activate, deactivate };
