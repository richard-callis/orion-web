# Orion UI: structure and rules

Approved by the owner on 2027-01-01. The Factory pages have their own section 10 in [`factory-products.md`](factory-products.md).

## Structure

Orion does three things for one person: it **asks** (decisions only the owner can take), it **works** (agents, tasks, the Factory), and it **watches** (the homelab and its security). The menu follows that, and one new screen, Home, answers the three questions the owner opens Orion with: what needs me, what is running, is anything broken.

Today there are 12 flat entries, 15 Administration pages, three approval queues, two floating cards and a home address that redirects. Now: 9 entries in 3 groups plus Settings (itself 6 groups), and one list of what waits.

## Desktop menu

| Group | Entry | What it holds | Number on it |
|---|---|---|---|
| (none) | **Home** | What needs you, running now, is anything broken, spent today, what happened since you last looked | amber: everything waiting for you |
| (none) | **Chat** | Talk to Orion and to agents. Tabs: Orion, Rooms | – |
| Work | **Tasks** | Work for agents and people. Tabs: Tasks, Repeating and triggered, Bugs | – |
| Work | **Factory** | Software Orion designs and builds (approved design) | amber: Factory items waiting |
| Work | **Costs** | Spend by agent, model, day; limits | – |
| Work | **Agents** | Orion, the coding agents and a few specialists, as one list by kind; one page per agent ([`agents.md`](agents.md)) | – |
| Homelab | **Infrastructure** | Environments, then per environment: Overview, Network, Storage, Secrets, Changes, Events, Logs. Also Devices and the Catalog | – |
| Homelab | **Security** | Overview, Incidents and investigations, Alerts, Vulnerabilities, Sources | red dot with a count: unacknowledged alerts |
| Homelab | **Wiki** | Notes, graph, "test what Orion finds". It is what Orion and you know about the homelab | – |
| (bottom) | **Settings** | Six groups, below | – |

Only amber numbers mean "you must decide". Security's count is not a decision, so it is a red dot with the number, not an amber badge: the two are never the same shape or colour.

The header keeps the app name and the account menu. Today's unlabeled briefcase becomes **Activity**: background work with its log. On a phone the header gains nothing else: the menu is the fifth tab.

## Phone

Bottom tabs: **Home, Chat, Tasks, Factory, More**. More opens the whole menu as a sheet, grouped as on desktop, so every screen can be reached (today most cannot). The amber count sits on Home; Factory keeps its own.

This changes approved rule 9 of the Factory design (Infra, Chat, Factory, Tasks, Agents). Reason: on a phone the owner decides and answers; looking at node CPU or editing an agent is rare there, and Home now carries the health summary.

## Settings (was Administration)

| Group | Pages | From |
|---|---|---|
| General | Name, defaults, feature switches, caches | /admin/settings |
| People and sign-in | People, Single sign-on | /admin/users, /admin/sso |
| AI | Models, Claude sign-in, Instructions | /admin/models, /admin/claude, /admin/prompts |
| Notifications | Where messages go and for what; Discord | /notification-channels, the Discord part of /admin/discord-settings |
| Connections | Git hosting | /settings/github, the git step of setup |
| System | Health, Background work, Audit log | /admin/health, /jobs System and the system runs of History, /admin/audit |

Factory settings (on/off, limits), today typed as JSON in "Discord & alerting", get their own page reached from Factory › Projects and listed under General.

## Where every current route goes

