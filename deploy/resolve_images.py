#!/usr/bin/env python3
"""
The image each ORION component should run at the checked-out commit, printed as
VAR=<commit> lines (ORION_WEB_VERSION etc.), for the deploy workflow.

Builds run only for pushes that touch a component, and tag its image with the commit
pushed. An image built at commit X is right for HEAD when every path of the component
has identical content at X and at HEAD (compared by git object id, not by history: a
fast-forwarded "merge main into branch" commit counts as a change to rev-list but not to
the push, so no build ran for it, and main's built commits sit on the merge's second
parent). The newest tagged commit in the same-content window wins: the region connected
to HEAD through commits of the same content, over all parents, first-parent commits
first. Never :latest: that is whatever was built last, from any commit, and queued
deploys cancel each other, so a deploy can't count on having been triggered by the build
it needs.

The walk never steps through a commit whose content differs: older images are not used,
since that code may have failed CI, or been rolled back. When no commit of the window
has an image:
  exit 3  a build of it on main is still running, or none was and this dispatched one
          (workflow_dispatch, amd64 only), or a build of main's head exists: skip this
          deploy, the build's own follows. Every component is looked at before exiting,
          so all the missing images are built in the same run;
  exit 1  a build already ran for this commit and left no image (a run of main's head
          that did not succeed counts too; a run of an older commit that a newer push
          cancelled does not: main's head is built instead); also on any registry or API
          error. A build is dispatched at most once per commit: a run in any state of
          main's head, or a run of HEAD that wasn't cancelled, stops a second one.

Usage: resolve_images.py [repository]   (default: the one this file is in)
Environment: GITHUB_ORG; GITHUB_REPOSITORY and GH_TOKEN to ask GitHub about builds
(the token is read from the environment, never put on a command line).
"""
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

REGISTRY = os.environ.get('REGISTRY_URL', 'https://ghcr.io')
API = os.environ.get('GITHUB_API_URL', 'https://api.github.com')
# The paths of each build workflow's trigger (tests check they match .github/workflows/build-*.yml).
COMPONENTS = [
    ('ORION_WEB_VERSION', 'orion-web', 'build-web.yml',
     ['apps/web', 'package.json', 'package-lock.json', '.dockerignore', '.github/workflows/build-web.yml']),
    ('ORION_GATEWAY_VERSION', 'orion-gateway', 'build-gateway.yml',
     ['apps/gateway', 'package.json', 'package-lock.json', '.dockerignore', '.github/workflows/build-gateway.yml']),
    ('ORION_VECTOR_VERSION', 'orion-vector', 'build-vector.yml',
     ['deploy/host-agent/Dockerfile', '.github/workflows/build-vector.yml']),
]


class Failed(Exception):
    pass


def log(level, text):
    print(f'::{level}::{text}', file=sys.stderr)


def fetch(url, headers=None, tries=3, data=None):
    """(body, headers), retried; a 4xx other than 429 isn't. data makes it a POST."""
    for attempt in range(tries):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers or {}, data=data), timeout=30) as r:
                return r.read(), r.headers
        except urllib.error.HTTPError as e:
            if e.code < 500 and e.code != 429 or attempt == tries - 1:
                raise Failed(f'{url.split("?")[0]}: HTTP {e.code}') from None
        except (urllib.error.URLError, OSError) as e:
            if attempt == tries - 1:
                raise Failed(f'{url.split("?")[0]}: {e}') from None
        time.sleep(5 * (attempt + 1))


def tags(org, image):
    """Every tag of the image (anonymous pull: the packages are public)."""
    body, _ = fetch(f'{REGISTRY}/token?scope=repository:{org}/{image}:pull')
    auth = {'Authorization': 'Bearer ' + json.loads(body)['token']}
    out, url = set(), f'{REGISTRY}/v2/{org}/{image}/tags/list?n=1000'
    for _ in range(100):
        body, headers = fetch(url, auth)
        out.update(json.loads(body).get('tags') or [])
        link = re.search(r'<([^>]+)>;\s*rel="next"', headers.get('Link') or '')
        if not link:
            return out
        url = urllib.parse.urljoin(REGISTRY, link.group(1))
    raise Failed(f'{image}: too many pages of tags')


def github():
    repo, token = os.environ.get('GITHUB_REPOSITORY'), os.environ.get('GH_TOKEN')
    if not repo or not token:
        raise Failed('GITHUB_REPOSITORY and GH_TOKEN are needed to ask GitHub about builds')
    return repo, {'Authorization': f'Bearer {token}', 'Accept': 'application/vnd.github+json'}


def runs(workflow, commits):
    """The runs of this build workflow on main for these commits, in any state."""
    repo, headers = github()
    out = []
    for sha in commits:
        body, _ = fetch(f'{API}/repos/{repo}/actions/workflows/{workflow}/runs?head_sha={sha}&branch=main&per_page=10',
                        headers)
        out += json.loads(body).get('workflow_runs') or []
    return out


def building(workflow, commits):
    """Is a run of this build workflow on main, for one of these commits, still going?"""
    return any(r.get('status') != 'completed' for r in runs(workflow, commits))


