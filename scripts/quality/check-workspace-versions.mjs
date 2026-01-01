import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export function versionProblems(manifests) {
  const version = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u
  return manifests.flatMap((manifest) => typeof manifest.version === 'string' && version.test(manifest.version)
    ? [] : [`${manifest.name ?? '(unnamed)'}: missing or invalid version`])
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const workspaces = JSON.parse(execFileSync('pnpm', ['-r', 'list', '--depth=-1', '--json'], { encoding: 'utf8' }))
  const paths = new Set([process.cwd(), ...workspaces.map((workspace) => workspace.path)])
  const manifests = [...paths].map((path) => JSON.parse(readFileSync(`${path}/package.json`, 'utf8')))
  const problems = versionProblems(manifests)
  if (problems.length) { console.error(problems.join('\n')); process.exitCode = 1 }
  else console.log(`Workspace versions verified: ${manifests.length} manifests`)
}
