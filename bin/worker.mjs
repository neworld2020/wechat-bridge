import { startAgentService } from '../lib/agent-service.mjs'
import { root } from '../lib/store.mjs'
process.umask(0o077)
try {
  const service = await startAgentService(process.env.WANDS_BRIDGE_HOME || root)
  if (!service) throw Error('缺少本机 collaboration.json。')
  console.log('WANDS 协作进程已启动')
  for (const name of ['SIGINT', 'SIGTERM'])
    process.once(name, async () => {
      await service.close()
      process.exit(0)
    })
} catch {
  console.error('协作进程未启动，请检查本机配置、访问权限和服务状态。')
  process.exitCode = 1
}
