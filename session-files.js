import { createHash } from 'node:crypto'
import { lstat, mkdir, readdir, realpath, rename, rm } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const STAGING_DIR = '.dsh-session-delete'
const STAGING_ENTRY = /^[0-9a-f]{64}$/
const GENERATION_FILE = /^session(?:\.v[1-9]\d*)?\.jsonl(?:\.zstd)?$/

export class DeleteError extends Error {
  constructor(code, message, options) {
    super(message, options)
    this.code = code
  }
}

function encodeSessionId(id) {
  return id.replace(id === '.' || id === '..' ? /\./g : /[^A-Za-z0-9._-]/g, character =>
    `~${character.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')}`)
}

async function statIfPresent(path) {
  try {
    return await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

export async function areaFor(configuredRoot, create = false) {
  if (create) await mkdir(configuredRoot, { recursive: true, mode: 0o700 })
  else if (await statIfPresent(configuredRoot) === undefined) return undefined
  const root = await realpath(configuredRoot)
  // Three directory levels keep staged logs outside the JSONL backend's two-level scan.
  const staging = join(root, STAGING_DIR, 'v1')
  for (const directory of [dirname(staging), staging]) {
    if (create) await mkdir(directory, { mode: 0o700 }).catch(error => {
      if (error?.code !== 'EEXIST') throw error
    })
    const stat = await statIfPresent(directory)
    if (stat === undefined && !create) return undefined
    if (!stat?.isDirectory() || await realpath(directory) !== directory) {
      throw new DeleteError('storage', 'Unexpected staging directory type')
    }
  }
  return staging
}

export async function sessionDirectory(configuredRoot, snapshot) {
  const { header, location } = snapshot
  if (location?.kind !== 'jsonl' || !GENERATION_FILE.test(basename(location.path))) {
    throw new DeleteError('storage', 'The session has no supported JSONL location')
  }
  const root = await realpath(configuredRoot)
  const path = relative(resolve(configuredRoot), location.path)
  const relativePath = path.split(sep)
  const [project, directory, file] = relativePath
  if (isAbsolute(path) || relativePath.length !== 3 || project === '..' || project === STAGING_DIR
      || directory !== encodeSessionId(header.id)) {
    throw new DeleteError('storage', 'The session log is outside its expected directory')
  }
  const target = join(root, project, directory)
  const log = join(target, file)
  if (await realpath(target) !== target || !(await lstat(log)).isFile()) {
    throw new DeleteError('storage', 'The session directory or log uses an unexpected file type')
  }
  return target
}

export function stagedPath(area, sessionId) {
  return join(area, createHash('sha256').update(sessionId, 'utf16le').digest('hex'))
}

export async function eraseStaged(path) {
  const stat = await statIfPresent(path)
  if (stat === undefined) return false
  if (!stat.isDirectory()) throw new DeleteError('storage', 'Unexpected staged session file')
  await rm(path, { recursive: true, force: true, maxRetries: 2 })
  return true
}

export async function eraseSessionFiles(persistence, root, area, id, isLive, onCommitted) {
  if (await eraseStaged(stagedPath(area, id))) onCommitted(id)
  const snapshot = await persistence.stat(id)
  if (snapshot === undefined) return
  if (snapshot.location === undefined || isLive(id)) {
    throw new DeleteError('busy', 'There is still a live owner of this session')
  }

  // DSH's write handle arbitrates with other processes that might resume the same session.
  await using writer = await persistence.open(id, 'write')
  const lockedSnapshot = await persistence.stat(id)
  if (lockedSnapshot?.header.id !== id || isLive(id)) {
    throw new DeleteError('busy', 'The session changed while acquiring its write lock')
  }
  const directory = await sessionDirectory(root, lockedSnapshot)
  const destination = stagedPath(area, id)
  await rename(directory, destination)
  onCommitted(id)
  await eraseStaged(destination)
}

export async function recoverStagedDeletes(root) {
  let area
  try {
    area = await areaFor(root)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (area === undefined) return
  for (const entry of await readdir(area, { withFileTypes: true })) {
    if (entry.isDirectory() && STAGING_ENTRY.test(entry.name)) await eraseStaged(join(area, entry.name))
  }
}
