# DSH 与浏览器插件中英双语设计

## 目标

DSH 插件和 CoSpace 浏览器扩展完整支持简体中文与英文。审阅界面和扩展自有界面的翻译有单一的、与宿主无关的来源；各宿主继续用自己的官方机制选择当前语言和加载文案。DSH adapter manifest 中指向文档的 `meta.detail` 是 DSH 包元数据，仍按 DSH 要求放在 `adapters/dsh/locale/`。

语言设置只影响 CoSpace 界面，不翻译文档正文、评论、建议或 Agent 内容，也不改变 review API、MCP 协议和存储数据。

## 语言选择

| 表面 | 语言来源与选择 | 持久化 |
| --- | --- | --- |
| DSH 插件 | 遵循 DSH locale 服务的 active locale。用户在 DSH「设置 → 通用」选择；首次选择由 DSH locale 服务按其规则从浏览器语言初始化。 | DSH Host settings |
| 浏览器弹窗和审阅页 | 遵循 Chrome 扩展 i18n 的 locale 匹配。提供英文默认 locale 与简体中文 locale；Chrome 自动选择并对未提供的 locale 回退到英文。 | Chrome 管理扩展 locale，不存 CoSpace 语言偏好 |

CoSpace 不自行检测浏览器语言、不实现 locale 匹配，也不添加浏览器内语言开关。DSH 的语言选择由 DSH 提供，浏览器扩展的选择和回退由 Chrome 提供。

## 翻译数据：单一源，宿主格式由构建生成

`packages/locales/` 是审阅 UI 与浏览器扩展自有文案的唯一人工编辑来源，以中性 JSON message catalog 按语言和产品命名空间组织 key：共享审阅界面用 `review.*`，扩展专属表面用 `extension.*`；同一 key 在中文与英文词典中各有一条翻译。不要在宿主输出目录或 UI 组件中维护第二份这些文案。

构建步骤将中性词典确定性地生成两种消费格式：

- DSH 审阅 UI：直接导入唯一源 `packages/locales/review/{en,zh}.json`，经 `ctx.locale.register(ns, { zh, en })` 注册，UI 继续用 `ctx.locale.bind(ns)` 或 locale seat 获取翻译；不另生成或维护 DSH 词典副本。
- Chrome locale catalog：生成 `_locales/en/messages.json` 与 `_locales/zh_CN/messages.json`，浏览器扩展用户可见文案通过 `chrome.i18n.getMessage()` 读取，manifest 可本地化字段使用 `__MSG_name__`。同步生成 key/占位符映射，让浏览器的命名参数按 catalog 定义的顺序传给 Chrome API。

浏览器审阅 UI 也读取 Chrome 生成的 catalog。把 `SpaceApp` 使用的共享 `review.*` key 一并生成到两个 Chrome catalog，并通过传入的 translator 调用 Chrome i18n；不在浏览器端复制 DSH/审阅词典，也不维护 `shared_review_locale` 之类的手动 locale 标记。这样语言选择和 message fallback 使用 Chrome 原生行为，翻译内容仍只有中性 JSON 一份。

Chrome catalog 的默认语言设为英文（`default_locale: en`），默认英文 catalog 必须包含全部 key。生成器负责把中性 key 转为 Chrome 可用的 message name、把命名占位符转换为 Chrome substitutions，并验证输出。DSH 词典继续保留对应占位符语义。

## 翻译约定和检查

- 翻译 key 有稳定命名空间；中文、英文 key 集合必须完全一致。
- 提取所有占位符，并验证同一 key 的中英文占位符集合一致。占位符用于名称、计数、命令或路径等运行时值，不翻译其值。
- Chrome 生成输出必须通过 manifest、message catalog 格式校验；源数据不能手工复制或编辑生成物。
- 所有 UI 文案，包括错误、加载、空状态、ARIA label、页面标题、弹窗和 Agent 配置说明，都属于翻译资源。用户内容维持原文。
- 日期使用 UI 当前 locale 的 `Intl.DateTimeFormat`；相对时间用本地化 message。
- 不把翻译、locale 或格式化规则放到 `review-core`、存储层、Review API 或 MCP 协议中。

## 官方机制依据

- DSH [`@deepseek-ai/dsh-client-locale` 包文档](https://github.com/deepseek-ai/deepseek-harness/tree/main/packages/client/locale)：定义宿主语言设置、Host settings 持久化、locale dictionary 注册与绑定，以及 active locale 驱动 UI 更新的机制。
- Chrome [Internationalization](https://developer.chrome.com/docs/extensions/reference/api/i18n)：定义 `_locales/<locale>/messages.json`、`chrome.i18n.getMessage()`、`@@ui_locale` 和 locale message fallback。
- Chrome [`default_locale` manifest field](https://developer.chrome.com/docs/extensions/reference/manifest/default_locale)：带 `_locales` 的扩展必须指定默认语言。

## 验收标准

1. 中性翻译资源是共享审阅 UI 和浏览器扩展自有文案的唯一人工维护来源；DSH 直接消费审阅词典源，Chrome catalogs 可重复生成且不手改。DSH adapter manifest 元数据仍使用 DSH locale 文件格式。
2. 源词典中英文 key 和占位符完整匹配；构建校验能报告缺失 key、占位符不匹配和无效 Chrome 输出。
3. DSH 通过 DSH locale API 展示 active locale 文案，语言偏好和切换由 Host settings 管理。
4. 浏览器界面所有自有文案通过 Chrome i18n catalog；Chrome 选择简体中文时显示中文，未提供的其他 locale 使用 `default_locale: en`。
5. 浏览器审阅 UI 的 `SpaceApp` 与 DSH 复用同一份 `review.*` 源文案；浏览器入口不实现 locale detection、fallback 或语言偏好存储。
6. `<html lang>`、标题、ARIA 文案及日期格式与宿主当前 UI locale 一致；文档、评论、建议等用户内容不受影响。

## 当前实现

已将共享审阅词典迁入中性 JSON catalog，将扩展弹窗、manifest、Agent 配置说明和页面文案迁入扩展 catalog；Chrome catalogs 与占位符映射由 `npm run generate:locales` 生成。DSH 注册共享词典并遵循 Host active locale，浏览器界面通过 `chrome.i18n.getMessage()` 读取生成目录。`npm run check:locales` 校验中英文 key/占位符和 manifest 本地化引用。