def dispatch(workflow, head):
    """Build main's head, once. 'dispatched' or 'building' (a build of main exists, its own deploy follows);
    Failed when a build of main's head, or a build of HEAD that wasn't cancelled by a newer push,
    already ran and left no image."""
    repo, headers = github()
    body, _ = fetch(f'{API}/repos/{repo}/commits/main', headers)
    main_head = json.loads(body)['sha']
    main_runs = []
    if main_head != head:
        main_runs = runs(workflow, [main_head])
        if any(r.get('status') != 'completed' or r.get('conclusion') == 'success' for r in main_runs):
            log('notice', f"a build of main's head {main_head[:12]} exists; its own deploy follows")
            return 'building'
    head_runs = runs(workflow, [head])
    if any(r.get('status') != 'completed' for r in head_runs):
        log('notice', f'a build of {head[:12]} exists; its own deploy follows')
        return 'building'
    # A build of an older head that a newer push cancelled (their concurrency group) built nothing, and
    # the build of main's head, which is not going, is checked below.
    if main_head != head:
        head_runs = [r for r in head_runs if r.get('conclusion') != 'cancelled']
    if head_runs:
        raise Failed(f'{workflow} already ran for {head[:12]} and built no image')
    if main_runs:
        raise Failed(f'{workflow} already ran for {main_head[:12]} and built no image')
    # A dispatched build cancels a running one of the same workflow on main (their concurrency group).
    body, _ = fetch(f'{API}/repos/{repo}/actions/workflows/{workflow}/runs?branch=main&per_page=20', headers)
    if any(r.get('status') != 'completed' for r in json.loads(body).get('workflow_runs') or []):
        log('notice', 'a build of main is going; its own deploy follows')
        return 'building'
    fetch(f'{API}/repos/{repo}/actions/workflows/{workflow}/dispatches', headers, tries=1,
          data=json.dumps({'ref': 'main', 'inputs': {'multiarch': 'false'}}).encode())
    # The run is listed a moment later: wait for it, so a deploy queued behind this one sees it.
    try:
        for _ in range(12):
            if runs(workflow, [main_head]):
                return 'dispatched'
            time.sleep(5)
    except Failed as e:
        log('warning', f'{workflow} was dispatched; could not confirm its run: {e}')
        return 'dispatched'
    log('warning', f'{workflow} was dispatched but no run of it showed up within a minute')
    return 'dispatched'


def git(repo, *args, stdin=None):
    return subprocess.run(['git', '-C', repo, *args], check=True, capture_output=True, text=True,
                          input=stdin).stdout.split('\n')[:-1]


def window(repo, paths):
    """HEAD and the commits connected to it through commits whose content of paths equals HEAD's, over all
    parents, never stepping through one that differs: first-parent commits first, then the rest in topo order."""
    lines = [line.split() for line in git(repo, 'rev-list', '--parents', '--topo-order', 'HEAD')]
    commits, parents = [c[0] for c in lines], {c[0]: c[1:] for c in lines}
    out = git(repo, 'cat-file', '--batch-check=%(objectname)', stdin=''.join(f'{c}:{p}\n' for c in commits for p in paths))
    # A path missing at a commit prints "<commit>:<path> missing": it compares equal to missing at HEAD.
    ids = {c: tuple(o if not o.endswith(' missing') else None for o in out[i * len(paths):(i + 1) * len(paths)])
           for i, c in enumerate(commits)}
    same, todo = {commits[0]}, [commits[0]]
    while todo:
        for p in parents[todo.pop()]:
            if p not in same and ids[p] == ids[commits[0]]:
                same.add(p)
                todo.append(p)
    first = []
    for c in git(repo, 'rev-list', '--first-parent', 'HEAD'):
        if c not in same:
            break
        first.append(c)
    return first + [c for c in commits if c in same and c not in first]


def resolve(repo, org, var, image, workflow, paths):
    """VAR=<commit>, or None when the image is being built or was just dispatched (skip this deploy)."""
    since = window(repo, paths)
    for attempt in (1, 2):
        have = tags(org, image)
        found = next((sha for sha in since if sha in have), None)
        if found:
            return f'{var}={found}'
        if attempt == 2:
            break
        if building(workflow, since):
            log('notice', f'{image}: a build of this code is still running; its own deploy follows')
            return None
        # It may have finished between the two questions: look once more.
    if dispatch(workflow, since[0]) == 'dispatched':
        log('notice', f'{image}: no image of this code was found; dispatched {workflow} on main, its own deploy follows')
    return None


def main():
    repo = sys.argv[1] if len(sys.argv) > 1 else os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    org = os.environ.get('GITHUB_ORG')
    if not org:
        log('error', 'set GITHUB_ORG')
        return 1
    try:
        lines = [resolve(repo, org, *c) for c in COMPONENTS]
    except Failed as e:
        log('error', str(e))
        return 1
    if None in lines:
        return 3
    print('\n'.join(lines))
    return 0


if __name__ == '__main__':
    sys.exit(main())
