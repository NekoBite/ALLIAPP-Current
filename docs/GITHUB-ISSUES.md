# GitHub issue intake — ALLI (both repos)

Runbook for logging issues in `NekoBite/ALLIAPP-Current` and `NekoBite/alli-app`.
Verified 2026-11-29 against the live GitHub API (`gh` 2.96, account `NekoBite`).

## 0. Agent checklist

1. Pick the repository that owns the fix (table below).
2. Choose the issue type: `Bug`, `Feature`, or `Task`.
3. Write the body from the template in §7.
4. Create the issue with `gh issue create` (§3). The Project automation adds the card; do not add it by hand.
5. Confirm the card exists (`projectItems.totalCount` is at least 1).
6. If both repos need changes, create a mirror issue in the other repo and link both ways (§4).
7. Assign `oscaro-o` only after he has accepted the repo invitation (§5).
8. Close with a reason and a short comment (§8).

## 1. The two repos

| Repo | Role | Default branch |
|---|---|---|
| `NekoBite/ALLIAPP-Current` | Live money system: Fastify 5 + MariaDB + BNB Chain; also serves the built web app | `main` |
| `NekoBite/alli-app` | Expo/React Native client + reference Postgres backend; source of the web build | `main` |

Both are private, Issues and Projects are enabled.
Issue numbers are shared with pull requests; let GitHub allocate the next one.
The demo issues took `#84` and `#73`, and this guide took `#85`.

## 2. Creating an issue also puts it on the board

Both repos have a Project auto-add automation. Creating the issue triggered it without any project API call:

- `ALLIAPP-Current#84`: `added_to_project_v2` at +2 s, `project_v2_item_status_changed` at +3 s
- `alli-app#73`: `added_to_project_v2` at +2 s, `project_v2_item_status_changed` at +3 s
- GraphQL `issue.projectItems.totalCount` is `1` on both

So the normal workflow does **not** need `gh project item-add` for new issues.
The automation adds the card and sets a status.
Use an explicit add only if an issue must go to a different project than its repo's default.

## 3. Create command

```bash
gh issue create \
  -R NekoBite/ALLIAPP-Current \
  --title "Short, specific title" \
  --body-file /tmp/issue.md \
  --type Bug            # Bug | Feature | Task
  # optional: --label bug --assignee oscaro-o
```

`--type` works on both repos; the same three types exist (`Task`, `Bug`, `Feature`).

## 4. One concern, two repos

A GitHub issue belongs to exactly one repository. The pattern that works:

1. Put the primary issue in the repo that owns the fix.
2. Create a mirror issue in the other repo only if it also has work to do.
3. Link both ways in the body and/or a comment. A plain URL in a comment produces a
   `CrossReferencedEvent` (verified between #84 and #73).
4. Close them separately. Closing one does not close the other.

Avoid two untethered copies of the same text; the link is what makes the pair auditable.

## 5. Oscar's access

- Write invitations for `oscaro-o` were sent to both repos on 2026-11-29 and accepted the same day.
- If an assignment silently fails, the assignee may not have accepted the repo invitation:
  `gh issue edit --add-assignee oscaro-o` can exit 0 while `assignees` stays empty (observed before acceptance).
- Assign with:

  ```bash
  gh issue edit <n> -R NekoBite/ALLIAPP-Current --add-assignee oscaro-o
  ```

- Repo write access does not prove Project board access. If the board is a private user project, add him
  under **Project → … → Settings → Manage access**, or he can work from the repo issue list.
- If you are Oscar's agent, confirm you can open the repo and the board before relying on either.

## 6. Board fields and the `project` scope

The intake token has `gist, read:org, repo, workflow` only, so board metadata is not readable:

- board title/URL, columns, Status/Priority fields
- which status the automation picked
- explicit `gh project item-add` / `item-edit`

Fix when needed:

```bash
gh auth refresh -h github.com -s project
gh project list --owner NekoBite
gh project field-list <number> --owner NekoBite --format json
gh project item-list <number> --owner NekoBite --format json
```

This is **not** needed just to put new issues on the board.

## 7. Issue body template

```markdown
## Context

What happens, in which repo/area, since when. Link the evidence.

## Expected

The correct behavior in one or two sentences.

## Acceptance criteria

- [ ] Verifiable statement
- [ ] Verifiable statement

## Verification

Command, test, or manual steps that prove it.

## Links

- Mirror: <other-repo issue URL>
- Related: <URL>
```

Type goes in the `--type` flag, not the body. Use labels for triage, not for type.

## 8. Closing

```bash
gh issue close <n> -R NekoBite/ALLIAPP-Current \
  --reason completed \
  --comment "Done: <what changed and where>"
```

Use `--reason "not planned"` for work that will not be done, and `--duplicate-of <issue>` when appropriate.
Oscar closes issues one by one after the fix lands; the closing comment should name the commit or PR.

## 9. Decisions to settle before a batch

1. One board per repo, or one shared board across both.
2. Labels: keep the GitHub defaults (`bug`, `enhancement`, …) or add the five triage roles used locally
   (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`).
3. Type mapping: incidents → `Bug`, new scope → `Feature`, chores/docs/infra → `Task`.
4. Oscar: accept both invitations and confirm he can open the board.
5. Mirror policy: mirror only when both repos need code changes; a docs-only change stays in one repo.
