# YunGuo（云果）中转服务

实验室部署一份 Relay，每位受邀成员在自己的设备上运行 YunGuo。日常收发、追问、授权和撤回都在工作 Agent 的对话里处理。Relay 验证身份，保存委托、答复和投递事件。接入后可以直接留言，技能目录默认空白。技能的执行和本地后续动作留在个人设备。允许复制的技能包只在对方申请时按版本中转。

## 正式 WANDS 身份认证

实验室的生产地址为 `https://app.wands.hk/api/bridge`，使用[动态目录配置](../deploy/relay.example.json)和[部署说明](../deploy/README.md)。用户在微信中按需打开一次性链接，或从[本机设置](http://127.0.0.1:17326/?settings=wands)登录。

- 同时配置同源的 `wandsDirectoryUrl` 和 `wandsVerifyUrl`，只允许 HTTPS 或本机回环 HTTP。此模式不能混用 `members`、预设设备密钥或固定身份。使用 `wandsExcludeIds` 显式排除共享账号的 UUID。
- WANDS 访问令牌的验证由 GET `/auth/verify` 决定，结合 GET `/users` 目录校验 UUID、在组状态和角色。目录包含所有有资格的成员，返回给用户的成员字段仅有 ID、姓名和别名。全体成员属于 `wands` 组。角色不授予管理中转的能力。
- 查询可复用最长 45 秒的成员目录和验证结果，按令牌摘要索引且不超过 JWT 过期时间。没有有效过期信息的令牌逐次验证。写入前重新拉取成员目录，身份服务不可用时停止受理需要重新核验的操作。不得把刷新凭据或密码发给 Relay。
- 手机授权只在动态目录模式提供。手机在 `/mobile/` 使用 WANDS 登录，Mac 仅收到 YunGuo 限定凭据。中转为这类凭据保存摘要、成员、角色和到期时间，最长 30 天，仍要核对目录中的成员状态和角色。
- 现有静态名单配置仍可用于独立部署和本地调试。下列设备密钥步骤只适用于静态模式。

## 在本机启动

从仓库根目录运行，使用 Node.js 22.14 或更高版本。Relay 使用内置 HTTP 和 SQLite，无需另外安装数据库。

1. 在每台设备上分别生成一对随机凭据。只把 `tokenHash` 交给中转管理员。原始 `token` 留给该成员的 YunGuo，请勿贴进聊天记录或提交到 Git。

   ```sh
   node --input-type=module <<'JS'
   import { randomBytes, createHash } from 'node:crypto'
   const token = randomBytes(32).toString('base64url')
   const tokenHash = createHash('sha256').update(token).digest('hex')
   console.log(JSON.stringify({ token, tokenHash }))
   JS
   ```

2. 在仓库外创建配置文件，例如 `~/.yunguo-relay/relay.local.json`。把两个占位符分别换成上一步的 64 位小写十六进制摘要。

   ```json
   {
     "host": "127.0.0.1",
     "port": 17327,
     "dbPath": "relay.sqlite",
     "members": [
       {"id":"lin","name":"小林","aliases":["Xiao Lin"],"groups":["team"],"tokenHash":"替换为小林的摘要"},
       {"id":"song","name":"小宋","groups":["team"],"tokenHash":"替换为小宋的摘要"}
     ]
   }
   ```

3. 限制配置目录的访问权限并启动进程。相对数据库路径以配置文件所在目录为基准。

   ```sh
   chmod 700 "$HOME/.yunguo-relay"
   chmod 600 "$HOME/.yunguo-relay/relay.local.json"
   node relay/server.mjs "$HOME/.yunguo-relay/relay.local.json"
   ```

默认只监听 `http://127.0.0.1:17327`。同机调试可直接把这个地址填入 YunGuo 的 `url`，`member` 填成员 ID，`token` 填原始设备凭据。跨机器部署时在 Relay 前配置 HTTPS 反向代理，保留 Authorization 和 Idempotency-Key 请求头，关闭敏感头和正文日志。Relay 本身仅提供 HTTP。

## 成员和登录

- 成员 ID 长期绑定同一个人。修改凭据、成员或分组后重启 Relay。移除成员会阻止该身份再次登录，重新分配旧 ID 会暴露历史委托。一个身份应只运行一台执行设备。
- 使用设备凭据时，每人配置 `tokenHash`。本地测试也可以改用明文 `token`，二者选一。凭据不能重复，分组由管理员维护。
- 可选 WANDS 登录。在顶层设置可信的 `wandsVerifyUrl`，值为完整的 HTTPS 验证地址，例如 `https://wands.example.org/api/auth/verify`。在成员上配置 `wandsId` 匹配该接口返回的个人 ID。Relay 将 Bearer 凭据转给该地址做 GET 验证，要求已邀请、`status=active` 且有 `role`。共享账号缺少个人身份信息时无法登录。验证超时为 5 秒，不跟随重定向。
- 若混用两种登录，先本地检查设备凭据。未命中的 Bearer 值也会转交配置的 WANDS 验证服务。只允许 WANDS 登录时应省略设备凭据。

## HTTP 协议

手机授权使用 `POST /v1/device/{操作}`，以 JSON 传参。`start` 生成独立的手机票据和设备票据，3 分钟有效。手机端使用 `inspect` 查询、`decline` 取消或带 WANDS 访问令牌调用 `approve`。Mac 用设备票据 `poll` 领取结果，接通后调用 `finish` 确认。首次登录或重新登录签发设备凭据，所有本人会话复用本机云果的登录。重新登录时须核对同一身份。中转仅为旧版 YunGuo 保留单独的对话确认接口，当前版本不会发起这类请求。待授权记录只在内存中，超时或重启会失效。`revoke` 使用设备凭据本身注销。

下表中的协作请求使用 `Authorization: Bearer <token>`，写入使用 JSON。请求体上限 64 KiB，嵌套最多 16 层，单条文本上限 16384 个 UTF-16 代码单元。成员 ID 与技能 ID 以英文字母或数字开头，可包含 `_.:@-`，最长 128 字符。服务保留成员 ID `relay`。

| 请求 | 行为 |
| --- | --- |
| `GET /v1/me` | 返回本人的 `{id,name,groups}` |
| `GET /v1/members` | 返回 `{members:[{id,name,aliases}]}` |
| `PUT /v1/capabilities` | 以 `{skills:[{id,description,caller_instructions?,input_schema?,scope,revision?,until?,local_run_only?,packageHash?}]}` 完整替换本人目录，空数组撤销全部 |
| `GET /v1/capabilities` | 返回对当前调用者可见的 `{skills:[{id,description,scope,revision?,until?,local_run_only?,packageHash?,owner}]}` |
| `GET /v1/audience?scope=group%3Ateam` | 预览共享对象，返回 `{members:[成员ID,...]}`，排除本人。可查自己的组、all 或 off，不改变发布范围 |
| `POST /v1/inboxes/:id/requests` | 向另一位成员提交 `{skill,text,args?,allowContact?,expiresAt?,revision?}`，返回 201 和委托当前状态 |
| `GET /v1/requests` | 返回本人参与的 `{requests:[...]}`，按创建时间倒序 |
| `GET /v1/requests/:id` | 返回单条完整委托，仅参与双方可查看 |
| `POST /v1/requests/:id/updates` | 提交 `{version,action,text?,args?,data?}`，返回更新后的委托 |
| `GET /v1/device/events?after=N` | 返回当前成员可见的 `{events:[{seq,requestId,version}]}`，每页最多 100 条 |

上表中的委托 POST 必须带 `Idempotency-Key`，长度 1 到 180 个可见 ASCII 字符，不含空格。每项新操作使用新的随机键，网络重试复用原键和相同内容。服务按身份去重，忽略对象键顺序。相同提交返回原委托的最新状态，复用键发送不同操作会返回 409。成功状态、事件和去重记录在同一事务中写入。

## 发布与调用

普通留言使用 `skill: "message"` 和 `allowContact: true`。保留名 `message` 不可发布。留言由接收人决定如何回复。技能在发布者设备执行。允许复制的包只在有请求时临时中转，不进入委托或事件记录。

- [调用前准备和参数结构](../skills/yunguo-collaboration/references/protocol.md#调用前准备)属于同一受众、同一版本的公开目录信息，与技能包复制权限独立。目录字段不合规时拒绝整次替换并保留旧目录。对匹配且可见的技能，在创建委托和合并 reply 参数后校验 args，失败返回 HTTP 422 和 `invalid_skill_args`，不写委托或事件。不可见或版本不匹配的请求不透露参数约束。
- `scope` 为 `all` 时覆盖全部受邀成员，`group:team` 要求双方都属于 team 组。`off` 不写入目录。`until` 为 Unix 毫秒，省略或填 null 表示不限制时间。到期后目录立即隐藏该项，领取和结果交付也会失败，即使执行设备尚未同步。
- `revision` 是发布者提供的 64 位十六进制发布版本。发布者应在重新发布、技能或授权条件变化时生成新值，撤回后重新开放也要更换。重复同步同一份目录时保留原值。不带 revision 的目录项仅兼容既有的只读处理器。
- 发送者可在提交时携带发现的 `revision`。省略时，Relay 在提交事务里绑定当前可用的发布版本。无权、未发布、已过期或预期版本不匹配的请求不能自动执行，之后扩大权限也不会让这些请求自动生效。显式指定版本但未能绑定时返回 `revision: null`。无法证明创建时有权的旧记录同样只允许人工处理。
- 接收端读取的 `authorized` 表示提交时及当前均有权调用同一发布版本。`fromGroups` 用于复核本机规则。两项信息都只提供给接收端。发起人可通过 `allowContact` 允许未能自动处理的请求转给本人。人工转交只可对已发布 SKILL 作文字回复，不能转为运行许可。

## 按需传输学习副本

只有 `local_run_only` 明确为 false 且有 `revision` 和 `packageHash` 的技能可以复制。两者分别标识一次发布和文件内容。旧条目缺少标记时只允许委托。复制不会触发代码执行。

| 接口 | 行为 |
| --- | --- |
| `POST /v1/copies` | 申请人指定 `owner, skill, revision`。返回 `id, phase, expiresAt`，相同的在途申请可复用 |
| `GET /v1/device/events` | 发布者有待传任务时，额外返回 `copies`，包含当前已收偏移，与普通委托游标无关 |
| `PUT /v1/copies/:id` | 仅发布者可传 `offset, chunk, final` 或 `decline: true`。压缩包按 Base64 字符分块，除最后一块外每块 60000 字符 |
| `GET /v1/copies/:id` | 仅申请人可查。返回 pending、declined 或 ready。ready 同时返回 `bundle, packageHash`，领取即清除 |

每次交付核对当前可见性与版本。传输最长 120 秒。撤销、资格变动、超时或服务重启会丢弃未交付的副本。Relay 应用使用内存暂存，不写入 SQLite。反向代理应关闭正文日志。已交付的副本不受后续撤回影响。

## 委托状态机

每条委托包含 `id,from,to,version,status,skill,args,text,allowContact,expiresAt,history`，有绑定的发布版本时还包含 `revision`。发起人取自登录身份。委托的 `version` 是状态序号，从 1 开始，每次转换递增。更新必须携带当前序号。委托补充信息时不会切换所绑定的 `revision`。

| 当前状态 | 操作者 | 动作 | 新状态与条件 |
| --- | --- | --- | --- |
| submitted | 接收方 | start | running，绑定的发布版本仍有效、双方仍有权、且没有人工转交历史 |
| submitted | 接收方 | hold | waiting_owner，仅当发起人明确允许联系本人 |
| submitted 或 waiting_owner | 接收方 | ask | waiting_sender，向发起人追问，文字不能为空 |
| running | 接收方 | ask | waiting_sender，仍获授权，且尚未执行需补充信息的操作 |
| waiting_sender | 发起人 | reply | submitted，补充文字或 args，同名参数覆盖，保留原始请求文字 |
| running | 接收方 | complete | completed，事务中再次核对发布版本、范围与期限，允许随结果提供 data |
| submitted | 接收方 | complete | completed，仅限未绑定 revision 的既有只读处理器，须仍获授权 |
| waiting_owner | 接收方 | complete | completed，人工答复。带版本的 SKILL 只能发送本人指定的文字 |
| submitted、waiting_owner 或 waiting_sender | 接收方 | decline | declined |
| submitted、waiting_owner 或 waiting_sender | 发起人 | cancel | cancelled |
| 任一未结束状态 | 接收方 | fail | failed，运行期间失去授权时只保留 Relay 提供的状态说明 |
| 任一未结束状态 | Relay | expire | expired，达到委托截止时间时生效 |

### 执行前的领取

1. 对带发布版本的技能，执行端先调用 `POST /v1/requests/:id/updates`，传入 `{"action":"start","version":1}`。用实际的最新状态序号替换示例值。每次竞争领取独立生成随机幂等键。Relay 在一个事务中核实身份、授权和版本，写入 running 以及新的事件。
2. **仅首次收到 `claimed:true` 且状态为 running 的直接回执才可以执行**。同键重试返回当前状态及 `claimed:false`，不同键竞争或重领返回 409。普通读取和事件通知不带 claimed。丢失领取回执时不能凭 running 再次执行。该规则防止重复执行，无法保证系统外的动作一定发生。
3. 执行端只在尚未产生副作用、确实需要发起方补充信息时使用 ask。发起方 reply 后须重新领取新状态序号，仍需匹配原发布版本。若已转交本人则禁止再领取。完成或失败回执丢失时仅按原幂等键重试回执，不重跑技能。
4. 执行中的委托无法撤回或再次领取。授权失效后，complete 和 ask 返回 409，执行端应以 fail 收尾。Relay 会丢弃本次 fail 中的自定义文字。运行中到期或在失去授权后报告失败，均附加 `outcomeUnknown:true`，需先核实外部效果，不能假定已回滚。

`allowContact` 默认 false，此时允许向发起人补问，但不能转交接收人本人。委托截止时间 `expiresAt` 为 Unix 毫秒，默认七天。每次已认证访问先处理到期委托，离线或重启也不会延长有效期。所有终态都不可再更新。

错误响应为 `{error: 机器可读错误码}`。参数错误返回 400，凭据无效返回 401，无权执行返回 403，记录不存在或不属于本人返回 404，版本、权限变更或状态冲突返回 409，正文过大返回 413，身份服务不可用返回 503。遇到 409 应重新读取委托并决定后续处理。

## 投递和数据保留

设备从 `after=0` 开始，按序拉取事件，获取每项委托最新版本。完成本机持久化后再保存游标。重复事件可按委托 ID 和版本识别。序号全局递增，其他成员的事件会造成正常跳号。若游标超过服务端最高序号，例如恢复了较早的备份，返回 `{events:[],reset:true}`，客户端从 0 重新同步。投递记录不代表对方已读。

SQLite 可读取委托和回复正文，建议使用独立私有目录。默认保留历史。可在顶层配置 `"retentionDays": 7` 等正整数，在委托结束指定天数后的下一次访问清空正文、参数和结果，保留状态、参与者、技能 ID、事件和去重记录。已清理的委托标记 `redacted:true`，不能触发新的本地后续动作。该选项只处理 Relay 当前数据库的逻辑记录，设备本地副本、数据库日志和备份需单独管理。

在仓库根目录运行 `node --test test/relay.test.mjs` 可用临时 SQLite 和本机随机端口验证协议。测试使用虚构身份和模拟 WANDS 验证服务。
