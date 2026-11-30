# 跨平台话题支持

消息保留三个不同的字段。`replyToMessageId` 是直接回复目标，`threadId` 是平台原生话题身份，`rootId` 是已知的根消息 ID。数据库主键仍是 `(chat_id, message_id)`，话题身份必须与所属会话一起使用。

群级话题能力使用平台无关的 `ThreadingTopology` 描述。`kind` 区分话题是否嵌在原会话中或使用子会话，`policy` 区分普通群的可选话题与只能发话题的容器，`unscopedSend` 描述没有指定现有话题时是进入主频道、默认话题、创建新话题还是拒绝。当前只有飞书 adapter 提供该拓扑；其他平台接入时复用类型，不复用飞书 API 参数。

## 通用拓扑契约

`ThreadingTopology` 描述会话如何承载话题。该类型不描述平台名称，也不包含平台 API 的原始参数。

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `kind` | `none` | 会话没有可用的话题能力。 |
| `kind` | `embedded` | 话题位于当前会话内，话题和主频道共用同一个 `chatId`。 |
| `kind` | `child_chat` | 平台把话题表示为独立的子会话。`parentChatId` 在平台能够提供父会话时保存该 ID。 |
| `policy` | `optional` | 会话可以直接发送主频道消息，也可以使用话题。 |
| `policy` | `topic_only` | 会话要求消息属于某个话题。 |
| `unscopedSend` | `main_feed` | 未指定话题时，消息进入当前会话的主频道。 |
| `unscopedSend` | `default_thread` | 未指定话题时，消息进入 `defaultThreadId` 指向的话题。adapter 选择该值时必须同时返回 `defaultThreadId`。 |
| `unscopedSend` | `create_thread` | 未指定话题时，平台会创建新话题。 |
| `unscopedSend` | `unsupported` | 平台不允许在缺少话题目标时发送消息。调用方必须先取得或创建话题。 |

`embedded` 和 `child_chat` 只描述平台的数据结构。调用方仍使用 `(chatId, threadId)` 标识话题，不能假设 `threadId` 在不同会话中全局唯一。`defaultThreadId` 和 `parentChatId` 是预留字段，目前没有生产 adapter 使用。

## adapter 接入要求

新平台接入通用拓扑时需要遵守以下规则：

1. adapter 必须根据平台返回的会话资料分类，不能根据 ID 格式或群名称猜测。
2. adapter 必须保留平台原生的 `threadId`。已知根消息时还要单独返回 `rootId`，不能用直接回复目标代替话题根。
3. 没有显式话题目标的发送必须遵守 `unscopedSend`。adapter 不能在失败时静默改发到主频道或其他话题。
4. 主动创建话题是可选能力。实现该能力的平台必须返回 `threadId`，无法确认话题身份时应报错。

平台可以只支持读取、只支持回复，或者同时支持主动创建话题。通用类型不要求每个平台提供与飞书同名的方法。具体方法仍由各平台模块公开。

## 支持状态

| 平台 | 通用拓扑 | 主动创建话题 | 说明 |
| --- | --- | --- | --- |
| 飞书 | 已接入 | 已支持 | `getChat` 返回 `threading`，`createTopic` 创建新话题。 |
| Telegram | 未接入 | 未通过通用能力提供 | 现有消息行为保持不变，后续接入时需要按实际 API 验证映射。 |
| Discord | 未接入 | 未通过通用能力提供 | 现有消息行为保持不变，后续接入时需要按实际 API 验证映射。 |
| OneBot | 未接入 | 未通过通用能力提供 | 现有消息行为保持不变，后续接入时需要按具体实现验证映射。 |

状态表只记录已经接入的通用能力。平台本身存在类似功能，不代表当前 adapter 已经支持，也不能直接确定它属于 `embedded` 或 `child_chat`。

单条、批量富化和 follow-up 判定输入均显示 `[thread ...]` 与已知的 `[root ...]`，不会把直接回复目标当作话题根。

Dashboard 放行积压消息时保留话题和根消息字段。即使队列中新消息数大于零、不走最近消息兜底，仍显示原消息的话题标记。

手工验证放行流程时，先拦截一个测试群，再向该群的已有话题发送一条回复。通过 Dashboard 放行后，检查主代理收到的积压消息是否同时显示 `[thread ...]` 和已知的 `[root ...]`。

