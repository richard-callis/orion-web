# Gateway Builtin Tools

> File: `apps/gateway/src/builtin-tools/`
> Referenced by: [[gateway-call-graph]]

## Read-only mode (GATEWAY_READ_ONLY)

With `GATEWAY_READ_ONLY` set to anything but empty/false/0/no/off, only the tools in
`apps/gateway/src/lib/read-only.ts` (an allowlist) are registered and offered.
Custom shell/http tools are refused, kubectl get/describe refuse Secrets, the hooks
engine doesn't start, ArgoCD isn't bootstrapped and `/update` answers 409.
`docker_inspect` is left out until docker-read-proxy exists. Gateways joined through the
join manifest get it. An older gateway image ignores the variable. A
new tool is left out until it is added there (a test lists what is left out).

## Registration by GATEWAY_TYPE

> Counts verified 2026-09-26 by importing each module's exported tool array (63 in total; 64 after dco_k8s_snapshot).
> Registration lives in `apps/gateway/src/index.ts` (~line 286). The gateway
> workstream (fix/review-gateway) additionally gates velero tools on the binary
> existing or `ENABLE_VELERO=true`.

| Tool Set | File | Tools | GATEWAY_TYPE that activates it |
|----------|------|------:|-------------------------------|
| kubernetesTools | kubernetes.ts | 20 | cluster, localhost |
| talosTools | talos.ts | 5 | cluster, localhost |
| dockerTools | docker.ts | 6 | docker, localhost, cluster+ENABLE_DOCKER=true |
| localhostTools | localhost.ts | 3 | localhost only |
| knowledgeGraphTools | knowledge-graph.ts | 5 | cluster, localhost |
| discoveryTools | discovery.ts | 1 | cluster, docker, localhost |
| backupTools (velero) | backup.ts | 5 | cluster, localhost |
| securityTools | security.ts | 16 | all types |
| trivyTools | trivy.ts | 3 | ENABLE_TRIVY=true (cluster: without trivy_scan_host) |

Tools added after this note was first written (kubectl_delete, kubectl_apply_url,
kubectl_patch, kubectl_rollout_status, kubectl_exec, kubectl_wait_nodes_ready,
helm_upgrade_install, docker_exec, docker_run, talos_*, knowledge_*, security_*,
trivy_*, velero_*, find_specialist) are **not yet documented in the per-tool
tables below** — read the source for their commands and schemas.

## Shared Helper Functions

Each file has a local wrapper that calls `execFile` via promisify:

| Helper | File | Default Timeout | Wraps |
|--------|------|-----------------|-------|
| `kubectl(args, timeoutMs)` | kubernetes.ts | 30s | execFile('kubectl') |
| `helm(args)` | kubernetes.ts | 300s | execFile('helm') |
| `docker(args)` | docker.ts | 30s | execFile('docker') |
| `talosctl(args, configB64, timeoutMs)` | talos.ts | 60s | writes /tmp config, execFile('talosctl'), cleanup |
| `sh(cmd, args, timeoutMs)` | localhost.ts | 30s | execFile(cmd) |

**Temp file pattern** (talos + kubectl_apply_manifest):
```
writeFileSync('/tmp/orion-{name}-{Date.now()}.yaml', content)
try { execFile(...) }
finally { unlinkSync(tmpFile) }   // always cleaned up
```

## Builtin Tools (original 26 documented; 63 exist — see table above)

### Kubernetes Tools (`kubernetes.ts`) — 12 tools

