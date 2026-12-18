# 协作工具参数

每个 JSON 对象是一条独立工具调用。收件方的 authorized 只描述自动查询的长期范围。一次授权成功与否看 status 和 history，不能据 authorized=false 说未获批准。示例姓名和编号均为虚构。文中的时间字段均用 Unix 毫秒。

## 查询与发现

| 调用 | 返回 |
| --- | --- |
| `{"op":"status"}` | 当前成员、轮询是否在线、上次成功时间和待办计数 |
| `{"op":"sync"}` | 主动同步一次。可能处理已授权的委托与后续动作，不要循环等待 |
| `{"op":"members","query":"小林"}` | 匹配姓名、别名或稳定 ID，省略 query 返回所有受邀成员 |
| `{"op":"discover","owner":"lin","query":"进度"}` | 当前成员可用的技能，两个筛选参数都可省略 |
| `{"op":"list","direction":"out","peer":"lin","status":"waiting_sender"}` | 委托列表，筛选可省略。in 收到，out 发出 |
| `{"op":"notices"}` | 本机待决定、待补充或未读结果 |
| `{"op":"inspect","id":"请求ID"}` | 原委托、当前 version、history、local。对外文字或技能返回在末条 history |
| `{"op":"seen","id":"请求ID","version":2}` | 已向主人展示结果后再标记。不会授权 |

## 提交

```json
{"op":"request","key":"644d6a45-a22c-4516-8d42-73599c817270","to":"song","skill":"message","args":{},"text":"你现在方便聊一下吗？","allowContact":true}
```

- key 使用新 UUID，原样重试。to 使用已核实的成员 ID。text 发给对方。allowContact 默认 false，true 允许转交本人。expiresAt 可选，默认七天。origin 是本机原任务提示，不发给对方。
- 直接留言使用 `message`、空 args 和明确的 allowContact=true。自动查询使用对方目录返回的技能 ID，只传说明中要求的参数。只允许自动查询且目录没有匹配项时，告知用户当前无法自动完成，禁止改发留言。
- 本机和中转目录均可为空。只有本机已注册的处理器可执行技能。工作端不能通过委托注册代码、安排本地自动动作或授予他人本机工具权限。

## 变更与回执

`{"op":"respond","id":"请求ID","version":2,"action":"ask","text":"会用在哪份材料里？"}` 使用 inspect 得到的最新版本。同一事项变更后，旧版本会被拒绝。结果不明时先查，禁止自动换版本重试授权。

| 谁在处理 | 可用 action |
| --- | --- |
| 收件人面对 waiting_owner | allow 仅运行已注册的申请技能一次，decline 婉拒，ask 指定对外问题，complete 指定对外答复 |
| 发起人面对 waiting_sender | reply 指定答复。需要补齐参数时加 args 对象，按字段合并。变更参数将使原先授权的本地后续动作失效 |
| 发起人面对任一未结束请求 | cancel 撤回，先核实状态再报告。已提供的结果无法收回 |

`{"op":"stop","id":"请求ID"}` 只停止本机已有的等待中后续动作，保留委托。submitted 表示等待接收方处理，completed、declined、failed、cancelled、expired 分别为已回复、婉拒、失败、撤回和过期。若另外有本地后续动作，根据 local.state 和 local.outcome 单独报告其结果。

## 管理共享

- `{"op":"skills"}` 查本机已注册的共享能力、组和最近变更。列表为空则无可发布的技能。加 peer 可看某人能调用的技能。
- `{"op":"preview","skill":"已注册技能ID","scope":"group:本人所在组ID"}` 查旧范围、新范围和新受众。scope 可选 off、all 或本人所在的 group:组名。until 可选。授权按整个技能划分，组成员以后可变。不能表达某些参数、单人或滚动时间窗等限制时，应说明限制并保留逐次许可。
- `{"op":"publish","skill":"已注册技能ID","scope":"group:本人所在组ID","confirmation":"预览返回值"}` 复用预览的全部选项和 confirmation。若预览过期或变更，重新核对。成功后再查 skills 确认。不要把内部确认值展示给用户。
