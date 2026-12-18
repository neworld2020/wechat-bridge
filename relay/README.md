# WANDS Relay

实验室部署一份 Relay，每位受邀成员在自己的设备上运行 Bridge。日常收发、追问、授权和撤回都在工作 Agent 的对话里处理。Relay 验证身份，保存委托、答复和投递事件。接入后可以直接留言，技能目录默认空白。技能实现和本地后续动作留在个人设备。

## 在本机启动

从仓库根目录运行，使用 Node.js 22.14 或更高版本。Relay 使用内置 HTTP 和 SQLite，无需另外安装数据库。

1. 在每台设备上分别生成一对随机凭据。只把 `tokenHash` 交给中转管理员。原始 `token` 留给该成员的 Bridge，请勿贴进聊天记录或提交到 Git。

   ```sh
   node --input-type=module <<'JS'
   import { randomBytes, createHash } from 'node:crypto'
   const token = randomBytes(32).toString('base64url')
   const tokenHash = createHash('sha256').update(token).digest('hex')
   console.log(JSON.stringify({ token, tokenHash }))
   JS
   ```

2. 在仓库外创建配置文件，例如 `~/.wands-relay/relay.local.json`。把两个占位符分别换成上一步的 64 位小写十六进制摘要。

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
   chmod 700 "$HOME/.wands-relay"
   chmod 600 "$HOME/.wands-relay/relay.local.json"
   node relay/server.mjs "$HOME/.wands-relay/relay.local.json"
   ```

默认只监听 `http://127.0.0.1:17327`。同机调试可直接把这个地址填入 Bridge 的 `url`，`member` 填成员 ID，`token` 填原始设备凭据。跨机器部署时在 Relay 前配置 HTTPS 反向代理，保留 Authorization 和 Idempotency-Key 请求头，关闭敏感头和正文日志。Relay 本身仅提供 HTTP。

## 成员和登录

- 成员 ID 长期绑定同一个人。修改凭据、成员或分组后重启 Relay。移除成员会阻止该身份再次登录，重新分配旧 ID 会暴露历史委托。一个身份应只运行一台执行设备。
- 使用设备凭据时，每人配置 `tokenHash`。本地测试也可以改用明文 `token`，二者选一。凭据不能重复，分组由管理员维护。
- 可选 WANDS 登录。在顶层设置可信的 `wandsVerifyUrl`，值为完整的 HTTPS 验证地址，例如 `https://wands.example.org/api/auth/verify`。在成员上配置 `wandsId` 匹配该接口返回的个人 ID。Relay 将 Bearer 凭据转给该地址做 GET 验证，要求已邀请、`status=active` 且有 `role`。共享账号缺少个人身份信息时无法登录。验证超时为 5 秒，不跟随重定向。
- 若混用两种登录，先本地检查设备凭据。未命中的 Bearer 值也会转交配置的 WANDS 验证服务。只允许 WANDS 登录时应省略设备凭据。

## HTTP 协议

所有请求使用 `Authorization: Bearer <token>`，写入使用 JSON。请求体上限 64 KiB，嵌套最多 16 层，单条文本上限 16384 个 UTF-16 代码单元。成员 ID 与技能 ID 以英文字母或数字开头，可包含 `_.:@-`，最长 128 字符。服务保留成员 ID `relay`。

| 请求 | 行为 |
| --- | --- |
| `GET /v1/me` | 返回本人的 `{id,name,groups}` |
| `GET /v1/members` | 返回 `{members:[{id,name,aliases}]}` |
| `PUT /v1/capabilities` | 以 `{skills:[{id,description,scope}]}` 完整替换本人目录，空数组撤销全部 |
| `GET /v1/capabilities` | 返回对当前调用者可见的 `{skills:[{id,description,scope,owner}]}` |
| `GET /v1/audience?scope=group%3Ateam` | 预览共享对象，返回 `{members:[成员ID,...]}`，排除本人。可查自己的组、all 或 off，不改变发布范围 |
| `POST /v1/inboxes/:id/requests` | 向另一位成员提交 `{skill,text,args?,allowContact?,expiresAt?}`，返回 201 和委托当前状态 |
| `GET /v1/requests` | 返回本人参与的 `{requests:[...]}`，按创建时间倒序 |
| `GET /v1/requests/:id` | 返回单条完整委托，仅参与双方可查看 |
| `POST /v1/requests/:id/updates` | 提交 `{version,action,text?,args?,data?}`，返回更新后的委托 |
| `GET /v1/device/events?after=N` | 返回当前成员可见的 `{events:[{seq,requestId,version}]}`，每页最多 100 条 |

