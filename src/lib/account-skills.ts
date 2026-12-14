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
import type { AccountSkillRef, InstallPlan, InstalledSkillInfo, OptionalSkill, SkillSource } from './project-skills.js';
import {
  OPTIONAL_SKILLS,
  SKILL_AGENT_TARGETS,
  UNIVERSAL_PROJECT_DIR,
  canonicalSkillDir,
  readStamp,
  resolveAgentFolders,
} from './project-skills.js';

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
  /** Optional frontmatter fields One stores, in the API's spelling. Only
   *  the ones the file sets. */
  extra: Record<string, unknown>;
  /** Frontmatter keys One does not store (hooks, metadata, license, …):
   *  passed over, and reported by push. */
  notStored: string[];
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

/**
 * What an update sends for each optional field the file does not set. One
 * merges an update (a missing key keeps its old value, and null is
 * ignored), so clearing a field means sending its empty value. Tags are not
 * a SKILL.md field and are never sent.
 */
export const CLEARED_OPTIONAL_FIELDS: Record<string, unknown> = {
  argumentHint: '',
  allowedTools: [],
  model: '',
  context: '',
  agent: '',
  userInvocable: true,
  disableModelInvocation: false,
};

export class FrontmatterError extends Error {}

type FrontmatterValue = string | string[];

/** Splits on `sep` outside quotes, parentheses and brackets. */
function splitOutside(text: string, sep: RegExp): string[] {
  const out: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (const ch of text) {
    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; current += ch; continue; }
    if (ch === '(' || ch === '[') depth++;
    if ((ch === ')' || ch === ']') && depth > 0) depth--;
    if (depth === 0 && sep.test(ch)) { out.push(current); current = ''; continue; }
    current += ch;
  }
  out.push(current);
  return out.map(p => p.trim()).filter(Boolean);
}

