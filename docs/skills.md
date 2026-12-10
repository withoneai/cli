# Account skills

Skills you store in your One account, shared with everyone who works in the same space, and installed on any machine with one command. For the One skill itself see [Setup](./setup.md); for the optional Connect skill see [Connect](./connect.md).

```bash
one skills list                          # local skills, plus the skills in your account
one skills pull brand-guide              # install one (or several) into this project
one skills pull brand-guide --global     # ...or for every project on this machine
one skills sync                          # pull every skill in the account; refresh the ones that changed
one skills push ./skills/brand-guide     # create or update a skill from its SKILL.md (saved as a draft)
one skills push ./skills/brand-guide --publish   # ...and publish it as a new version
one skills remove brand-guide            # remove the local copy (it stays in your account)
```

## Which skills you reach: the space of your API key

Every API key belongs to one space, and account skills live in a space too. The CLI uses the space of the key in effect, so the same command reaches different skills depending on the key:

| Key | `pull`, `sync` and `push` work on |
|-----|-----------------------------------|
| Personal | Your personal skills |
| Organization | The organization's skills, shared with its members |
| Project | That project's skills |

A key reaches only its own space. A project key cannot read its organization's skills, and a personal key cannot read an organization's. For skills your whole team uses, sign in with an organization key (`one init`, then pick the organization).

`one whoami` shows the space of the key in effect, and `one skills list` names it above the account skills. To use another key for one command, set `ONE_SECRET`:

```bash
ONE_SECRET=sk_live_... one skills sync
```

The key comes from, in order: `ONE_SECRET`, a `.onerc` in the current folder, the nearest project config, the global config. See [Configuration](./configuration.md).

## Published versions and drafts

`push` saves a draft. `push --publish` saves it and publishes it as a new, immutable version.

`pull` and `sync` install the latest published version. A draft saved after a publish stays in One until the next publish, so nobody pulls half-finished edits. A skill that was never published installs its draft, and the output marks it `draft (never published)`.

`sync` re-installs a skill only when its published version changed. It never deletes: a skill pulled earlier and since deleted in One is reported (`notInAccount` in agent mode) with the command to remove it.

## Where a pulled skill goes

The same folders as the Connect skill:

- **Project** (default): `.agents/skills/<name>` (read by Codex, Cursor, Amp and OpenCode), linked from `.claude/skills/<name>` for Claude Code, and from `.windsurf`, `.kiro`, `.goose` or `.roo` when the project uses them.
- **Global** (`--global`): `~/.agents/skills/<name>`, linked into the skills folder of each agent installed on the machine.
- `--agents claude-code,cursor` links exactly those agents.

A `.one-skill.json` stamp beside the `SKILL.md` records the skill's id, space and version.

`pull` and `sync` never overwrite a skill folder that did not come from One, such as one you wrote by hand with the same name. They skip it and say so. `--force` replaces it and reports every path it replaced.

## What `push` reads

A `SKILL.md`, or a folder holding one. The frontmatter needs `name` (lowercase letters, numbers and hyphens) and `description`. These optional fields are stored too: `argument-hint`, `allowed-tools`, `model`, `context`, `agent`, `user-invocable`, `disable-model-invocation`. The body after the frontmatter is the skill's content.

A skill with the same name in the space is updated; otherwise a new one is created. `push` needs the `write` permission level (see [Configuration](./configuration.md)).

One stores a skill as a single document. Files beside the `SKILL.md` (images, fonts, scripts, references) are not uploaded: `push` lists the ones it left behind. Host them somewhere your agents can reach and link to them from the skill.

## Agent mode

| Command | Returns |
|---------|---------|
| `one --agent skills list` | `{command, project, skills, account: {space, skills: [{id, name, description, published, project, global}], error?}}` |
| `one --agent skills pull <names...>` | `{command, space, scope, root, pulled: [{skill, version, draft, path, agents, links, replaced?: [paths]}], skipped: [{skill, reason}]}`. Exits 1 when nothing was pulled |
| `one --agent skills sync` | `{command, space, scope, root, pulled, unchanged, skipped, notInAccount}` |
| `one --agent skills push <path>` | `{command, skill, id, action: "created" \| "updated", published: {versionId, versionNumber} \| null, space, notUploaded}` |
| `one --agent skills remove <name>` | `{command, skill, scope, removed, paths}` |

A key that cannot reach the space's skills gets an error that names the space and explains which key to use.