每次 POST 必须带 `Idempotency-Key`，长度 1 到 180 个可见 ASCII 字符，不含空格。每项新操作使用新的随机键，网络重试复用原键和相同内容。服务按身份去重，忽略对象键顺序。相同提交返回原委托的最新状态，复用键发送不同操作会返回 409。成功状态、事件和去重记录在同一事务中写入。

发送普通留言时，工作端使用 `skill: "message"` 和 `allowContact: true`。留言由接收人决定如何回复，不依赖技能目录。技能目录只保存已发布的技能标识、描述和范围。Relay 不加载任何人的 SKILL 或代码。

技能范围 `all` 面向全体受邀成员，`group:team` 要求双方都属于 team 组，`off` 不保存到目录。未发布或无权自动调用的技能仍可提交申请。Relay 在读取时向接收方附加 `authorized` 和 `fromGroups`，接收方还需复核本机规则。自动回复结果提交时，Relay 会在事务内重新校验发布范围。

## 委托状态机

每条委托包含 `id,from,to,version,status,skill,args,text,allowContact,expiresAt,history`。发起人取自登录身份，初始版本为 1，状态为 `submitted`。每次转换增加一个版本，历史项记录 `actor,action,text,version`，结果可附加 `data` 对象。回复须携带当前版本。

| 当前状态 | 操作者 | 动作 | 新状态与条件 |
| --- | --- | --- | --- |
| submitted | 接收方 | hold | waiting_owner，仅当发起人明确允许联系本人 |
| submitted 或 waiting_owner | 接收方 | ask | waiting_sender，向发起人追问，文字不能为空 |
| waiting_sender | 发起人 | reply | submitted，补充文字或 args，同名参数覆盖，保留原始请求文字 |
| submitted | 接收方 | complete | completed，自动返回结果时技能必须仍对发起人开放 |
| waiting_owner | 接收方 | complete | completed，转交后由本人明确答复 |
| 任一未结束状态 | 接收方 | decline 或 fail | declined 或 failed |
| 任一未结束状态 | 发起人 | cancel | cancelled |
| 任一未结束状态 | Relay | expire | expired，达到截止时间时生效 |

`allowContact` 默认 false，此时允许向发起人补问，但不能转交接收人本人。截止时间为 Unix 毫秒，默认七天。每次已认证访问先处理到期委托，离线或重启也不会延长有效期。所有终态都不可再更新。

错误响应为 `{error: 机器可读错误码}`。参数错误返回 400，凭据无效返回 401，无权执行返回 403，记录不存在或不属于本人返回 404，版本、权限变更或状态冲突返回 409，正文过大返回 413，身份服务不可用返回 503。遇到 409 应重新读取委托并决定后续处理。

## 投递和数据保留

设备从 `after=0` 开始，按序拉取事件，获取每项委托最新版本。完成本机持久化后再保存游标。重复事件可按委托 ID 和版本识别。序号全局递增，其他成员的事件会造成正常跳号。若游标超过服务端最高序号，例如恢复了较早的备份，返回 `{events:[],reset:true}`，客户端从 0 重新同步。投递记录不代表对方已读。

SQLite 可读取委托和回复正文，建议使用独立私有目录。默认保留历史。可在顶层配置 `"retentionDays": 7` 等正整数，在委托结束指定天数后的下一次访问清空正文、参数和结果，保留状态、参与者、技能 ID、事件和去重记录。已清理的委托标记 `redacted:true`，不能触发新的本地后续动作。该选项只处理 Relay 当前数据库的逻辑记录，设备本地副本、数据库日志和备份需单独管理。

在仓库根目录运行 `node --test test/relay.test.mjs` 可用临时 SQLite 和本机随机端口验证协议。测试使用虚构身份和模拟 WANDS 验证服务。