| Before | After |
|---|---|
| `/` (redirect to /infrastructure) | **Home** |
| `/chat` | Chat › Orion (redirect) |
| `/messages` | **Chat**, tabs Orion and Rooms |
| `/conversations/[id]/traces` | Chat › a conversation › "What Orion was sent" |
| `/tasks` | **Tasks** (list by state; "assigned to me" is a filter) |
| task, epic, feature dialogs | `/tasks/[id]` and goal and part pages (new routes) |
| `/jobs?tab=schedules`, `/scheduled-tasks` | Tasks › Repeating and triggered |
| `/jobs?tab=webhooks`, `/webhook-triggers` | Tasks › Repeating and triggered |
| `/jobs?tab=system` | Settings › System › Background work |
| `/jobs?tab=history` | Runs of schedules and webhooks: Tasks › Repeating and triggered; system runs: Settings › System › Background work |
| `/factory` | **Factory** (unchanged) |
| `/agents` | **Agents** |
| `/evals`, `/evals/[id]`, `/environments/[id]/evals` | Dropped. The overhaul removes agent evals as built; "is it any good" is answered by recent work with outcome and cost on the agent's page |
| `/environments/[id]/nebula`, `…/effectiveness` | Dropped. The overhaul removes the three skill catalogs |
| `/admin/agent-groups`, `/admin/tool-permissions` | The agent's page, "What it may touch": one list per agent |
| `/admin/approvals`, `/security/approvals`, proposed tools (on `/admin/tool-permissions` and in an environment), floating plan and budget cards | Home › Needs you; each also in its own context (chat, Security, task, agent) |
| `/cost` | **Costs** |
| `/infrastructure` | **Infrastructure** |
| `/admin/environments` | Infrastructure › Environments |
| `/ingress`, `/storage`, `/secrets`, `/logs`, `/gitops`, `/alerts` | The matching part of an environment (Network, Storage, Secrets, Logs, Changes, Events); old addresses redirect |
| `/backups` | Dropped until it works |
| `/infrastructure/hosts/[id]` | Infrastructure › Devices › one device |
| `/nova` | Infrastructure › Catalog (services); agent templates go to Agents |
| `/security` and everything under it | **Security** (tabs cut from nine to five: Flows and Logs become parts of an investigation and of Sources; Settings becomes Sources; Approvals becomes a filter) |
| `/notes`, `/notes/graph` | **Wiki** |
| `/admin/knowledge-search` | Wiki › Test what Orion finds |
| `/notification-channels`, `/admin/discord-settings` | Settings › Notifications (and the other settings to their own pages) |
| `/admin` | Dropped; Settings opens on General |
| `/admin/settings`, `/admin/users`, `/admin/sso`, `/admin/models`, `/admin/claude`, `/admin/prompts`, `/admin/health`, `/admin/audit` | Settings, groups above |
| `/settings/github` | Settings › Connections |
| `/login`, `/setup` | Unchanged place, restyled |

## Why these choices

- **Home exists.** Orion already knows ten kinds of things that wait for the owner (Factory items, feature plans, paused plans, tasks escalated to the owner, proposed tools, tool requests from chat and agents, commands waiting for approval, infrastructure changes waiting for review, security actions, budget pauses). Most have their own corner or float; some have no list at all. One list, security first, then the oldest, with one button each, is the Factory's approved Overview applied to all of Orion.
- **Chat is one place.** `/chat` and `/messages` show the same window. "Messages" with an "AI / Rooms" switch becomes Chat with two tabs.
- **Jobs dissolves.** Schedules and webhooks create tasks, so they live with Tasks. System jobs are upkeep, so they live in Settings.
- **Environments leave Administration.** An environment is what Infrastructure is about; today you read it in one place and manage it in another.
- **Names say what the thing is.** Usage → Costs, Administration → Settings, Nova → Catalog, GitOps → Changes, Tool ACLs → What it may touch, Notes/Wiki → Wiki.

## Rules for every screen

1. Home holds the one list of what waits for the owner: security first, then the oldest, one button each. The same item can also be decided where it belongs.
2. Colours have one meaning. Amber: needs the owner, or a limit reached. Cyan: the one main action, and running. Green: done. Red: failed, destructive, over a limit, or a security alert not yet acknowledged. Every state also has a shape and a word.
3. Plain words, sentence case. In Tasks "goal" and "part" replace "epic" and "feature"; "feature" means software in the Factory.
4. A task is a page with an address; its plan comes first when it waits, and single steps can be skipped before approval.
5. Smallest text 12px, dark text on the accent, contrast 4.5:1, targets 44px, visible focus, reduced motion respected.
6. Phone is its own layout, not a narrow desktop.
7. Every screen has loading, empty and error states. An error never looks like an empty list.
8. A screen never shows a function that does not exist yet: the part is left out until it works.
9. Components come from `components/ui`; a new shared one is added there.
10. One monthly spending limit covers everything, above the limits per agent and per product.
11. A removed page redirects to the page that replaces it, and is removed only when its replacement works. A page dropped without a replacement redirects to the nearest menu entry: `/backups` to Infrastructure, the skill catalogs to Agents.
