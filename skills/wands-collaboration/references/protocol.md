# 协作工具参数

每个 JSON 对象是一条独立工具调用。收件方的 authorized 只描述自动查询的长期范围。一次授权成功与否看 status 和 history，不能据 authorized=false 说未获批准。示例姓名和编号均为虚构。文中的时间字段均用 Unix 毫秒。

## 查询与发现

| 调用 | 返回 |
| --- | --- |
| `{"op":"status"}` | 当前成员、轮询是否在线、上次成功时间和待办计数 |
| `{"op":"sync"}` | 主动同步一次。可能处理已授权的任务或草稿，不要循环等待 |
| `{"op":"members","query":"小林"}` | 匹配姓名、别名或稳定 ID，省略 query 返回所有受邀成员 |
| `{"op":"discover","owner":"lin","query":"进度"}` | 当前成员可用的技能，两个筛选参数都可省略 |
| `{"op":"list","direction":"out","peer":"lin","status":"waiting_sender"}` | 委托列表，筛选可省略。in 收到，out 发出 |
| `{"op":"notices"}` | 本机待决定、待补充或未读结果 |
| `{"op":"inspect","id":"请求ID"}` | 原委托、当前 version、history、local。对外文字或技能返回在末条 history |
| `{"op":"seen","id":"请求ID","version":2}` | 已向主人展示结果后再标记。不会授权 |

## 提交

```json
{"op":"request","key":"644d6a45-a22c-4516-8d42-73599c817270","to":"song","skill":"experiment.p90","args":{"runId":"6-332-main","version":"v1"},"text":"请提供正式实验的 P90，仅用于组内周报。","allowContact":true,"origin":"本周实验进展","continue":{"file":"weekly.md"}}
```

- key 使用新 UUID，原样重试。to 使用成员 ID。text 发给对方。allowContact 默认 false，true 可能通知本人。expiresAt 可选，默认七天。origin 是本机原任务提示。continue 为可选本机续写计划，只支持两个实验查询和已存在的 Markdown 草稿，文件名相对本机已配置的周报目录。
- 留言使用 `message`、空 args 和明确的 allowContact=true。实验进度 `experiment.status` 和误差 `experiment.p90` 需要 runId，尽量附 version。未开放但明确允许向指定本人申请的指标也可直接提交。
- `wands.availability` 用 `{"date":"2026-12-23","start":"15:00","end":"16:00"}` 查询香港时间当天整体排期，不预订。`wands.publications` 用 `{"query":"Tracking"}` 搜索公开论文。

## 变更与回执

`{"op":"respond","id":"请求ID","version":2,"action":"ask","text":"会用在哪份材料里？"}` 使用 inspect 得到的最新版本。同一事项变更后，旧版本会被拒绝。结果不明时先查，禁止自动换版本重试授权。

| 谁在处理 | 可用 action |
| --- | --- |
| 收件人面对 waiting_owner | allow 仅运行申请的技能一次，decline 婉拒，ask 指定对外问题，complete 指定对外答复 |
| 发起人面对 waiting_sender | reply 指定答复。需要补齐参数时加 args 对象，按字段合并。变更目标将使原补写失效 |
| 发起人面对任一未结束请求 | cancel 撤回，先核实状态再报告。已提供的结果无法收回 |

`{"op":"stop","id":"请求ID"}` 只停止该项的本地补写。submitted 是等待接收方处理，completed、declined、failed、cancelled、expired 分别为已回复、婉拒、失败、撤回和过期。local.state 为 applied 才能说已补写，conflict 或 failed 时展示结果和 local.outcome，交由主人决定如何处理。

## 管理共享

- `{"op":"skills"}` 查本机可用技能、组和最近变更。加 peer 可看某人能调用的技能。
- `{"op":"preview","skill":"experiment.status","scope":"group:location"}` 查旧范围、新范围和新受众。scope 可选 off、all 或本人所在的 group:组名。until 可选。范围覆盖配置源里的全部对应记录，组成员以后可变。不能表达部分实验、单人或滚动时间窗时，应说明限制并保留逐次许可。
- `{"op":"publish","skill":"experiment.status","scope":"group:location","confirmation":"预览返回值"}` 复用预览的全部选项和 confirmation。若预览过期或变更，重新核对。成功后再查 skills 确认。不要把内部确认值展示给用户。
