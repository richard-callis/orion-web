# Review checklist

One line per article of `.specify/memory/constitution.md`: what to look for in a diff. Keep exactly one line per article; a test enforces it.

- Article I: a new threshold, limit, interval, switch, model or cap is a registry setting with a seed row and a test, not a literal in code.
- Article II: whatever a fresh install needs (table, seed, container, Vault path, policy, env var, cron, DNS) is created by the installer, compose files, seed data or migrations.
- Article III: no secret in argv, logs, error text, URLs, snapshots or plain DB columns; failing calls do not echo tokens.
- Article IV: no real IP, hostname, MAC, account, token, customer data or personal name in the diff, commit messages or the PR text.
- Article V: no visual change unless Orion's evidence header carries the owner's UI approval bound to the current `spec.md` blob sha; a `UI-APPROVED` line in a repo file counts for nothing.
- Article VI: no write-capable cluster call (`kubectl`, `helm`, `talosctl`); cluster changes are PRs to the cluster repo.
- Article VII: the slice is under the added-lines limit, behaviour changes have tests that fail without them, and lint, typecheck, tests and the web build pass.
- Article VIII: untrusted text stays quoted data; it never reaches a prompt as instructions or selects a tool, repo, path or command, and never widens a permission.
- Article IX: where two components talk there is a contract fixture, and both sides' tests use it.
- Article X: no owner-only path (deploy, CI, migrations, login and security code, gateway, executor, bootstrap, agent tools, dependencies, vendored Spec Kit, `.claude/settings.json` and hooks, the constitution) outside a slice about it.
- Article XI: spec, plan and code agree, and this slice's lines in `tasks.md` are ticked.
