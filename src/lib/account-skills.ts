/**
 * Account skills: skills stored in a One account, pulled into the agent
 * folders on this machine and pushed back from a local SKILL.md.
 *
 *   one skills pull <name>    latest published version → <project>/.agents/skills/<name> (+ agent links)
 *   one skills sync           pull every skill in the space; refresh changed ones
 *   one skills push <dir>     SKILL.md → create or update the skill (--publish)
 *
 * The space is the API key's: a personal key reaches personal skills, an
 * organization key the organization's, a project key the project's. One key
 * never reaches another space's skills (a project key is refused on its own
 * organization's skills), so the CLI never guesses: it uses `whoami`.
 *
 * Installing reuses project-skills.ts, so a pulled skill lands in the same
 * folders, with the same links and stamp, as `one skills add connect`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { WhoAmIResponse } from './types.js';
import type { AccountSkillRef, OptionalSkill, SkillSource } from './project-skills.js';
import { OPTIONAL_SKILLS } from './project-skills.js';

export interface SkillSpace {
  kind: AccountSkillRef['space'];
  /** The organization or project id; null for a personal key. */
  id: string | null;
  /** What to call it in output: "your personal account", "Acme", "Acme / Marketing". */
  label: string;
  name: string | null;
  /** The collection path under the API base. */
  base: string;
}

export function spaceOf(whoami: WhoAmIResponse): SkillSpace {
  const org = whoami.organization;
  const project = whoami.project;
  if (org && project) {
    return {
      kind: 'project',
      id: project.id,
      name: project.name,
      label: `${org.name} / ${project.name} (project)`,
      base: `/ai-skills/organizations/${org.id}/projects/${project.id}`,
    };
  }
  if (org) {
    return { kind: 'organization', id: org.id, name: org.name, label: `${org.name} (organization)`, base: `/ai-skills/organizations/${org.id}` };
  }
  return { kind: 'personal', id: null, name: null, label: 'your personal account', base: '/ai-skills' };
}

/** Skill names One accepts are lowercase letters, numbers and hyphens, which
 *  also keeps them safe as folder names. */
export const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** Names the CLI installs itself; an account skill may not take their folder. */
const RESERVED = new Set(['one', ...OPTIONAL_SKILLS.flatMap(s => [s.name, s.dirName])]);

export function checkSkillName(name: string): string | null {
  if (!SKILL_NAME.test(name)) return `"${name}" is not a valid skill name: use lowercase letters, numbers and hyphens.`;
  if (RESERVED.has(name)) return `"${name}" is the name of a skill the CLI installs itself; rename the skill in One to pull it.`;
  return null;
}

/** An account skill in the shape the installer takes. */
export function asInstallable(name: string, space: SkillSpace): OptionalSkill {
  return {
    name,
    dirName: name,
    title: name,
    description: '',
    packageName: `one:${space.kind}${space.id ? `:${space.id}` : ''}`,
    packagePath: '',
  };
}

/** Writes a rendered SKILL.md to a temporary folder the installer copies. */
export function accountSkillSource(markdown: string, ref: AccountSkillRef, version: string, origin: string): SkillSource {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'one-account-skill-'));
  fs.writeFileSync(path.join(tmp, 'SKILL.md'), markdown.endsWith('\n') ? markdown : `${markdown}\n`);
  return {
    kind: 'account',
    version,
    dir: tmp,
    origin,
    account: ref,
    cleanup: () => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } },
  };
}

// ── Reading a local SKILL.md for push ──────────────────────────────────

export interface ParsedSkill {
  name: string;
  description: string;
  /** The body after the frontmatter: what One stores as `content`. */
  content: string;
  /** Optional frontmatter fields One stores, in the API's spelling. */
  extra: Record<string, unknown>;
}

const OPTIONAL_FIELDS: Record<string, { key: string; type: 'string' | 'boolean' | 'list' }> = {
  'argument-hint': { key: 'argumentHint', type: 'string' },
  'allowed-tools': { key: 'allowedTools', type: 'list' },
  model: { key: 'model', type: 'string' },
  context: { key: 'context', type: 'string' },
  agent: { key: 'agent', type: 'string' },
  'user-invocable': { key: 'userInvocable', type: 'boolean' },
  'disable-model-invocation': { key: 'disableModelInvocation', type: 'boolean' },
};

