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
    fs.mkdirSync(path.join(dir, 'node_modules', 'dep'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'node_modules', 'dep', 'index.js'), '');
    assert.deepEqual(siblingFiles(file), { count: 1, sample: [path.join('assets', 'logo.svg')], scanStopped: false });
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

// ── Review fixes (PR #252) ─────────────────────────────────────────────

import {
  agentsForRefresh,
  localConflicts,
  parseFrontmatter,
  parseToolList,
  pickRelease,
  staleCopies,
} from './account-skills.js';

const fm = (body: string) => `---\n${body}\n---\nBody\n`;
const roundTrip = (doc: Parameters<typeof renderSkillMarkdown>[0]) => parseSkillMarkdown(renderSkillMarkdown(doc));

describe('push parser: values survive pull then push', () => {
  it('keeps quotes and backslashes in a description across three cycles', () => {
    let description = 'Say "hi": greet \\ and \'quote\'';
    for (let n = 0; n < 3; n++) description = roundTrip({ name: 'x', description, content: 'B' }).description;
    assert.equal(description, 'Say "hi": greet \\ and \'quote\'');
  });

  it('reads YAML single-quote escapes', () => {
    assert.equal(parseSkillMarkdown(fm("name: x\ndescription: 'It''s a skill'")).description, "It's a skill");
  });

  it('keeps a tool with a space as one tool, inline or as a list, and round-trips it', () => {
    assert.deepEqual(parseSkillMarkdown(fm('name: x\ndescription: d\nallowed-tools: Bash(git status:*), Read')).extra.allowedTools, ['Bash(git status:*)', 'Read']);
    assert.deepEqual(parseSkillMarkdown(fm('name: x\ndescription: d\nallowed-tools:\n  - Read\n  - Grep')).extra.allowedTools, ['Read', 'Grep']);
    assert.deepEqual(parseSkillMarkdown(fm('name: x\ndescription: d\nallowed-tools: [Read, "Bash(git log:*)"]')).extra.allowedTools, ['Read', 'Bash(git log:*)']);
    const tools = ['Bash(git status:*)', 'Read', 'Bash(echo "a, b")'];
    assert.deepEqual(roundTrip({ name: 'x', description: 'd', content: 'B', allowedTools: tools }).extra.allowedTools, tools);
  });

  it('splits a space-separated tool string outside parentheses', () => {
    assert.deepEqual(parseToolList('Read Grep Bash(git status:*)'), ['Read', 'Grep', 'Bash(git status:*)']);
  });

  it('folds a plain description that wraps onto indented lines', () => {
    const p = parseSkillMarkdown(fm('name: x\ndescription: Use when the user asks about brand colors,\n  typography or logos.'));
    assert.equal(p.description, 'Use when the user asks about brand colors, typography or logos.');
  });

  it('reads block scalars with chomping and indentation indicators, keeping nested indentation', () => {
    assert.equal(parseFrontmatter('d: |+\n  a\n').d, 'a\n\n');
    assert.equal(parseFrontmatter('d: |-\n  a\n  b').d, 'a\nb');
    assert.equal(parseFrontmatter('d: |2\n    indented\n  base').d, '  indented\nbase\n');
    assert.equal(parseFrontmatter('d: >-\n  one\n  two\n\n  three').d, 'one two\n\nthree');
    assert.equal(parseFrontmatter('d: |\n  - a\n    - nested').d, '- a\n  - nested\n');
  });

  it('round-trips a multi-line description that starts indented', () => {
    const description = '  starts indented\nsecond line';
    assert.equal(roundTrip({ name: 'x', description, content: 'B' }).description, description);
  });

  it('fails instead of storing a value it does not understand', () => {
    assert.throws(() => parseSkillMarkdown(fm('name: x\ndescription: d\nmodel:\n  provider: x')), /nested/);
    assert.throws(() => parseSkillMarkdown(fm("name: x\ndescription: 'brand' and 'voice'")), /closing single quote/);
    assert.throws(() => parseSkillMarkdown(fm('name: x\ndescription: "unterminated')), /same line/);
    assert.throws(() => parseSkillMarkdown(fm('name: x\ndescription: d\nnot a key line')), /line 3/);
    assert.throws(() => parseSkillMarkdown(fm('name: x\nname: y\ndescription: d')), /twice/);
    assert.throws(() => parseSkillMarkdown(fm('name: x\ndescription: &anchor d')), /not supported/);
  });

  it('accepts YAML booleans and refuses anything else', () => {
    assert.equal(parseSkillMarkdown(fm('name: x\ndescription: d\ndisable-model-invocation: yes')).extra.disableModelInvocation, true);
    assert.equal(parseSkillMarkdown(fm('name: x\ndescription: d\nuser-invocable: Off')).extra.userInvocable, false);
    assert.throws(() => parseSkillMarkdown(fm('name: x\ndescription: d\nuser-invocable: maybe')), /true or false/);
  });

  it('reads a plain value that starts on the line after its key', () => {
    assert.equal(parseSkillMarkdown(fm('name: x\ndescription:\n  Brand rules for\n  every page.')).description, 'Brand rules for every page.');
  });

  it('ignores comments and leaves unset fields out', () => {
    const p = parseSkillMarkdown(fm('# a comment\nname: x # trailing\ndescription: d'));
    assert.equal(p.name, 'x');
    assert.deepEqual(p.extra, {});
  });
});

