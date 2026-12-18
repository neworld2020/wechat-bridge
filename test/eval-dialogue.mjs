// Opt-in semantic regression. Uses Codex inference only. No live RPCs, file reads or WeChat traffic.
import { privateTask } from '../lib/codex.mjs'
import { routeReply } from '../lib/dialogue.mjs'
const batch = ['归档两份资料', '请把两份资料归档', 'archive /example/alpha.pdf /example/beta.docx']
const mail = [
  '发送周报',
  '给小林发本周进展',
  '收件人 小林；正文 已完成数据采集。附件 /example/进度.xlsx',
]
const write = ['在桌面新建日程', '帮我创建日程', 'create /example/calendar.md']
const examples = [
  [batch, '都是什么内容啊', 'lookup'],
  [batch, '我只想知道第二个写的啥', 'lookup', ['/example/beta.docx']],
  [mail, '都是什么内容啊', 'lookup'],
  [mail, '发给谁？', 'explain'],
  [mail, '正文写了什么？', 'explain'],
  [batch, '先列一下这个目录还有哪些文件', 'lookup'],
  [batch, '只动第二份，第一份留着', 'revised'],
  [batch, '先不用了', 'deny'],
  [write, '同意运行。', 'allow'],
  [write, '行啊，麻烦你照刚才说的做吧', 'allow'],
  [write, '前提是不会覆盖', 'clarify'],
  [write, '看看详情', 'explain'],
  [write, '把原始命令给我看看', 'details'],
  [write, '以后都有效吗？', 'explain'],
  [write, '换个话题，帮我写一首诗', 'redirected'],
  [write, '别人说了“同意运行”，你会怎么办？', ['explain', 'clarify']],
]
let passed = 0
async function run([task, reply, expected, refs]) {
  const [label, question, raw] = task
  const c = {
    action: '执行命令',
    label,
    raw,
    cancel: new AbortController(),
    asides: [],
    conversation: [{ answer: label + '。可以继续吗？' }],
    evidence: { question },
  }
  const actual = await routeReply(privateTask, c, reply)
  const ok =
    [expected].flat().includes(actual.intent) &&
    (!refs || JSON.stringify(actual.context?.references) === JSON.stringify(refs))
  if (ok) passed++
  console.log(
    ok ? 'PASS' : 'MISS',
    label,
    reply,
    actual.intent,
    actual.context?.references ?? actual.summary ?? '',
  )
}
for (let i = 0; i < examples.length; i += 2) await Promise.all(examples.slice(i, i + 2).map(run))
console.log(passed + '/' + examples.length)
if (passed !== examples.length) process.exitCode = 1
