import { test } from 'node:test'
import assert from 'node:assert/strict'
import { argumentError, contractError } from '../relay/skill-contract.mjs'
import { skillRegistry } from '../lib/skill-registry.mjs'

const input_schema = {
  type: 'object',
  required: ['entries'],
  properties: {
    entries: {
      type: 'array',
      minItems: 1,
      maxItems: 2,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          name: { type: 'string', maxLength: 1 },
          count: { type: 'integer', minimum: 1, maximum: 5 },
          mode: { type: 'string', enum: ['one', 'two'] },
        },
      },
    },
  },
}

test('nested requirements check types without coercion, exposing only declared paths', () => {
  assert.equal(contractError({ input_schema }), undefined)
  assert.equal(
    argumentError(input_schema, { entries: [{ name: '🌐', count: 1, mode: 'one' }] }),
    undefined,
  )
  for (const item of [
    { count: 2.3 },
    { count: 6 },
    { count: '1' },
    { mode: 'secret' },
    { name: 'ab' },
    { secret: true },
  ]) {
    const error = argumentError(input_schema, { entries: [item] })
    assert.match(error, /args\.entries\[0\]/)
    assert.doesNotMatch(error, /secret/)
  }
  assert.ok(argumentError(input_schema, { entries: [] }))
  assert.ok(argumentError(input_schema, { entries: [{}, {}, {}] }))
  assert.equal(argumentError(undefined, {}), undefined)
})

test('only bounded schema definitions are accepted and host handlers validate before running', async () => {
  let nested = { type: 'object' }
  for (let i = 0; i < 6; i++) nested = { type: 'object', properties: { child: nested } }
  for (const invalid of [
    nested,
    { type: 'object', description: '长'.repeat(6000) },
    { type: 'object', properties: { x: { type: 'array', minItems: 2, maxItems: 1 } } },
  ])
    assert.equal(contractError({ input_schema: invalid }), 'input_schema')
  let calls = 0
  const registry = skillRegistry([
    {
      id: 'validate',
      description: 'Test',
      caller_instructions: 'Prepare data',
      input_schema,
      execute: async () => {
        calls++
        return { type: 'completed', text: 'Done' }
      },
    },
  ])
  assert.deepEqual(registry.catalog[0].input_schema, input_schema)
  assert.equal((await registry.run('validate', {})).type, 'failed')
  assert.equal(calls, 0)
  assert.equal((await registry.run('validate', { entries: [{}] })).type, 'completed')
  assert.equal(calls, 1)
})