| Tool | Command | Key Input Fields | Timeout | Notes |
|------|---------|-----------------|---------|-------|
| `kubectl_get_pods` | `kubectl get pods -n {ns} -l {selector} -o wide` | namespace?, selector? | 30s | |
| `kubectl_get_nodes` | `kubectl get nodes [-o wide]` | wide? | 30s | |
| `kubectl_logs` | `kubectl logs {pod} -n {ns} --tail={n} [-c {c}] [--previous]` | pod, namespace, container?, tail?=100, previous? | 30s | |
| `kubectl_describe` | `kubectl describe {resource} {name} [-n {ns}]` | resource, name, namespace? | 30s | |
| `kubectl_get` | `kubectl get {resource} [{name}] [-n {ns}] [-o {fmt}]` | resource, name?, namespace?, output? | 30s | output: wide/json/yaml/name. Capped at 256 KB, except JSON requested by ORION itself (actor `orion-system`): complete, up to 16 MB, then an error |
| `kubectl_rollout_restart` | `kubectl rollout restart {kind}/{name} -n {ns}` | kind, name, namespace | 30s | kind: deployment/statefulset/daemonset |
| `kubectl_top_pods` | `kubectl top pods [-n {ns}]` | namespace? | 30s | |
| `dco_k8s_snapshot` | fixed `kubectl get nodes/pods -A` (nodes add `unschedulable`, `unschedulableSince` = the unschedulable taint's timeAdded; pods add phase, ready (Ready condition), restarts, waiting reason, since: DCO-F2) + PVCs, endpointslices.discovery.k8s.io, certificates.cert-manager.io (-A) + Longhorn backups/volumes/recurringjobs/replicas -n longhorn-system (replicas only feed volumes[].healthyReplicas: healthyAt set and no failedAt, not deleting, not inactive; a failed replicas listing nulls it and is named in longhorn.error without setting ok=false; volumes also carry state, robustness, desiredReplicas, attachExpected; pods also carry deletionTimestamp), --chunk-size=250, projected | none | 45s per listing | maxOutput 0 (fails over 16 MB); Longhorn / cluster (PVC, EndpointSlice, Certificate) failure → longhorn.ok / cluster.ok=false, failed listing null, its reason in cluster.errors |
| `kubectl_apply_url` | `kubectl apply -f {url} [-n {ns}]` | url, namespace? | 120s | |
| `kubectl_apply_manifest` | write YAML to /tmp → `kubectl apply -f /tmp/...` | manifest (YAML string) | 60s | temp file, cleaned up |
| `kubectl_rollout_status` | `kubectl rollout status {kind}/{name} -n {ns} --timeout={t}` | kind, name, namespace, timeout?="120s" | timeout+5s | |
| `kubectl_wait_nodes_ready` | `kubectl wait --for=condition=Ready nodes --all --timeout={t}` | timeout?="300s" | timeout+10s | |
| `helm_upgrade_install` | `helm upgrade --install {rel} {chart} --repo {r} -n {ns} [--set key=val ...] [--wait] [--timeout {t}]` | release, chart, repo?, namespace, createNamespace?, values?, wait?=true, timeout?="120s" | 300s | iterates values obj as --set flags |

### Docker Tools (`docker.ts`) — 6 tools

| Tool | Command | Key Input Fields | Timeout | Notes |
|------|---------|-----------------|---------|-------|
| `docker_ps` | `docker ps [--all]` | all? | 30s | |
| `docker_logs` | `docker logs {c} [--tail {n}] [--since {t}]` | container, tail?, since? | 30s | |
| `docker_stats` | `docker stats --no-stream [{c}]` | container? | 30s | snapshot only |
| `docker_inspect` | `docker inspect {c}` | container | 30s | |
| `docker_exec` | `docker exec {c} sh -c {cmd}` | container, command | 30s | |
| `docker_run` | `docker rm -f {name}` then `docker run {flags} {image} {args}` | image, name?, restart?, ports?[], volumes?[], env?{}, args?[], detach? | 30s | idempotent: force-removes first |

### Talos Tools (`talos.ts`) — 5 tools

> All tools require `talosConfig` (base64-encoded talosconfig YAML) and `nodeIp`.

| Tool | Command | Key Input Fields | Timeout | Notes |
|------|---------|-----------------|---------|-------|
| `talos_get_version` | `talosctl version` | nodeIp, talosConfig | 60s | |
| `talos_get_extensions` | `talosctl get extensions -o json` | nodeIp, talosConfig | 60s | |
| `talos_patch_machineconfig` | `talosctl patch machineconfig --patch {json}` | nodeIp, talosConfig, patch (JSON string) | 60s | |
| `talos_upgrade` | `talosctl upgrade --image {img} [--preserve] --wait` | nodeIp, talosConfig, installerImage, preserve?=true | **600s** | destructive — reboots node |
| `talos_reboot` | `talosctl reboot --wait` | nodeIp, talosConfig | **300s** | destructive — reboots node |

### Localhost Tools (`localhost.ts`) — 3 tools

> Only available on GATEWAY_TYPE=localhost. Most powerful — can run arbitrary commands.

| Tool | Command | Key Input Fields | Timeout | Notes |
|------|---------|-----------------|---------|-------|
| `shell_exec` | `sh -c {command}` | command, timeout_secs?=30 | up to 120s | ⚠️ arbitrary execution |
| `file_read` | `readFileSync(path)` | path, max_bytes?=65536 | — | capped at 1MB |
| `system_info` | `uptime`, `free -h`, `df -h` in parallel | none | 30s each | uses Promise.allSettled |

## Error Handling Pattern

All tools follow this pattern:
```typescript
execute: async (args) => {
  try {
    const result = await kubectl(['get', 'pods', ...])
    return result  // stdout string
  } catch (err) {
    return `Error: ${err.message}\n${err.stderr || ''}`  // never throws
  }
}
```

Errors are returned as strings, never thrown. The MCP handler wraps uncaught exceptions in `isError: true` responses.

## Adding a New Builtin Tool

1. Add tool object to the appropriate file's exported array:
   ```typescript
   {
     name: 'tool_name',          // snake_case
     description: 'What it does',
     inputSchema: {
       type: 'object',
       properties: { field: { type: 'string', description: '...' } },
       required: ['field']
     },
     execute: async (args: Record<string, unknown>) => {
       const field = args.field as string
       return kubectl(['...', field])
     }
   }
   ```
2. No changes to index.ts needed — the array is registered wholesale.
3. If adding to a new file, register the new array in the `registerBuiltins()` block in index.ts.

## Infrastructure Management Tools (added)

### SSH Tools (`ssh.ts`) — 4 tools

Reach any node in the environment, not just the management host. Uses system `ssh`/`scp` binaries.
Config via env: `GATEWAY_SSH_KEY_PATH` or base64 `GATEWAY_SSH_KEY`, `GATEWAY_SSH_USER` (default `root`), `GATEWAY_SSH_PORT` (default 22).

| Tool | Command | Key Input Fields | Timeout | Notes |
|------|---------|-----------------|---------|-------|
| `ssh_exec` | `ssh user@host -- <cmd>` | host, command, timeout?=30 | 30s | BatchMode, accept-new host keys |
| `ssh_copy_file` | `scp local user@host:remote` | host, localPath, remotePath | 60s | |
| `ssh_get_file` | `scp user@host:remote tmp` → read | host, remotePath | 60s | returns file content |
| `ssh_node_debug` | one ssh session: uptime/df/free/ps/journalctl/dmesg | host | 60s | diagnostic bundle |

### Velero Backup Tools (`backup.ts`) — 5 tools

`velero` CLI wrapper for disaster recovery.

| Tool | Command | Key Input Fields | Timeout | Notes |
|------|---------|-----------------|---------|-------|
| `velero_list_backups` | `velero backup get` | — | 120s | |
| `velero_create_backup` | `velero backup create {name} [--include-namespaces ..] [--ttl ..]` | name, namespaces?, ttl? | 120s | |
| `velero_describe_backup` | `velero backup describe {name} --details` | name | 120s | |
| `velero_restore` | `velero restore create --from-backup {b} --wait [--include-namespaces {ns}]` | backupName, targetNamespace? | 120s | |
| `velero_list_schedules` | `velero schedule get` | — | 120s | |

### Storage Tools (`storage.ts`) — 5 tools

| Tool | Command | Key Input Fields | Timeout | Notes |
|------|---------|-----------------|---------|-------|
| `pvc_list` | `kubectl get pvc -o json` → format | namespace? | 30s | size/phase/storageClass |
| `pvc_resize` | `kubectl patch pvc {name} -p {storage}` | namespace, name, newSize | 30s | needs allowVolumeExpansion |
| `pvc_snapshot` | apply VolumeSnapshot CR | namespace, name, snapshotName, snapshotClass? | 30s | CSI snapshot controller |
| `pvc_list_snapshots` | `kubectl get volumesnapshots` | namespace? | 30s | |
| `pvc_delete_unused` | `kubectl get pv -o json` → Released/Failed/Lost | — | 30s | surfaces only, never auto-deletes |

### Network Diagnostics Tools (`network-diagnostics.ts`) — 4 tools

`kubectl exec` into existing pods; no debug pods required.

| Tool | Command | Key Input Fields | Timeout | Notes |
|------|---------|-----------------|---------|-------|
| `netdiag_pod_connectivity` | exec nc/curl/`/dev/tcp` probe | sourcePod, sourceNs, targetHost, targetPort | 30s | TCP reachability |
| `netdiag_dns_resolve` | exec nslookup/getent | pod, namespace, hostname | 30s | CoreDNS check |
| `netdiag_policy_check` | `kubectl get networkpolicy -o json` → evaluate | namespace, podSelector, targetNamespace?, targetPort | 30s | dry-run, no traffic |
| `netdiag_port_forward_test` | `kubectl get endpoints -o json` + probe | namespace, service, port | 30s | endpoint readiness + reachability |
