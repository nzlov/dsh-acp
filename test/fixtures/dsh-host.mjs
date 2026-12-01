import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'

export function useDshHost(hostLocation) {
  const requireHost = createRequire(hostLocation)
  return name => import(pathToFileURL(requireHost.resolve('@deepseek-ai/' + name)).href)
}
