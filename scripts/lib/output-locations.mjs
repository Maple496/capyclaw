import path from 'node:path'

/** True only for the repository's research-input subtree, never similarly named paths. */
export function isResearchInputDir(dir, root) {
  const researchRoot = path.resolve(root, 'research')
  const resolved = path.resolve(dir)
  return resolved === researchRoot || resolved.startsWith(`${researchRoot}${path.sep}`)
}
