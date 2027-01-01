# Orion agents

Approved by the owner on 2027-01-01.

## Why it changes
The agent feature was built around a fixed team that coordinates itself on timers. Software work now goes through the Factory and the dispatcher, which plan, build and review it, so most of that team has no job left. What an agent may do, costs and has done is spread over many pages, and several parts have no effect on a run.

## The idea
An agent is someone with a job, limits and a record of work. Three kinds, on one page:

| Kind | Who | Started by |
|---|---|---|
| Orion | One. You talk to it; it plans, requests work and reports | You, and its own schedule |
| Coding agents | Agents that run through the dispatcher. Not configured here: shown with live work, cost and review results | Orion |
| Specialists | Few, each with one job, e.g. security (Warden). Created by you or by Orion with your approval | An event, a schedule, you |

## What happens to today's parts
- Alpha, Planner, Atlas: retired. Orion and the Factory do this.
- Veritas: retired. Software is checked by the dispatcher's reviews; an operations task ends with a check that can be run, or with you.
- Mentor: retired. No agent rewrites another's instructions; changes are proposals you approve.
- Pulse: becomes a plain check (reachable, certificate valid). No model needed.
- Dream: becomes a background job, listed under Jobs.
- Warden: stays, as the first specialist, with its tool limit back.
- Profiles, types, online/offline, ring leader, the three skill catalogs, agent evals as built: removed.
- Groups, restrictions, whitelist, scope: one list per agent, "what it may touch", enforced in one place for every model.
- Two default models become one; an agent may override it.

## One agent, one page
Job in a sentence; instructions with history; model; what it may touch (read, change, ask me first); monthly budget, counting every run; when it runs; recent work with outcome and cost; pause.

## Order
1. Safety: one tool check for every way an agent runs; Warden's limit restored; every run counted in the cost.
2. The Agents page with Orion, coding agents and specialists (design needs the owner's approval first).
3. Retire the built-in team by archiving it, never deleting; move Pulse's checks and Dream to jobs.
4. Specialists: create, limit, schedule, budget.
5. Remove code and tables nothing uses; deleting archived agents needs the owner's approval each time.
