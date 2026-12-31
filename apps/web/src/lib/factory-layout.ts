/**
 * Where factory apps live in an environment repo (docs/design/factory-build-deploy.md §4.2). No I/O.
 * `<base>/<app>/app/` is synced by that app's own Argo CD Application, so the root Application must exclude it.
 */
export const FACTORY_BASE_PATH_KEY = 'factory.deploy.basePath'
/** Source path of the root Application the bootstrap writes; the base path must be inside it. */
export const ROOT_SOURCE_PATH = 'deployments'
/** Source path of the environment repo scaffold's root Application: the whole repo. */
export const SCAFFOLD_SOURCE_PATH = '.'

const SEGMENT = /^[A-Za-z0-9_.-]+$/ // no glob characters

export function isFactoryBasePath(v: string): boolean {
  // Not ending in /app: gobwas/glob v0.2.3 (older Argo CD) lets a `{...,x/app/*/app/*}` exclude match x/app/<app>/*.yaml.
  return v.startsWith(`${ROOT_SOURCE_PATH}/`) && !v.endsWith('/app') && v.split('/').every(s => SEGMENT.test(s) && s !== '.' && s !== '..')
}

/**
 * The root Application's `directory.exclude` for factory app folders. Argo CD matches it against file paths
 * relative to the source path, with no separator: `*` also crosses `/`, so nested files are excluded too.
 */
export function factoryExclude(basePath: string, sourcePath: string): string {
  const prefix = sourcePath === '.' ? '' : `${sourcePath}/`
  if (!isFactoryBasePath(basePath) || !basePath.startsWith(prefix)) throw new Error(`Factory base path '${basePath}' is not a folder inside '${sourcePath}'`)
  return `${basePath.slice(prefix.length)}/*/app/*`
}

/** The patterns of a `{a,b}` glob, or the glob itself when it isn't one such group. */
function alternatives(glob: string): string[] {
  if (!glob.startsWith('{')) return [glob]
  const parts: string[] = []
  let depth = 0
  let from = 1
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === '\\') i++
    else if (glob[i] === '{') depth++
    else if (glob[i] === ',' && depth === 1) { parts.push(glob.slice(from, i)); from = i + 1 }
    else if (glob[i] === '}' && --depth === 0) return i === glob.length - 1 ? [...parts, glob.slice(from, i)] : [glob]
  }
  return [glob]
}

/** Backslashes commas outside braces and `[...]`: literal there, they would separate alternatives once wrapped. */
function escapeCommas(glob: string): string {
  let depth = 0
  return glob.replace(/\\.|\[[^\]]*\]|[{},]/g, t => {
    if (t === '{') depth++
    else if (t === '}') depth--
    else if (t === ',' && depth === 0) return '\\,'
    return t
  })
}

/** `exclude` takes one glob, so several are written `{a,b}`. Adds `pattern` once and keeps what is there. */
export function mergeExclude(existing: string | undefined, pattern: string): string {
  if (!existing) return pattern
  const parts = alternatives(existing)
  if (parts.includes(pattern)) return existing
  const kept = parts[0] === existing ? [escapeCommas(existing)] : parts // parts[0] is `existing`: not a brace group
  return `{${[...kept, pattern].join(',')}}`
}

/** A factory app's namespace, `factory-<app>`. Throws rather than rewrite a name Kubernetes would refuse. */
export function factoryNamespace(app: string): string {
  const name = `factory-${app}`
  // Not 'app': gobwas/glob v0.2.3 (older Argo CD) lets a `{...,factory/*/app/*}` exclude match factory/app/*.yaml.
  if (app === 'app' || name.length > 63 || !/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/.test(app)) {
    throw new Error(`Invalid factory app name '${app}': use lowercase letters, digits and inner hyphens, at most ${63 - 'factory-'.length} characters, and not 'app'`)
  }
  return name
}
