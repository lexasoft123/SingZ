'use strict'

// Lives here, not with the mobile tests: those run only when mobile or native
// files change, so a new job in another workflow could reach main unchecked.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { readFileSync, readdirSync } = require('node:fs')
const { join } = require('node:path')
const repoRoot = join(__dirname, '..', '..')

test('every GitHub workflow checkout initializes declared submodules recursively', () => {
  const workflowRoot = join(repoRoot, '.github/workflows')
  const workflows = readdirSync(workflowRoot).filter(name => name.endsWith('.yml'))
  for (const name of workflows) {
    const source = readFileSync(join(workflowRoot, name), 'utf8').replace(/\r\n/g, '\n')
    const checkouts = source.match(/^[ \t]*- uses: actions\/checkout@/gm) || []
    const configured = source.match(/^[ \t]*- uses: actions\/checkout@[^\n]*\n[ \t]+with:\n[ \t]+submodules: recursive(?:\n|$)/gm) || []
    assert.equal(configured.length, checkouts.length,
      `${name} must configure every checkout to initialize pinned submodules`)
  }
})