function unquote(v: string): string {
  const t = v.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

/**
 * Reads the frontmatter of a SKILL.md: flat `key: value` lines, plus a `|`
 * or `>` block scalar for long descriptions. Enough for the fields agent
 * skills use; nested YAML is not part of the format.
 */
export function parseSkillMarkdown(text: string): ParsedSkill {
  const normalized = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(normalized);
  if (!match) throw new Error('SKILL.md has no frontmatter: it must start with --- and set name and description.');
  const lines = match[1].split('\n');
  const fields: Record<string, string> = {};
  for (let i = 0; i < lines.length; i++) {
    const m = /^([A-Za-z][\w-]*):\s?(.*)$/.exec(lines[i]);
    if (!m) continue;
    const [, key, rawValue] = m;
    const value = rawValue.trim();
    if (value === '|' || value === '>' || value === '|-' || value === '>-') {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        block.push(lines[++i].replace(/^\s{1,}/, ''));
      }
      fields[key] = value.startsWith('>') ? block.join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim();
    } else {
      fields[key] = unquote(value);
    }
  }
  const name = fields.name?.trim();
  const description = fields.description?.trim();
  if (!name) throw new Error('SKILL.md frontmatter has no name.');
  if (!description) throw new Error('SKILL.md frontmatter has no description.');

  const extra: Record<string, unknown> = {};
  for (const [field, spec] of Object.entries(OPTIONAL_FIELDS)) {
    const raw = fields[field];
    if (raw === undefined || raw === '') continue;
    if (spec.type === 'boolean') extra[spec.key] = raw === 'true';
    else if (spec.type === 'list') extra[spec.key] = raw.replace(/^\[|\]$/g, '').split(/[,\s]+/).map(unquote).filter(Boolean);
    else extra[spec.key] = raw;
  }
  return { name, description, content: match[2].replace(/^\n+/, ''), extra };
}

/** The SKILL.md a push reads: the path itself, or SKILL.md inside it. */
export function resolveSkillFile(input: string): string {
  const full = path.resolve(input);
  if (fs.existsSync(full) && fs.statSync(full).isDirectory()) return path.join(full, 'SKILL.md');
  return full;
}

/** Files beside SKILL.md that a push cannot carry (One stores one document). */
export function siblingFiles(skillFile: string): string[] {
  const dir = path.dirname(skillFile);
  const out: string[] = [];
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (entry.name.startsWith('.')) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (full !== skillFile) out.push(path.relative(dir, full));
    }
  };
  try { walk(dir); } catch { /* unreadable: nothing to warn about */ }
  return out;
}

// ── Writing a SKILL.md from what One stores ────────────────────────────

/** The fields a SKILL.md is rendered from: a published version, or the
 *  draft of a skill that was never published. */
export interface SkillDocument {
  name: string;
  description: string;
  content: string;
  argumentHint?: string | null;
  allowedTools?: unknown;
  model?: string | null;
  context?: string | null;
  agent?: string | null;
  userInvocable?: boolean;
  disableModelInvocation?: boolean;
}

/** A YAML scalar for one frontmatter line: bare when safe, else a JSON
 *  string (valid YAML), or a `|` block when it spans lines. */
function yamlValue(value: string): string {
  if (value.includes('\n')) return `|\n${value.split('\n').map(l => (l ? `  ${l}` : '')).join('\n')}`;
  const bare = /^[A-Za-z0-9(][^#\n]*$/.test(value) && !/: |:$|^(true|false|null|yes|no|on|off|~)$/i.test(value) && value === value.trim();
  return bare ? value : JSON.stringify(value);
}

/**
 * Renders the SKILL.md an agent reads. Built here rather than taken from
 * One's export so a multi-line description stays a valid `|` block.
 */
export function renderSkillMarkdown(doc: SkillDocument): string {
  const lines = [`name: ${doc.name}`, `description: ${yamlValue(doc.description)}`];
  if (doc.argumentHint) lines.push(`argument-hint: ${yamlValue(doc.argumentHint)}`);
  if (Array.isArray(doc.allowedTools) && doc.allowedTools.length) lines.push(`allowed-tools: ${yamlValue(doc.allowedTools.map(String).join(', '))}`);
  else if (typeof doc.allowedTools === 'string' && doc.allowedTools) lines.push(`allowed-tools: ${yamlValue(doc.allowedTools)}`);
  if (doc.model) lines.push(`model: ${yamlValue(doc.model)}`);
  if (doc.context) lines.push(`context: ${yamlValue(doc.context)}`);
  if (doc.agent) lines.push(`agent: ${yamlValue(doc.agent)}`);
  if (doc.userInvocable === false) lines.push('user-invocable: false');
  if (doc.disableModelInvocation === true) lines.push('disable-model-invocation: true');
  const body = doc.content.endsWith('\n') ? doc.content : `${doc.content}\n`;
  return `---\n${lines.join('\n')}\n---\n\n${body}`;
}
