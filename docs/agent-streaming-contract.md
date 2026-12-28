# 本机 CLI 助手与流式输出

## 添加助手

在 apps/server/internal/harness 的 Builtins 协议目录声明名称与绑定构造器。kind 决定协议，provider 是当前库的稳定实例 ID。Detect 只复核已授权的本机目标。Models 与 Stream 使用同一份绑定快照，命令和流解析沿用 runCLI 与 streamCLI。

| 接口 | 用途 |
| --- | --- |
| GET /api/providers | 只读现有成员，带 include=config 时返回含配置的完整快照 |
| POST /api/providers/scan | 打开设置或主动扫描时幂等补入本机安装，不覆盖已有条目 |
| GET /api/providers/candidates?kind=codex | 只读列出某协议的候选 |
| POST /api/providers | 添加协议与绝对程序路径 |
| PATCH /api/providers/{id} | 更新名称或重新绑定路径 |
| DELETE /api/providers/{id} | 连同替代助手 replaceChat、replaceTranslation 一起提交，仅移出当前库 |
| GET /api/ai/models | 列出所有助手的模型，可用 provider 查询参数筛选 |
| GET /api/ai/config | 读取 SQLite settings 中 ai:catalog 的配置 |
| PUT /api/ai/config | 保存问答与翻译的助手、模型、强度及翻译要求 |
| POST /api/ai/test/{provider} | 真正发送一次 Reply with OK only，请求可能产生费用 |

首次创建 ai:catalog 时自动发现本机安装，已有引用的旧协议短 ID 保留给该协议的首个安装。此后重启和查询只读取已有清单，删除的默认安装会在重开设置或主动扫描时重新加入，不会自动恢复任务选择。

所有请求沿用本地服务认证。终端工具自行管理登录和模型服务。书库中只保存偏好，不导入 CLI 账号或令牌。清单与配置共用修订号，写入必须附上读取时的 ETag 作为 If-Match。旧 harnesses.json 只在首次迁移时读取。绑定文件保存在库外的本机用户目录，缺少授权时必须重新选择路径。删除独立翻译助手且不指定替代时 translationPaused 为 true，否则翻译未指定助手时跟随问答，模型及推理强度独立保存。修改设置只影响后续调用。

## 输入与附件

每次调用使用独立进程，提示通过标准输入传入。四个 CLI 默认使用完全权限。进程从会话绑定的工作目录启动，未绑定时每次调用都使用独立的私密临时目录。上下文包括历史问答、摘要、位置、用户选文、明确选择的技能和相关原文段落。位置仅供导航。段落使用稳定来源编号，在服务端核验文档版本、原文与位置后提供引用跳转。

| 助手 | 输入 | 成功终态 |
| --- | --- | --- |
| Antigravity | stream-json 的 user 消息。图片通过 --add-dir 交给原生文件查看工具 | result.status 为 SUCCESS |
| DeepSeek Harness | headless 文本标准输入。图片通过 --add-dir 授权读取 | final.reason.kind 为 completed |
| Codex | exec 文本标准输入和 --image | turn.completed |
| Claude Code | 文本标准输入，包含图片时使用 stream-json 的多模态用户消息 | result 的 subtype 为 success 且 is_error 为假 |

文件附件在单次调用的独立临时目录中按顺序生成，退出、失败或取消时清理。模型和本机工具能否识图取决于 CLI、账号与模型。外部 CLI 自己的会话记录、插件和网络策略由该 CLI 管理。

## 事件与保存

- 标准输出以 NDJSON 解析。助手只发已有的正文与思考增量，有的 CLI 每次给出完整消息块。退出码为零且收到成功终态才能完成。空回答、正文不一致、错误事件、损坏的 JSON 和缺少终态均视为失败。
- 问答沿用 SSE。会话启动后订阅 runs/{run}/events，可重新连接或通过 runs/{run}/cancel 取消。status 和 activity 表示进度，reasoning 和 delta 追加内容。来源可在回答完成前核验。只有完成保存才发出 done，错误通过 error 结束。出现部分输出后不拼接替代答案。
- 取消时 Windows 关闭 Job Object，Unix 终止进程组。Windows 在启动后先加入 Job 再恢复执行，避免脚本启动的子进程脱离管理。
- 批量翻译及选区翻译使用同一生成服务。批量翻译继续按块校验结果和原文哈希。日志仅保留请求标识、助手、阶段、耗时及归类后的错误。

## 验证

在 apps/server 执行 `go test ./internal/neoread -run '^TestHarness'`。设置环境变量 `NEOREAD_LIVE_HARNESSES=1` 后再运行会实际调用已注册的 CLI，包含文字与无敏感内容的几何图形图片，用于检查账户、事件解析及附件传递。
