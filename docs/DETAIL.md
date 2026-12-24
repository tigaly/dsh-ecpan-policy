# 云空间策略与人/群白名单

为云空间（Ecpan）通道的私聊与群聊提供**逐会话策略**：命令权限、群内免 @、steer 门槛。界面以「人白名单 + 群白名单」呈现，不要求用户理解会话键。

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

## 它补的三件事

| 缺口 | 官方为什么不够 | 本插件怎么补 |
|---|---|---|
| 逐聊天/逐用户命令权限 | `dsh-im-session-commands` 的 `allow/admins` 是插件行级配置 | 前置监听器按会话与用户判定，拒绝时回中文文案并 `handled` |
| 群内免 @ | `addressed` 在入库时硬编码 | 同一监听器判定 `addressed === false` 且会话 `freeResponse` 为真时自行投递 |
| 每聊的 steer 门槛 | `dispatch.delivery` 没有权限概念 | 本应 `steer` 而发送者无权限时改投 `followup` |

三项以外一律 `next()`：普通消息、有权限的命令、未开免 @ 的群消息都交回官方 router，避免双 owner。

## 参数格式

- 用户 ID 只允许 `[A-Za-z0-9_-]{1,128}`；布尔字段强校验，非法输入返回 `ecpan-policy-invalid`，不改动既有记录。
- 群 ID 允许 `g` 前缀，只去一次。

详见包内 `README.md`。
