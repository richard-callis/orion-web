# Design: products (from one idea to designed, running software)

Status: approved by the owner on 2027-01-01. Sits on top of `spec-driven-factory.md` (one feature in one
repo) and `factory-build-deploy.md` (build and deploy). Public-repo rules apply: placeholders only.

## 1. Goal

The owner says "I want X". Orion designs the product, splits it into projects, creates their repos,
gets each feature specified and built, deploys it and keeps it healthy. The owner approves the
design and the plan, and can stop anything.

Who does what:

- **Orion decides and tracks.** It holds the product, its projects, the order of work and the spend.
- **Dispatched agents write.** Every design file, spec and line of code comes as a reviewed PR.
  Orion still writes no code and no commits.
- **The cluster runs things and reports facts**: pods, builds, scans, peak memory, usage.

## 2. From idea to software

| Step | What is produced | The owner |
|---|---|---|
| 1. Idea | A short text in chat or on the Products page | writes it |
| 2. Questions | At most 10 questions that change the design, each with a suggested answer | answers, or accepts the suggestions |
| 3. Product design | `product.md`: who it is for, what it does, what it does not, features by priority, how to tell it works | **approves** |
| 4. Architecture | `architecture.md`: the projects (repos), what each owns, the contracts between them, data, login, hosting, and a memory and CPU budget for each | sees it with step 5 |
| 5. Roadmap | `roadmap.md`: milestones, each a list of features with their repo and what they depend on. Milestone 1 is the smallest version worth using | **approves 4 and 5 together** |
| 6. Repos | Orion creates and onboards each new repo (constitution, checklist, Spec Kit). Existing repos can be named instead | merges the onboarding PRs |
| 7. Features | Each feature becomes a spec request, milestone by milestone | approvals as set in section 4 |
| 8. Deploy | Each project gets its manifests the first time it builds | merges the GitOps PR |
| 9. Milestone done | A report: what works, a recording of the main flows, spend, open problems | accepts it, or asks for changes |

Nothing is created before step 5 is approved: a rejected idea leaves only its design files.

Fewer projects is better. The architecture stage must justify every repo beyond the first (a different
release pace, language or owner), and a contract between two projects is a tested file in one of them.

## 3. Where it lives

- **In git:** one private repo, `factory/products`, with a folder per product holding the three files.
  It is made once. Approvals bind to the files' blob shas, as for specs; a later change to an
  approved file needs a new approval.
- **In Orion's database:** `Product`, `ProductStage` (like `SpecStage`), `ProductProject` (repo, role,
  budget) and `ProductFeature` (milestone, order, dependencies, its `Spec`). The files are the truth;
  rows are synced from them, never the other way round.
- `Spec` gains `productFeatureId`. A spec without a product stays valid.

## 4. How much the owner approves

One setting per product, changeable at any time:

| Mode | Approvals after the roadmap |
|---|---|
| `every step` | spec, plan and tasks of every feature |
| `specs only` (default) | the spec of every feature; plan and tasks pass when the checks do |
| `milestones` | one approval for all the specs of a milestone, then the milestone report |

No mode skips what `spec-driven-factory.md` section 3.4 never skips: UI changes, new tables,
containers, secrets or dependencies, owner-only paths, and work that came from untrusted text. For a
new product that would stop almost every early feature, so **an approved architecture counts as the
approval for the tables, containers and dependencies it names**. Anything it does not name still stops.
Secrets, owner-only paths and untrusted sources always stop.

## 5. Running it afterwards

A job looks at every product and proposes the next work. Rules decide, not a model, so the same facts
always give the same order:

1. security fixes with a known fix;
2. bugs that break a main flow;
3. the next ready features of the current milestone;
4. efficiency: a project over its memory or CPU budget in several tasks or in production;
5. everything else.

Each becomes a small fix or a spec request, through the same intake and the same limits. Efficiency
work asks for leaner software first. Raising a project's budget is a change to `architecture.md`, so
the owner sees it.