/** One quoted or plain scalar on a single line. */
function inlineScalar(raw: string, where: string): string {
  const t = raw.trim();
  if (t.startsWith('"')) {
    if (t.length < 2 || !t.endsWith('"')) throw new FrontmatterError(`${where}: a double-quoted value must close on the same line.`);
    try {
      return JSON.parse(t) as string;
    } catch {
      throw new FrontmatterError(`${where}: the double-quoted value has an escape this reader does not support.`);
    }
  }
  if (t.startsWith("'")) {
    if (t.length < 2 || !t.endsWith("'")) throw new FrontmatterError(`${where}: a single-quoted value must close on the same line.`);
    const inner = t.slice(1, -1);
    // A lone quote inside ('brand' and 'voice') ends the value early in YAML.
    if (inner.replace(/''/g, '').includes("'")) {
      throw new FrontmatterError(`${where}: text continues after a closing single quote. Quote the whole value, or leave it unquoted.`);
    }
    return inner.replace(/''/g, "'");
  }
  if (/^[{&*!%@`]/.test(t)) throw new FrontmatterError(`${where}: values starting with "${t[0]}" are not supported in SKILL.md frontmatter.`);
  // A plain scalar ends at " #" (a comment).
  const hash = t.search(/\s#/);
  return (hash >= 0 ? t.slice(0, hash) : t).trim();
}

const indentOf = (line: string) => line.length - line.trimStart().length;

/** The frontmatter keys push stores; any other key is passed over. */
const MANAGED_KEYS = new Set(['name', 'description', ...Object.keys(OPTIONAL_FIELDS)]);

/**
 * Reads SKILL.md frontmatter: a flat mapping of keys to plain, quoted,
 * multi-line plain, block (`|`, `>`, with chomping and indentation
 * indicators) or list (`[a, b]` or `- item` lines) values. Anything else
 * fails with the line number instead of being skipped, so a push never
 * stores a value cut short.
 */
export function parseFrontmatter(block: string): Record<string, FrontmatterValue> {
  return readFrontmatter(block, null).fields;
}

/** Whether a double-quoted value that starts at `text[0]` closes in it. */
function closesDoubleQuote(text: string): boolean {
  for (let k = 1; k < text.length; k++) {
    if (text[k] === '\\') { k++; continue; }
    if (text[k] === '"') return true;
  }
  return false;
}

export interface FrontmatterRead {
  fields: Record<string, FrontmatterValue>;
  /** The inline text of `[...]` values, for text fields where brackets are
   *  part of the value (`argument-hint: [issue-number]`). */
  raw: Record<string, string>;
  /** Keys outside `managed`, passed over without reading their values. */
  skipped: string[];
}

/**
 * Like parseFrontmatter, but keys outside `managed` (when given) are passed
 * over with whatever value they hold, nested or not: push does not store
 * them, so it has no need to read them. They are listed in `skipped`.
 */
export function readFrontmatter(block: string, managed: Set<string> | null): FrontmatterRead {
  const lines = block.split('\n');
  const fields: Record<string, FrontmatterValue> = {};
  const raw: Record<string, string> = {};
  const skipped: string[] = [];
  let i = 0;
  const where = (n: number) => `frontmatter line ${n + 1}`;
  while (i < lines.length) {
    const line = lines[i];
    if (line.trim() === '' || /^\s*#/.test(line)) { i++; continue; }
    const m = /^([A-Za-z][\w-]*):(?:[ \t]+(.*))?$/.exec(line);
    if (!m) {
      throw new FrontmatterError(`${where(i)} is not a "key: value" line this reader understands: ${line.trim().slice(0, 60)}`);
    }
    const key = m[1];
    if (key in fields) throw new FrontmatterError(`${where(i)}: "${key}" is set twice.`);
    const value = (m[2] ?? '').trim();
    if (managed && !managed.has(key)) {
      // Skip the value: its first line, then every blank, indented or
      // "- item" line that belongs to it.
      i++;
      while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > 0 || /^-(\s|$)/.test(lines[i]))) i++;
      if (!skipped.includes(key)) skipped.push(key);
      continue;
    }
    const header = /^([|>])([1-9]?)([+-]?)$/.exec(value) ?? /^([|>])([+-])([1-9])$/.exec(value);
    i++;

    if (header) {
      const style = header[1];
      const explicit = /\d/.test(header[2]) ? header[2] : /\d/.test(header[3]) ? header[3] : '';
      const chomp = /[+-]/.test(header[2]) ? header[2] : /[+-]/.test(header[3]) ? header[3] : '';
      const body: string[] = [];
      while (i < lines.length && (lines[i].trim() === '' || indentOf(lines[i]) > 0)) body.push(lines[i++]);
      const firstText = body.find(l => l.trim() !== '');
      const indent = explicit ? Number(explicit) : firstText ? indentOf(firstText) : 0;
      const stripped = body.map((l, n) => {
        if (l.trim() === '') return '';
        if (indentOf(l) < indent) throw new FrontmatterError(`${where(i - body.length + n)}: this line is indented less than its block.`);
        return l.slice(indent);
      });
      let text: string;
      if (style === '|') {
        text = stripped.join('\n');
      } else {
        // Folded: lines at the block's own indent join with a space, a blank
        // line is a newline, and more-indented lines keep their breaks.
        text = '';
        stripped.forEach((l, n) => {
          const prev = n > 0 ? stripped[n - 1] : null;
          if (n === 0) text = l;
          else if (l === '' || prev === '' || /^\s/.test(l) || /^\s/.test(prev ?? '')) text += `\n${l}`;
          else text += ` ${l}`;
        });
      }
      const core = text.replace(/\n+$/, '');
      // Chomping: "-" strips the final line breaks, "+" keeps them all, the
      // default keeps one.
      fields[key] = chomp === '-' ? core : chomp === '+' ? `${text}\n` : core ? `${core}\n` : '';
      continue;
    }

    if (value === '') {
      // A block list of "- item" lines, or nothing.
      const items: string[] = [];
      while (i < lines.length && lines[i].trim() !== '' && indentOf(lines[i]) >= 0 && /^\s*-(\s|$)/.test(lines[i]) && !/^[A-Za-z]/.test(lines[i])) {
        items.push(inlineScalar(lines[i].replace(/^\s*-\s?/, ''), where(i)));
        i++;
      }
      if (!items.length && i < lines.length && lines[i].trim() !== '' && indentOf(lines[i]) > 0) {
        // "key:" with the value on the next, indented lines: a plain
        // scalar, unless it is a nested mapping, which is not supported.
        if (/^\s*[A-Za-z][\w-]*:(\s|$)/.test(lines[i])) {
          throw new FrontmatterError(`${where(i)}: nested values under "${key}" are not supported.`);
        }
        const start = i;
        const block: string[] = [];
        while (i < lines.length && lines[i].trim() !== '' && indentOf(lines[i]) > 0) block.push(lines[i++].trim());
        if (/^["']/.test(block[0])) {
          // A quoted value on the following lines: the breaks fold to spaces.
          fields[key] = inlineScalar(block.join(' '), where(start));
          continue;
        }
        const parts = [inlineScalar(block[0], where(start)), ...block.slice(1).map(plainContinuation)];
        fields[key] = parts.join(' ');
        continue;
      }
      if (items.length && i < lines.length && lines[i].trim() !== '' && indentOf(lines[i]) > 0) {
        throw new FrontmatterError(`${where(i)}: nested values under "${key}" are not supported.`);
      }
      fields[key] = items.length ? items : '';
      continue;
    }

    if (value.startsWith('"') && !closesDoubleQuote(value)) {
      // A double-quoted value over several lines: the breaks fold to spaces.
      const parts = [value];
      while (i < lines.length && !closesDoubleQuote(parts.join(' '))) {
        if (lines[i].trim() !== '' && indentOf(lines[i]) === 0) break;
        parts.push(lines[i++].trim());
      }
      fields[key] = inlineScalar(parts.join(' '), where(i - parts.length));
      continue;
    }

    if (value.startsWith('[')) {
      if (!value.endsWith(']')) throw new FrontmatterError(`${where(i - 1)}: a [list] must close on the same line.`);
      raw[key] = value;
      fields[key] = splitOutside(value.slice(1, -1), /,/).map(item => inlineScalar(item, where(i - 1)));
      continue;
    }

    let scalar = inlineScalar(value, where(i - 1));
    if (!/^["']/.test(value)) {
      // A plain value can continue on indented lines; they fold with spaces
      // and are taken as written (quotes included), up to a " #" comment.
      while (i < lines.length && lines[i].trim() !== '' && indentOf(lines[i]) > 0) {
        scalar += ` ${plainContinuation(lines[i])}`;
        i++;
      }
    }
    fields[key] = scalar;
  }
  return { fields, raw, skipped };
}

function plainContinuation(line: string): string {
  const t = line.trim();
  const hash = t.search(/\s#/);
  return (hash >= 0 ? t.slice(0, hash) : t).trim();
}

/** `allowed-tools` as a list: YAML list items as they are; a string splits
 *  on commas (or, with none, on spaces) outside parentheses, so
 *  `Bash(git status:*)` stays one tool. */
export function parseToolList(value: FrontmatterValue): string[] {
  if (Array.isArray(value)) return value.map(v => v.trim()).filter(Boolean);
  const byComma = splitOutside(value, /,/);
  return byComma.length > 1 ? byComma : splitOutside(value, /\s/);
}

function parseBoolean(value: FrontmatterValue, field: string): boolean {
  const v = Array.isArray(value) ? '' : value.trim().toLowerCase();
  if (['true', 'yes', 'on'].includes(v)) return true;
  if (['false', 'no', 'off'].includes(v)) return false;
  throw new FrontmatterError(`"${field}" must be true or false (yes/no and on/off also work), not "${Array.isArray(value) ? value.join(', ') : value}".`);
}

export function parseSkillMarkdown(text: string): ParsedSkill {
  const normalized = text.replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const match = /^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)([\s\S]*)$/.exec(normalized);
  if (!match) throw new FrontmatterError('SKILL.md has no frontmatter: it must start with --- and set name and description.');
  const { fields, raw, skipped } = readFrontmatter(match[1], MANAGED_KEYS);
  const asText = (field: string): string | undefined => {
    const v = fields[field];
    if (v === undefined) return undefined;
    if (Array.isArray(v)) {
      // `argument-hint: [issue-number]` is text that happens to use brackets.
      if (raw[field] !== undefined) return raw[field];
      throw new FrontmatterError(`"${field}" must be text, not a list.`);
    }
    return v;
  };
  const name = asText('name')?.trim();
  const description = asText('description')?.replace(/\n+$/, '');
  if (!name) throw new FrontmatterError('SKILL.md frontmatter has no name.');
  if (!description?.trim()) throw new FrontmatterError('SKILL.md frontmatter has no description.');

  const extra: Record<string, unknown> = {};
  for (const [field, spec] of Object.entries(OPTIONAL_FIELDS)) {
    const raw = fields[field];
    if (raw === undefined || raw === '') continue;
    if (spec.type === 'boolean') extra[spec.key] = parseBoolean(raw, field);
    else if (spec.type === 'list') extra[spec.key] = parseToolList(raw);
    else extra[spec.key] = asText(field)!.replace(/\n+$/, '');
  }
  return { name, description, content: match[2].replace(/^\n+/, ''), extra, notStored: skipped };
}

/** The SKILL.md a push reads: the path itself, or SKILL.md inside it. */
export function resolveSkillFile(input: string): string {
  const full = path.resolve(input);
  if (fs.existsSync(full) && fs.statSync(full).isDirectory()) return path.join(full, 'SKILL.md');
  return full;
}

const SKIPPED_DIRS = new Set(['node_modules', 'dist', 'build', 'target', 'vendor']);
const SIBLING_LIMIT = 1000;

/** Files beside SKILL.md that a push cannot carry (One stores one
 *  document): a count and the first few, without walking dependency or
 *  build folders. The scan stops at SIBLING_LIMIT files (`scanStopped`),
 *  so `count` is then a floor. */
export function siblingFiles(skillFile: string): { count: number; sample: string[]; scanStopped: boolean } {
  const dir = path.dirname(skillFile);
  const found: string[] = [];
  let scanStopped = false;
  const walk = (d: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (found.length >= SIBLING_LIMIT) { scanStopped = true; return; }
      if (entry.name.startsWith('.')) continue;
      const full = path.join(d, entry.name);
      if (entry.isDirectory()) { if (!SKIPPED_DIRS.has(entry.name)) walk(full); }
      else if (full !== skillFile) found.push(path.relative(dir, full));
    }
  };
  try { walk(dir); } catch { /* unreadable: nothing to warn about */ }
  return { count: found.length, sample: found.slice(0, 5), scanStopped };
}

// ── Choosing what to install ───────────────────────────────────────────

export interface ReleaseChoice<T> {
  /** The version (or draft) to install; null when there is nothing safe. */
  doc: T | null;
  revision: string;
  label: string;
  draft: boolean;
  /** Why nothing is installed, when `doc` is null. */
  reason?: string;
}

/**
 * What a pull installs. The latest published version when it is not
 * yanked; else the newest version that is not (One keeps pointing
 * `latestPublishedVersionId` at a yanked version). The draft only when the
 * skill was never published, so an in-progress draft never reaches a
 * teammate after a publish.
 */
export function pickRelease<S extends { updatedAt: string; latestPublishedVersionId: string | null }, V extends { id: string; versionNumber: number; yankedAt?: string | null }>(
  skill: S,
  versions: V[] | null,
): ReleaseChoice<S | V> {
  if (!skill.latestPublishedVersionId) {
    return { doc: skill, revision: `draft:${skill.updatedAt}`, label: 'draft', draft: true };
  }
  const live = (versions ?? []).filter(v => !v.yankedAt);
  const chosen = live.find(v => v.id === skill.latestPublishedVersionId)
    ?? [...live].sort((a, b) => b.versionNumber - a.versionNumber)[0];
  if (!chosen) return { doc: null, revision: '', label: '', draft: false, reason: 'every published version is yanked' };
  return { doc: chosen, revision: chosen.id, label: `v${chosen.versionNumber}`, draft: false };
}

// ── What is already on disk ────────────────────────────────────────────

/**
 * Folders a pull of `name` would replace that did not come from this
 * account skill: the canonical folder, and each agent folder that is a
 * real folder or a link pointing somewhere else. Never overwrite a skill
 * someone wrote by hand without --force.
 */
export function localConflicts(name: string, space: SkillSpace, plan: InstallPlan, skillId: string): string[] {
  const canonical = canonicalSkillDir(asInstallable(name, space), plan);
  const stamp = readStamp(canonical);
  const ours = stamp?.source === 'account' && stamp.account?.id === skillId;
  const rel = (p: string) => {
    const r = path.relative(plan.root, p);
    return r && !r.startsWith('..') ? r : p;
  };
  const found: string[] = [];
  if (fs.existsSync(canonical) && !ours) found.push(rel(canonical));
  let canonicalReal: string | null = null;
  try { canonicalReal = fs.realpathSync(canonical); } catch { /* not installed yet */ }
  const { folders } = resolveAgentFolders(plan);
  for (const folder of folders) {
    const target = path.join(plan.root, ...folder.dir.split('/'), name);
    let stat: fs.Stats;
    try { stat = fs.lstatSync(target); } catch { continue; }
    if (stat.isSymbolicLink()) {
      let real: string;
      try { real = fs.realpathSync(target); } catch { continue; /* dangling: safe to replace */ }
      if (canonicalReal && real === canonicalReal) continue;
      found.push(rel(target));
      continue;
    }
    // A real folder: ours only when the stamp says we made it as a copy.
    if (ours && stamp?.links.some(l => l.path === `${folder.dir}/${name}` && l.kind === 'copy')) continue;
    found.push(rel(target));
  }
  return found;
}

/** The agents to link on a re-install: the ones --agents names, else the
 *  ones the existing install links (so a refresh never adds agents the
 *  user left out), else the defaults. Mirrors `one skills update`. */
export function agentsForRefresh(explicit: string[], current: InstalledSkillInfo | null, scope: 'project' | 'global'): string[] {
  if (explicit.length || !current) return explicit;
  return SKILL_AGENT_TARGETS
    .filter(a => current.links.some(l => l.agents.includes(a.name)) || (scope === 'project' && a.projectDir === UNIVERSAL_PROJECT_DIR))
    .map(a => a.id);
}

export interface StaleCopy {
  /** The local folder name. */
  name: string;
  /** Deleted in One, or renamed there. */
  why: 'deleted' | 'renamed';
  /** The skill's name in One now, for a rename. */
  renamedTo?: string;
}

/** Skills pulled from this space whose local copy no longer matches One:
 *  deleted there, or renamed (the new name installs beside the old one).
 *  Reported, never deleted: the user decides. */
export function staleCopies(root: string, space: SkillSpace, namesById: Map<string, string>): StaleCopy[] {
  const dir = path.join(root, ...UNIVERSAL_PROJECT_DIR.split('/'));
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const out: StaleCopy[] = [];
  for (const name of names.sort()) {
    const stamp = readStamp(path.join(dir, name));
    if (stamp?.source !== 'account' || !stamp.account) continue;
    if (stamp.account.space !== space.kind || (stamp.account.spaceId ?? null) !== space.id) continue;
    const current = namesById.get(stamp.account.id);
    if (current === undefined) out.push({ name, why: 'deleted' });
    else if (current !== name) out.push({ name, why: 'renamed', renamedTo: current });
  }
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
 *  string (valid YAML, read back with JSON.parse), or a `|-` block when it
 *  spans lines (with an indentation indicator when it starts indented). */
function yamlValue(value: string): string {
  if (value.includes('\n')) {
    const indicator = /^\s/.test(value) ? '2' : '';
    return `|${indicator}-\n${value.split('\n').map(l => (l ? `  ${l}` : '')).join('\n')}`;
  }
  const bare = /^[A-Za-z0-9(][^#\n"']*$/.test(value)
    && !/: |:$| #/.test(value)
    && !/^(true|false|null|yes|no|on|off|~)$/i.test(value)
    && value === value.trim();
  return bare ? value : JSON.stringify(value);
}

/**
 * Renders the SKILL.md an agent reads. Built here rather than taken from
 * One's export so a multi-line description stays a valid `|` block.
 */
export function renderSkillMarkdown(doc: SkillDocument): string {
  const lines = [`name: ${doc.name}`, `description: ${yamlValue(doc.description)}`];
  if (doc.argumentHint) lines.push(`argument-hint: ${yamlValue(doc.argumentHint)}`);
  const tools = Array.isArray(doc.allowedTools)
    ? doc.allowedTools.map(String).filter(Boolean)
    : typeof doc.allowedTools === 'string' && doc.allowedTools ? parseToolList(doc.allowedTools) : [];
  // A YAML list: each tool is one item, so a tool with a space or a comma
  // (Bash(git status:*)) comes back as it went out.
  if (tools.length) lines.push('allowed-tools:', ...tools.map(t => `  - ${yamlValue(t)}`));
  if (doc.model) lines.push(`model: ${yamlValue(doc.model)}`);
  if (doc.context) lines.push(`context: ${yamlValue(doc.context)}`);
  if (doc.agent) lines.push(`agent: ${yamlValue(doc.agent)}`);
  if (doc.userInvocable === false) lines.push('user-invocable: false');
  if (doc.disableModelInvocation === true) lines.push('disable-model-invocation: true');
  const body = doc.content.endsWith('\n') ? doc.content : `${doc.content}\n`;
  return `---\n${lines.join('\n')}\n---\n\n${body}`;
}
