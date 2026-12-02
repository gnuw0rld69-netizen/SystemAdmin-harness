/**
 * Host plugin entry for the Zabbix analyst bundle.
 *
 * Registers seven read-only model tools, writes the report tool's file inside
 * the session workspace, and contributes three embedded skills. The companion
 * bundle patch declares the `zabbix` agent preset and the `zabbix_analyst`
 * delegation tool.
 */

import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { createTools } from './lib/tools.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'zabbix-analyst'

/** Services required before the tools can register. */
export const inject = ['tools', 'workingDirectory']

/** Directory containing this package. */
const packageDir = dirname(fileURLToPath(import.meta.url))

/** Skill directories shipped with the bundle. */
const SKILL_DIRS = ['zabbix-analysis', 'zabbix-objects', 'server-health', 'zabbix-metrics']

/**
 * Parse the leading YAML frontmatter of a skill file.
 * @param text - complete SKILL.md contents.
 * @returns metadata and body.
 */
export function parseSkillFile(text) {
  const normalized = text.replace(/\r\n/gu, '\n')
  if (!normalized.startsWith('---\n')) {
    return { metadata: {}, body: normalized.trim() }
  }
  const end = normalized.indexOf('\n---', 4)
  if (end === -1) return { metadata: {}, body: normalized.trim() }
  const header = normalized.slice(4, end)
  const body = normalized.slice(end + 4).replace(/^\n+/u, '').trim()
  const metadata = {}
  for (const line of header.split('\n')) {
    const match = /^([A-Za-z][\w-]*):\s*(.*)$/u.exec(line.trim())
    if (match === null) continue
    let value = match[2].trim()
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1)
    }
    metadata[match[1]] = value
  }
  return { metadata, body }
}

/**
 * Load one embedded skill.
 * @param directory - skill directory name under `skills/`.
 * @returns a registration payload.
 */
function loadSkill(directory) {
  const path = join(packageDir, 'skills', directory, 'SKILL.md')
  const { metadata, body } = parseSkillFile(readFileSync(path, 'utf8'))
  if (typeof metadata.name !== 'string' || metadata.name === '') {
    throw new Error(`Skill ${directory} has no name in its frontmatter`)
  }
  if (typeof metadata.description !== 'string' || metadata.description === '') {
    throw new Error(`Skill ${directory} has no description in its frontmatter`)
  }
  const invocation = metadata['disable-model-invocation'] === 'true'
    ? { modelInvocable: false, userInvocable: true }
    : metadata['user-invocable'] === 'false'
      ? { modelInvocable: true, userInvocable: false }
      : undefined
  return {
    name: metadata.name,
    description: metadata.description,
    ...typeof metadata.whenToUse === 'string' && metadata.whenToUse !== '' ? { whenToUse: metadata.whenToUse } : {},
    content: body,
    source: 'bundled',
    path,
    resourceBase: { kind: 'directory', path: dirname(path) },
    ...invocation === undefined ? {} : { invocation },
  }
}

/**
 * Resolve the session working directory for a tool call.
 * @param ctx - plugin context.
 * @param exec - tool execution context.
 * @returns the absolute working directory.
 */
function workingDirectoryFor(ctx, exec) {
  try {
    if (exec?.agent?.session !== undefined) return ctx.workingDirectory.get(exec.agent.session)
  } catch {
    // A tool invoked outside an Agent falls back to the process directory.
  }
  return process.cwd()
}

/**
 * Register tools and skills.
 * @param ctx - Cordis context.
 * @param config - plugin row configuration.
 */
export function apply(ctx, config = {}) {
  const tools = createTools({
    rowConfig: config,
    runtime: {},
    getCwd: exec => workingDirectoryFor(ctx, exec),
  })
  for (const tool of tools) ctx.tools.register(tool)

  const skills = SKILL_DIRS.map(loadSkill)
  ctx.inject(['skills'], (scope) => {
    for (const skill of skills) scope.skills.register(skill)
  })

  ctx.logger?.info?.(`zabbix-analyst: registered ${tools.length} tools and ${skills.length} skills`)
}
