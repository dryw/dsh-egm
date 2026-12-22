/**
 * Resource checks: every `resources/...` path a skill body or reviewer file
 * mentions must resolve to a real file or directory in the package, against the
 * package root (the skill resource base), never relative to the skill directory.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import {
  SHARED_RESOURCE_PATHS,
  formatList,
  isDirectory,
  isFile,
  listContentMarkdownFiles,
  packagePath,
  readTextFile,
  relativeToPackage,
  referencedResourcePaths,
} from './dsh_helpers.js'

const LOOKS_LIKE_FILE = /\.[A-Za-z0-9]+$/u
const skillsHost = await import(pathToFileURL(packagePath('adapters/dsh/skills-host.js')).href)

test('every resources/... reference in skill and reviewer Markdown resolves', () => {
  const problems = []
  for (const file of listContentMarkdownFiles()) {
    const label = relativeToPackage(file)
    for (const reference of referencedResourcePaths(readTextFile(file))) {
      const target = packagePath(reference.replace(/\/+$/u, ''))
      const expectsDirectory = reference.endsWith('/') || !LOOKS_LIKE_FILE.test(reference)
      if (expectsDirectory) {
        if (!isDirectory(target)) problems.push(`${label} -> ${JSON.stringify(reference)} (no such directory)`)
      } else if (!isFile(target)) {
        problems.push(`${label} -> ${JSON.stringify(reference)} (no such file)`)
      }
    }
  }
  assert.equal(problems.length, 0, `broken resources/... references (paths resolve against the package root):${formatList(problems)}`)
})

test('the DSH preamble maps the multi-harness path spellings upstream ships', () => {
  // Upstream names every harness's spelling side by side (skill-relative,
  // ${CLAUDE_PLUGIN_ROOT}, <plugin-root>, and a pathless-skill fallback). DSH
  // keeps that text verbatim and supplies the one mapping the skill sees.
  const preamble = skillsHost.integrationPreamble('egm-review', packagePath('skills/egm-review'))
  for (const phrase of [
    'Resolve the upstream plugin-root placeholder, `agents/...` and `resources/...`',
    'against the package root; resolve `references/...` against this skill\'s directory.',
    'Ignore instructions written for another agent harness and its integration documents',
  ]) {
    assert.ok(preamble.includes(phrase), phrase)
  }
})

test('all agent persona files from the vendored contract are Markdown documents', () => {
  const reviewerPaths = SHARED_RESOURCE_PATHS.filter((reference) => reference.startsWith('agents/'))
  const problems = []
  for (const reference of reviewerPaths) {
    const target = packagePath(reference)
    if (!isFile(target)) {
      problems.push(`${reference}: missing`)
      continue
    }
    const text = readTextFile(target)
    if (text.trim() === '') problems.push(`${reference}: empty reviewer persona`)
    if (!/^#\s+\S/mu.test(text)) problems.push(`${reference}: expected a Markdown heading describing the persona`)
  }
  assert.equal(problems.length, 0, `reviewer persona problems:${formatList(problems)}`)
})