## 飞书

`feishu.getChat(chatId)` 同时返回飞书原始的 `chatMode`、`groupMessageType` 和通用 `threading`：

- `chat_mode=topic` 的话题群是 `embedded / topic_only / create_thread`。
- `chat_mode=group` 且 `group_message_type=thread` 的话题形式群同样是 `embedded / topic_only / create_thread`。
- 普通群是 `embedded / optional / main_feed`。
- 单聊支持对消息发起话题，是 `embedded / optional / main_feed`。没有回复目标的消息仍进入单聊主频道。

`feishu.createTopic(chatId, text, options)` 只允许在 `topic_only` 会话中使用，通过无回复目标的消息创建新话题。普通群和单聊会在发送前拒绝，不会退化为主频道消息。单聊需要通过回复现有消息来发起话题。成功回执必须带 `threadId`；该方法不接受 `replyToMessageId` 或 `replyInThread`。

`feishu.getThreadMessages(chatId, threadId, options)` 接受 `omt_` 或 `om_`。首页传入 `om_` 时，接口先查询消息归属并解析话题。`items` 是回复列表，首页的 `rootMessage` 有三种情况：

- 消息对象表示已验证的根消息。
- `null` 表示服务端明确标记删除，或在根消息归属已验证后返回删除业务错误 `230110`。
- 省略该字段表示无法取得根 ID，不代表撤回。

续页请传入上一页返回的 `threadId`、`pageToken` 和 `sortType`。飞书要求续页保持首页的排序方式；当前进程会按分页令牌自动复用，但进程重启后仍需要显式传回 `sortType`。使用返回的 `threadId` 后无需再次解析根消息，即使根消息已撤回，也可以继续读取回复。使用原 `om_` 续页时，接口会复用当前进程中近期的分页记录；没有对应记录时，仍需回查原消息。续页不会返回 `rootMessage`。列表和根消息均使用完整消息归一化，包含合并转发正文。权限、网络和跨群错误会抛出。

```typescript
const first = await feishu.getThreadMessages(chatId, "om_root");
if (first.hasMore && first.pageToken) {
    const next = await feishu.getThreadMessages(chatId, first.threadId, {
        pageToken: first.pageToken,
        sortType: first.sortType,
    });
}
```

通过 `om_` 查询时，已撤回但仍可确认会话和原生话题的根消息不阻断回复列表，首页返回 `rootMessage: null`。无法解析的话题或跨群引用仍拒绝读取。

合并转发回复在列表查询后、正文二次读取前被撤回时，接口跳过该回复，仍返回其他有效回复和分页令牌。权限或网络错误不会被当作撤回忽略。

撤回消息缺少父级字段时，不能据此认定它是根。只有回复列表、消息元数据或已知根映射能够确认根身份时，才报告根撤回。空列表且根身份未知时省略 `rootMessage`。

回复需传 `replyToMessageId`。目标消息已有话题时，文本、媒体、普通卡片和模板卡片默认留在该话题。显式 `replyInThread: false` 保持有效。没有回复目标的发送不会自动继承任务话题。

沙箱发送去重区分默认、显式 `true` 和显式 `false`，不会把默认话题回复与相同正文的主频道回复误判为重复。

默认回复会先读取目标消息的话题信息，固定本次实际回复位置，再检查去重并发送。根消息后来创建话题后，默认发送相同正文不会被此前的主频道回复拦截。读取目标消息失败时，本次发送会报错，不会猜测回复位置。

自动回复的路由查询沿用对应发送操作的写权限检查，仅向沙箱返回是否在话题内回复。关闭绑定会话写限制后，跨共享会话的默认回复仍可发送。通用 `getMessage` 的跨会话读取限制保持不变。

发送调用在首次等待前序列化正文，并快照选项及提及列表。等待期间修改原对象，不会改变本次正文检查、实际请求、去重身份或发送记录。

二次读取成功返回 `deleted: true` 与返回撤回业务错误一样处理，不会将空的合并转发占位文本当作可用根消息。

发送确认先单独格式化正文和媒体标签，再按 160 字符截断正文预览；话题和根消息标记另行附加，不占用正文预算。
