# 云空间策略与人/群白名单

为云空间（Ecpan）通道的私聊与群聊提供**入站准入与逐会话策略**：人与群白名单就是入站闸门（名单为空 = 全部拒绝；未加入的人/群，消息不会被接收、不会创建会话、不会自动回复），并继续提供命令权限、群内免 @、steer 门槛。界面以「人白名单 + 群白名单」呈现，不要求用户理解会话键。

> 0.2.0 起需与连接器 `@tigaly/dsh-im-connector-ecpan` 0.2.0 成对升级。本包通过 `ctx.ecpanPolicy` 的 `admission` / `admissionContractVersion:1` / `admissionSnapshot()` / `onChange()` 暴露名单快照，连接器据此派生每聊天官方 source 做真正的前置入站准入；面板顶部显示闸门状态，连接器不匹配或服务未就绪时显示未生效警告。

## 云空间三件套之一

云空间能力拆成三个插件，**必须一起安装**，单独装这一个不会生效：

| 包 | 负责 |
|---|---|
| `@tigaly/dsh-im-connector-ecpan` | 官方 IM 连接器，持有唯一的一条 CDP 连接 |
| **`@tigaly/dsh-ecpan-policy`**（本包） | 逐会话策略与人/群白名单 |
| `@tigaly/dsh-ecpan-cloud` | 云内容：个人/群空间、知识库、协作、WPS |

```powershell
pnpm --dir $env:DSH_HOME\profiles\desktop add @tigaly/dsh-im-connector-ecpan @tigaly/dsh-ecpan-policy @tigaly/dsh-ecpan-cloud
```

装完重启 DSH。

## 配置入口

**左侧导航 →「云空间」页**。人与群白名单、云内容开关、Grant 授权都在那一页，插件详情页只放说明文档。

## 它补的四件事（入站准入 + 命令权限 + 免 @ + steer 门槛）

| 缺口 | 官方为什么不够 | 本插件怎么补 |
|---|---|---|
| 逐聊天/逐用户命令权限 | `dsh-im-session-commands` 的 `allow/admins` 是插件行级配置 | 前置监听器按会话与用户判定，拒绝时回中文文案并 `handled` |
| 群内免 @ | `addressed` 在入库时硬编码 | 同一监听器判定 `addressed === false` 且会话 `freeResponse` 为真时自行投递 |
| 每聊的 steer 门槛 | `dispatch.delivery` 没有权限概念 | 本应 `steer` 而发送者无权限时改投 `followup` |
| 入站准入 | 官方只有 Bots 页 `access.chats` 聊天白名单，没有 per-chat 成员名单与空名单全拒 | 名单即准入：只有 `users` 内的成员（群 `mode:"open"` 时为本群全部成员）会生成官方 source；空名单、`users=[]` 直聊、损坏/不可用存储一律无 source → 全拒且零副作用 |

## 准入语义（0.2.0）

- **唯一权威**：policy 闸门激活时，ecpan 入站准入只由 `ecpan_policy` 存储的有效记录派生；官方 Bots 页 `access.chats` 不再参与准入，仅作卸载/未安装策略插件时的回退规则。策略包已装但服务未启动时连接器保持 fail-closed（无 ecpan source）。
- **空 = 全拒**：storage 为空、直聊 `users=[]`、群 allowlist `users=[]`、记录损坏、存储不可用、`chatKey` 非法/跨 bot → 不生成 source → 官方 admission 直接丢弃（不存 `im_messages`、不发 `im/message`、不建会话、不回复）。
- **显式 open 例外**：只有群记录 `mode === "open"` 允许 `users: []`（本群全员）；直聊即使 `mode:"open"` 也必须 `users` 非空。`mode` 现在是**成员准入范围**（仅名单内成员可触发 / 群内所有成员都可触发，仍仅限本群），面板切到 `open` 需要行内二次确认。
- **不参与准入的字段**：`canExecuteCommands`、`freeResponse`、`steerRequiresCommand`、`privateOnlyCommands` 只影响已准入者的命令权限、群免 @ 与 steer 降级。
- **ID 规则**：聊天键 `"<satoriId>|<chatId>"` 恰好 2 段（直聊 `u` + 裸 uid，群 `g` + 裸 groupId）；`users[].id` 为**裸 `sender.id`**（不带 `u` 前缀，不自动归一化，前缀不匹配即不放行）。
- **热生效**：写入落盘成功 → 内存提交 → 同步通知 → 连接器全量 reconcile → 重新 pump，无需重启；写失败零变更（`put`/`delete` 失败抛 `ecpan-policy-unavailable`，旧规则继续生效）。
- **卸载/回退**：运行期停用/卸载本插件 → 连接器立即回落 `legacy`（官方 `access.chats` 重新管准入）；冷启动时策略包不在安装树 → `legacy`；策略包已装但服务未出现 → `pending`（fail-closed）。
- **Handler 第二道防线**：未准入/不可用一律静默 `ignored`，不 `next()`、不回复、不建会话、不投递；仅已准入但不归本插件投递的消息（普通消息、有权限的命令、未开免 @ 的群消息）才 `next()` 交回官方 router。
- **面板**：顶部显示闸门状态（`gate-active` / `gate-inactive`）与官方白名单不再参与准入的提示；空名单警告与仅内存存储警告说明「全部拒绝」。

## 参数格式

- 用户 ID 只允许 `[A-Za-z0-9_-]{1,128}`；字段仍为原五字段模型（`mode`、`users`、`freeResponse`、`steerRequiresCommand`、`privateOnlyCommands`），不新增字段；布尔字段强校验，非法输入返回 `ecpan-policy-invalid`，不改动既有记录。
- 群 ID 允许 `g` 前缀，只去一次。
- `ctx.ecpanPolicy` 新增 `admission: true`、`admissionContractVersion: 1`、`admissionSnapshot()`、`onChange(listener)`；`status()` 追加 `admission`、`admissionContractVersion`、`connectorGate`。Remote 端点仍为 8 个，`admissionSnapshot`/`onChange` 不进 wire 方法表。

详见包内 `README.md`。
