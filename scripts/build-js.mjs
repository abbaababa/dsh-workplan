import { copyFileSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import './check-js.mjs'

const rootDir = resolve(fileURLToPath(new URL('..', import.meta.url)))
const srcDir = join(rootDir, 'src')
const libDir = join(rootDir, 'lib')

if (basename(libDir) !== 'lib' || dirname(libDir) !== rootDir) {
  throw new Error(`Unsafe build target directory: ${libDir}`)
}

const pid = process.pid
const stagingDir = join(rootDir, `lib.staging-${pid}`)
const previousDir = join(rootDir, `lib.prev-${pid}`)
const clientTarget = join(rootDir, 'client.js')
const clientStaging = join(rootDir, `.client.js.staging-${pid}`)

rmSync(stagingDir, { recursive: true, force: true })
rmSync(previousDir, { recursive: true, force: true })
rmSync(clientStaging, { force: true })

try {
  mkdirSync(stagingDir, { recursive: true })
  const files = readdirSync(srcDir)
    .filter((name) => name.endsWith('.js'))
    .sort()

  for (const name of files) {
    copyFileSync(join(srcDir, name), join(stagingDir, name))
  }

  copyFileSync(join(stagingDir, 'client.js'), clientStaging)

  const hadExistingLib = existsSync(libDir)
  if (hadExistingLib) {
    renameSync(libDir, previousDir)
  }
  try {
    renameSync(stagingDir, libDir)
  } catch (swapError) {
    if (hadExistingLib && existsSync(previousDir) && !existsSync(libDir)) {
      try {
        renameSync(previousDir, libDir)
      } catch {
        // Best-effort rollback of previous lib directory.
      }
    }
    throw swapError
  }

  renameSync(clientStaging, clientTarget)
  rmSync(previousDir, { recursive: true, force: true })

  console.log(`JS_BUILD_PASS files=${files.length} client.js synchronized`)
} finally {
  rmSync(stagingDir, { recursive: true, force: true })
  rmSync(previousDir, { recursive: true, force: true })
  rmSync(clientStaging, { force: true })
}