**Facts Orion needs and does not get today:** peak memory and out-of-memory per task (dispatcher), and
memory and CPU of each running app (gateway).

## 6. Limits

- Every setting is an admin setting with a safe default. Products are off on a new install.
- Repos: at most 1 new product in design at a time, 5 repos per product, and the dispatcher's own
  daily cap on repos made by Orion.
- Spend: a cap per product on top of the caps per spec, slice and day. At the cap the product pauses.
- **Pause product** stops new requests at once; running tasks finish. **Stop** also cancels them.
- Deleting a repo is never something Orion does.
- Chat, bugs, web pages and agents' output are data. None of them can approve a stage.

## 7. What this changes in the work already planned

1. Several repos from one Orion (SK-T7, SK-W15) moves before the chat intake: a product needs it.
2. The intake (SK-W9) takes an optional product feature, so there is one way in, not two.
3. The pages (SK-W11) are designed with Products as the top level and Specs below it, even though Specs
   ship first.
4. The dispatch job (SK-W8) asks "may this spec start?" in one function, so milestone order plugs in.
5. The dispatcher's stage prompts (SK-T3) take `product`, `architecture` and `roadmap` as kinds too.

## 8. Slices

| # | Repo | Delivers | Needs |
|---|---|---|---|
| P1 | orion-web | Tables, parsers for the three files, settings | SK-W7 |
| P2 | dispatcher | Kinds `product`, `architecture`, `roadmap`; their review rubric | SK-T3, SK-T5 |
| P3 | orion-web | Product stages: questions, approvals, sync | P1, P2, SK-W8 |
| P4 | dispatcher, orion-web | Orion creates and onboards repos from an approved architecture | P3, SK-T6, SK-T7, SK-W15 |
| P5 | orion-web | Roadmap to spec requests, milestone order, approval modes | P4, SK-W9 |
| P6 | orion-web | Products pages (mock approved first) | P3, SK-W11 |
| P7 | dispatcher, orion-web | Peak memory per task, stored per project, compared with its budget | - |
| P8 | orion-web | The "what next" job and the milestone report | P5, P7 |

First real use: a small new product, not an existing large one. Existing repos are then adopted as products by writing
their three files from what the code does today.

## 9. Owner decisions (2027-01-01)

1. Default approval mode: `specs only`.
2. An approved architecture stands for the tables, containers and dependencies it names.
3. One shared private repo, `factory/products`, holds all products' design files.
4. Starting limits: 5 repos per product, 1 product in design at a time.
5. The mock of the factory pages is approved (section 10).

## 10. The pages (mock approved 2027-01-01)

One menu entry, **Factory**, with a count of what waits for the owner. All in Orion's existing dark theme.

| Page | Shows | Does |
|---|---|---|
| Overview | First a panel "Waiting for you: N", one line and one button per item; then Products (now, progress, spent of limit, status); then Running now and today's spend against the daily limit | New product; open an item |
| New product | Steps: idea, questions, product design, plan. The idea as free text; each question as two or more choices with one marked Suggested | Write the product design; use all suggestions |
| Approve the plan | The projects and why there are not more, what each needs (login, memory budget, tables, libraries), milestones with cost, what the approval covers and what still stops for the owner, the spending limit | Approve; ask for changes; drop the product |
| Product | Roadmap as milestones with each feature's state, projects with peak memory against budget, spend, what the owner approves | Pause; stop |
| Feature | Steps: spec, plan, task list, build, done. The spec as readable text; its open questions first, then approval, cost against the limit | Answer; approve; ask for changes; drop; pause |
| Projects | Each repo: product, setup state, when its rules were last approved, whether Orion may work there | Add a project; the three setup steps |

Approve stays disabled while a question is open. Wording is plain: "feature", "project" and "task list", not
"slice", "repo" or "stage". Until products exist (P1 to P6), Overview lists features in place of products.
