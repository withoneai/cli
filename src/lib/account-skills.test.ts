import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { withTempHome, assertHomeIsSandboxed } from '../test-support/home.js';
import {
  accountSkillSource,
  asInstallable,
  checkSkillName,
  parseSkillMarkdown,
  renderSkillMarkdown,
  resolveSkillFile,
  siblingFiles,
  spaceOf,
} from './account-skills.js';
import { installSkill, installedSkill, readStamp, removeSkill } from './project-skills.js';

const home = withTempHome();
beforeEach(() => { home.setup(); assertHomeIsSandboxed(); });
afterEach(() => home.teardown());
const user = { id: 'u1', name: 'Sam', email: 'sam@example.com' } as never;

describe('spaceOf', () => {
  it('routes a personal key to /ai-skills', () => {
    const s = spaceOf({ user, organization: null, project: null });
    assert.equal(s.kind, 'personal');
    assert.equal(s.base, '/ai-skills');
  });

  it('routes an organization key to the organization collection', () => {
    const s = spaceOf({ user, organization: { id: 'org-1', name: 'Acme' } as never, project: null });
    assert.equal(s.kind, 'organization');
    assert.equal(s.base, '/ai-skills/organizations/org-1');
    assert.match(s.label, /Acme/);
  });

  it('routes a project key to the project collection, not the organization', () => {
    const s = spaceOf({ user, organization: { id: 'org-1', name: 'Acme' } as never, project: { id: 'p-1', name: 'Marketing' } as never });
    assert.equal(s.kind, 'project');
    assert.equal(s.base, '/ai-skills/organizations/org-1/projects/p-1');
  });
});

describe('checkSkillName', () => {
  it('accepts lowercase names with hyphens', () => {
    assert.equal(checkSkillName('brand-guide-2'), null);
  });

  it('refuses path tricks and capitals', () => {
    assert.ok(checkSkillName('../etc'));
    assert.ok(checkSkillName('Brand'));
    assert.ok(checkSkillName(''));
  });

  it('refuses names the CLI installs itself', () => {
    assert.ok(checkSkillName('one'));
    assert.ok(checkSkillName('one-connect'));
    assert.ok(checkSkillName('connect'));
  });
});

describe('parseSkillMarkdown', () => {
  it('reads name, description and the body', () => {
    const p = parseSkillMarkdown('---\nname: brand\ndescription: "The brand: colors and type"\n---\n\n# Brand\n\nUse Ink.\n');
    assert.equal(p.name, 'brand');
    assert.equal(p.description, 'The brand: colors and type');
    assert.equal(p.content, '# Brand\n\nUse Ink.\n');
  });

  it('reads a block-scalar description', () => {
    const p = parseSkillMarkdown('---\nname: brand\ndescription: |\n  Line one\n  line two.\n---\nBody\n');
    assert.equal(p.description, 'Line one\nline two.');
  });

  it('maps optional fields to the API spelling', () => {
    const p = parseSkillMarkdown('---\nname: x\ndescription: d\nuser-invocable: false\nallowed-tools: Read, Bash\nmodel: sonnet\n---\nB');
    assert.deepEqual(p.extra, { userInvocable: false, allowedTools: ['Read', 'Bash'], model: 'sonnet' });
  });

  it('handles CRLF line endings', () => {
    const p = parseSkillMarkdown('---\r\nname: x\r\ndescription: d\r\n---\r\nBody\r\n');
    assert.equal(p.name, 'x');
    assert.equal(p.content, 'Body\n');
  });

  it('refuses a file without frontmatter, name or description', () => {
    assert.throws(() => parseSkillMarkdown('# no frontmatter'), /frontmatter/);
    assert.throws(() => parseSkillMarkdown('---\ndescription: d\n---\nB'), /name/);
    assert.throws(() => parseSkillMarkdown('---\nname: x\n---\nB'), /description/);
  });
});

describe('push helpers', () => {
  it('finds SKILL.md in a folder and lists the files push leaves behind', () => {
    const dir = path.join(home.dir, 'skills', 'brand');
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), '---\nname: brand\ndescription: d\n---\n');
    fs.writeFileSync(path.join(dir, 'assets', 'logo.svg'), '<svg/>');
    const file = resolveSkillFile(dir);
    assert.equal(file, path.join(dir, 'SKILL.md'));
    assert.deepEqual(siblingFiles(file), [path.join('assets', 'logo.svg')]);
  });
});

describe('installing an account skill', () => {
  it('lands in .agents/skills with a Claude Code link and an account stamp, and removes cleanly', () => {
    const root = path.join(home.dir, 'work', 'team-app');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    const space = spaceOf({ user, organization: { id: 'org-1', name: 'Acme' } as never, project: null });
    const ref = { id: 'ai_skill::1C', space: space.kind, spaceId: space.id, spaceName: 'Acme', revision: 'ai_skill_ver::1C' };
    const source = accountSkillSource('---\nname: brand\ndescription: d\n---\nUse Ink.', ref, '1.0.0', 'test');
    const plan = { scope: 'project' as const, root, agents: [] };
    const skill = asInstallable('brand', space);
    try {
      installSkill(skill, source, plan, 'test');
    } finally {
      source.cleanup();
    }
    const canonical = path.join(root, '.agents', 'skills', 'brand');
    assert.equal(fs.readFileSync(path.join(canonical, 'SKILL.md'), 'utf-8'), '---\nname: brand\ndescription: d\n---\nUse Ink.\n');
    assert.ok(fs.lstatSync(path.join(root, '.claude', 'skills', 'brand')).isSymbolicLink());
    const stamp = readStamp(canonical)!;
    assert.equal(stamp.source, 'account');
    assert.deepEqual(stamp.account, ref);
    assert.equal(installedSkill(skill, plan)?.account?.id, 'ai_skill::1C');

    const removed = removeSkill(skill, plan);
    assert.equal(removed.removed, true);
    assert.equal(fs.existsSync(canonical), false);
    assert.equal(fs.existsSync(path.join(root, '.claude', 'skills', 'brand')), false);
  });
});

describe('renderSkillMarkdown', () => {
  it('round-trips through parseSkillMarkdown, multi-line description included', () => {
    const doc = { name: 'brand', description: 'Line one: colors\nline two.', content: '# Brand\n\nUse Ink.\n', userInvocable: false, allowedTools: ['Read', 'Bash'] };
    const parsed = parseSkillMarkdown(renderSkillMarkdown(doc));
    assert.equal(parsed.name, 'brand');
    assert.equal(parsed.description, 'Line one: colors\nline two.');
    assert.equal(parsed.content, '# Brand\n\nUse Ink.\n');
    assert.deepEqual(parsed.extra, { userInvocable: false, allowedTools: ['Read', 'Bash'] });
  });

  it('quotes a description YAML would misread', () => {
    assert.match(renderSkillMarkdown({ name: 'x', description: 'Use it: always', content: 'B' }), /description: "Use it: always"/);
    assert.match(renderSkillMarkdown({ name: 'x', description: 'Plain words here.', content: 'B' }), /description: Plain words here\./);
  });
});
