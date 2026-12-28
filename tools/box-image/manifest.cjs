#!/usr/bin/env node
const { writeFileSync } = require('node:fs')
const { readJson, manifestFromFacts, limits } = require('./artifact.cjs')

try {
  const args = process.argv.slice(2)
  const options = new Map()
  const allowed = new Set(['--facts', '--channel', '--board', '--out'])
  while (args.length > 0) {
    const [option, value] = args.splice(0, 2)
    if (!allowed.has(option) || options.has(option) || !value || value.startsWith('--')) {
      throw new Error('usage: manifest.cjs --facts <file> --channel <c> --board <b> --out <file>')
    }
    options.set(option, value)
  }
  if (options.size !== allowed.size) {
    throw new Error('usage: manifest.cjs --facts <file> --channel <c> --board <b> --out <file>')
  }

  const facts = readJson(options.get('--facts'))
  const manifest = manifestFromFacts(facts, options.get('--channel'), options.get('--board'))
  const bytes = JSON.stringify(manifest, null, 2) + '\n'
  if (Buffer.byteLength(bytes) > limits.manifest) throw new Error('manifest-invalid: output is too large')
  writeFileSync(options.get('--out'), bytes, { flag: 'wx' })
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
