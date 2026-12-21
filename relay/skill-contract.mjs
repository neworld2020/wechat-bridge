// Shared by YunGuo and the dependency-free Relay. Catalog data is untrusted.
// Interpret a bounded JSON Schema subset without evaluating patterns or fetching references.
const object = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const types = new Map([
  ['object', object],
  ['array', Array.isArray],
  ['string', (v) => typeof v === 'string'],
  ['boolean', (v) => typeof v === 'boolean'],
  ['integer', Number.isSafeInteger],
  ['number', Number.isFinite],
  ['null', (v) => v === null],
])
const fieldName = (s) =>
  typeof s === 'string' &&
  /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/.test(s) &&
  !['__proto__', 'constructor', 'prototype'].includes(s)
const keywords = new Map([
  ['object', ['properties', 'required', 'additionalProperties']],
  ['array', ['items', 'minItems', 'maxItems']],
  ['string', ['minLength', 'maxLength', 'enum']],
  ['integer', ['minimum', 'maximum', 'enum']],
  ['number', ['minimum', 'maximum', 'enum']],
])
function validNode(node, depth) {
  if (!object(node) || depth > 6 || !types.has(node.type)) return false
  const allowed = ['type', 'description', ...(keywords.get(node.type) ?? ['enum'])]
  if (Object.keys(node).some((key) => !allowed.includes(key))) return false
  if (node.description !== undefined && typeof node.description !== 'string') return false
  if (
    node.enum !== undefined &&
    !(
      Array.isArray(node.enum) &&
      node.enum.length &&
      new Set(node.enum).size === node.enum.length &&
      node.enum.every(types.get(node.type))
    )
  )
    return false
  if (node.type === 'object') {
    const { properties = {}, required = [], additionalProperties = true } = node
    return (
      object(properties) &&
      typeof additionalProperties === 'boolean' &&
      Object.entries(properties).every(([k, v]) => fieldName(k) && validNode(v, depth + 1)) &&
      Array.isArray(required) &&
      new Set(required).size === required.length &&
      required.every((k) => fieldName(k) && Object.hasOwn(properties, k))
    )
  }
  if (node.type === 'array' && node.items !== undefined && !validNode(node.items, depth + 1))
    return false
  for (const [lo, hi] of [
    ['minimum', 'maximum'],
    ['minLength', 'maxLength'],
    ['minItems', 'maxItems'],
  ]) {
    for (const n of [node[lo], node[hi]]) {
      if (n === undefined) continue
      if (!Number.isFinite(n) || (lo !== 'minimum' && (!Number.isSafeInteger(n) || n < 0)))
        return false
    }
    if (node[lo] > node[hi]) return false
  }
  return true
}

export function contractError({ caller_instructions: instructions, input_schema: schema }) {
  if (
    instructions !== undefined &&
    !(
      typeof instructions === 'string' &&
      instructions.trim() &&
      instructions.length <= 4000 &&
      !instructions.includes('\0')
    )
  )
    return 'caller_instructions'
  if (
    schema !== undefined &&
    !(
      schema?.type === 'object' &&
      validNode(schema, 1) &&
      Buffer.byteLength(JSON.stringify(schema)) <= 16384
    )
  )
    return 'input_schema'
}

// Explicit allowlist: never copy an entire manifest or source into discovery.
export function publicContract({ caller_instructions, input_schema }) {
  return {
    ...(caller_instructions !== undefined && { caller_instructions }),
    ...(input_schema !== undefined && { input_schema }),
  }
}

// Report only declared paths and constraints, never submitted values or unknown keys.
export function argumentError(schema, value, path = 'args') {
  if (schema === undefined) return
  if (!types.get(schema.type)(value)) return path + ' 应为 ' + schema.type
  if (schema.enum && !schema.enum.includes(value)) return path + ' 不在允许的选项中'
  if (schema.type === 'object') {
    const properties = schema.properties ?? {}
    for (const k of schema.required ?? [])
      if (!Object.hasOwn(value, k)) return '缺少必填参数 ' + path + '.' + k
    for (const k of Object.keys(value)) {
      if (!Object.hasOwn(properties, k)) {
        if (schema.additionalProperties === false) return path + ' 含未声明的参数'
        continue
      }
      const error = argumentError(properties[k], value[k], path + '.' + k)
      if (error) return error
    }
  } else if (schema.type === 'array') {
    if (value.length < schema.minItems || value.length > schema.maxItems)
      return path + ' 项数不符合要求'
    if (schema.items)
      for (const [i, item] of value.entries()) {
        const error = argumentError(schema.items, item, path + '[' + i + ']')
        if (error) return error
      }
  } else if (schema.type === 'string') {
    const n = [...value].length
    if (n < schema.minLength || n > schema.maxLength) return path + ' 长度不符合要求'
  } else if (value < schema.minimum || value > schema.maximum) return path + ' 超出允许范围'
}
