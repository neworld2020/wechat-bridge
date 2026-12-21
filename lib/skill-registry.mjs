import { publicContract, contractError, argumentError } from '../relay/skill-contract.mjs'
import { validatePublicDescription } from './skill-sources.mjs'
import { validate } from './relay-client.mjs'

// Only code supplied directly by the trusted host can register a handler.
// Neither an installed skill, a scope, a relay entry nor a message grants it.
export function skillRegistry(skills = []) {
  const handlers = new Map()
  for (const item of skills) {
    const { id, description, execute } = item
    validate(!contractError(item), '本机技能的调用要求无效。')
    if (item.caller_instructions) validatePublicDescription(item.caller_instructions)
    if (item.input_schema) validatePublicDescription(JSON.stringify(item.input_schema))
    validate(
      typeof id === 'string' &&
        /^[A-Za-z0-9][A-Za-z0-9_.:@-]{0,127}$/.test(id) &&
        id !== 'message' &&
        !handlers.has(id),
      '技能标识无效、重复或已保留。',
    )
    validate(
      typeof description === 'string' &&
        description.trim() &&
        description.length <= 16384 &&
        typeof execute === 'function',
      '本机技能需要说明和处理函数。',
    )
    handlers.set(id, { id, description, execute, ...structuredClone(publicContract(item)) })
  }
  async function run(id, args, signal) {
    const handler = handlers.get(id)
    validate(handler, '这项请求没有对应的本机技能。你可以直接回复对方。')
    const error = argumentError(handler.input_schema, args)
    if (error) return { type: 'failed', text: error }
    try {
      const result = await handler.execute(structuredClone(args), signal)
      if (
        ['completed', 'ask', 'failed'].includes(result?.type) &&
        typeof result.text === 'string' &&
        result.text.trim() &&
        result.text.length <= 16384
      ) {
        // Keep room for the relay envelope, including escaped strings.
        const body = JSON.stringify({
          type: result.type,
          text: result.text,
          data: result.type === 'completed' ? result.data : undefined,
        })
        if (Buffer.byteLength(body) < 64000) {
          const output = JSON.parse(body)
          const { data } = output
          if (
            data === undefined ||
            (data && typeof data === 'object' && !Array.isArray(data) && validFields(data))
          )
            return output
        }
      }
    } catch {
      signal.throwIfAborted()
    }
    return { type: 'failed', text: '技能没有返回可用结果。' }
  }
  return {
    catalog: [...handlers.values()].map(({ execute, ...item }) => item),
    known: (id) => handlers.has(id),
    describe: (id) => handlers.get(id)?.description,
    run,
  }
}
function validFields(value, depth = 1) {
  if (depth > 16) return false
  if (!value || typeof value !== 'object') return true
  return Object.keys(value).every(
    (key) =>
      !['__proto__', 'prototype', 'constructor'].includes(key) &&
      validFields(value[key], depth + 1),
  )
}