describe('pickRelease', () => {
  const skill = (latest: string | null) => ({ id: 's', updatedAt: 't1', latestPublishedVersionId: latest });
  const v = (id: string, n: number, yanked = false) => ({ id, versionNumber: n, yankedAt: yanked ? 'now' : null });

  it('takes the draft only when the skill was never published', () => {
    const r = pickRelease(skill(null), null);
    assert.equal(r.draft, true);
    assert.equal(r.revision, 'draft:t1');
  });

  it('takes the latest published version', () => {
    const r = pickRelease(skill('v2'), [v('v2', 2), v('v1', 1)]);
    assert.equal(r.revision, 'v2');
    assert.equal(r.label, 'v2');
  });

  it('falls back to the newest unyanked version when the latest is yanked, never the draft', () => {
    const r = pickRelease(skill('v2'), [v('v2', 2, true), v('v1', 1)]);
    assert.equal(r.revision, 'v1');
    assert.equal(r.draft, false);
  });

  it('installs nothing when every version is yanked', () => {
    const r = pickRelease(skill('v2'), [v('v2', 2, true), v('v1', 1, true)]);
    assert.equal(r.doc, null);
    assert.match(r.reason!, /yanked/);
  });
});

describe('local state', () => {
  const space = () => spaceOf({ user, organization: { id: 'org-1', name: 'Acme' } as never, project: null });
  const project = () => {
    const root = path.join(home.dir, 'work', 'team');
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'package.json'), '{}');
    return root;
  };
  const install = (root: string, name: string, id: string, agents: string[] = []) => {
    const s = space();
    const src = accountSkillSource(`---\nname: ${name}\ndescription: d\n---\nB`, { id, space: s.kind, spaceId: s.id, spaceName: 'Acme', revision: 'r1' }, 'v1', 't');
    try { return installSkill(asInstallable(name, s), src, { scope: 'project', root, agents }, 'test'); } finally { src.cleanup(); }
  };

  it('localConflicts names every hand-written folder, and none for our own install', () => {
    const root = project();
    const plan = { scope: 'project' as const, root, agents: [] };
    fs.mkdirSync(path.join(root, '.agents', 'skills', 'brand'), { recursive: true });
    fs.mkdirSync(path.join(root, '.claude', 'skills', 'brand'), { recursive: true });
    assert.deepEqual(localConflicts('brand', space(), plan, 'id-1').sort(), [path.join('.agents', 'skills', 'brand'), path.join('.claude', 'skills', 'brand')]);
    fs.rmSync(path.join(root, '.agents'), { recursive: true });
    fs.rmSync(path.join(root, '.claude'), { recursive: true });
    install(root, 'brand', 'id-1');
    assert.deepEqual(localConflicts('brand', space(), plan, 'id-1'), []);
    assert.equal(localConflicts('brand', space(), plan, 'other-id').length, 1);
  });

  it('a refresh keeps the agent selection of the first install', () => {
    const root = project();
    install(root, 'brand', 'id-1', ['cursor']);
    const current = installedSkill(asInstallable('brand', space()), { scope: 'project', root });
    const agents = agentsForRefresh([], current, 'project');
    assert.ok(!agents.includes('claude-code'));
    install(root, 'brand', 'id-1', agents);
    assert.equal(fs.existsSync(path.join(root, '.claude', 'skills', 'brand')), false);
    assert.deepEqual(agentsForRefresh(['claude-code'], current, 'project'), ['claude-code']);
  });

  it('staleCopies reports deleted and renamed skills from this space only', () => {
    const root = project();
    install(root, 'brand', 'id-1');
    install(root, 'gone', 'id-2');
    install(root, 'kept', 'id-3');
    const stale = staleCopies(root, space(), new Map([['id-1', 'brand-guide'], ['id-3', 'kept']]));
    assert.deepEqual(stale, [{ name: 'brand', why: 'renamed', renamedTo: 'brand-guide' }, { name: 'gone', why: 'deleted' }]);
    const otherSpace = spaceOf({ user, organization: { id: 'org-2', name: 'Other' } as never, project: null });
    assert.deepEqual(staleCopies(root, otherSpace, new Map()), []);
  });
});

describe('push parser: second review (A, C)', () => {
  it('passes over keys One does not store, nested or not, and reports them', () => {
    const p = parseSkillMarkdown(fm([
      'name: x',
      'description: d',
      'hooks:',
      '  PreToolUse:',
      '    - matcher: Bash',
      '      hooks: [{ type: command }]',
      'license: MIT',
      'metadata:',
      '  owner: me',
      'model: sonnet',
    ].join('\n')));
    assert.deepEqual(p.notStored, ['hooks', 'license', 'metadata']);
    assert.deepEqual(p.extra, { model: 'sonnet' });
  });

  it('keeps a bracketed argument-hint as text', () => {
    assert.equal(parseSkillMarkdown(fm('name: x\ndescription: d\nargument-hint: [issue-number]')).extra.argumentHint, '[issue-number]');
  });

  it('reads a double-quoted description over several lines', () => {
    assert.equal(parseSkillMarkdown(fm('name: x\ndescription: "Use when the user asks\n  about \\"brand\\" colors."')).description, 'Use when the user asks about "brand" colors.');
  });

  it('keeps quotes on a continuation line as written', () => {
    assert.equal(parseSkillMarkdown(fm("name: x\ndescription: Use for the skills called\n  'brand' and 'voice'")).description, "Use for the skills called 'brand' and 'voice'");
    assert.equal(parseSkillMarkdown(fm('name: x\ndescription: Run\n  `one skills sync` first')).description, 'Run `one skills sync` first');
  });

  it('reads a quoted description that starts on the line after its key', () => {
    assert.equal(parseSkillMarkdown(fm("name: x\ndescription:\n  \"Solve 'IMO' problems,\n  then verify.\"")).description, "Solve 'IMO' problems, then verify.");
  });
});
