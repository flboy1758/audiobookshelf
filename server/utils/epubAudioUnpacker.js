const crypto = require('crypto')
const fs = require('fs')
const fsPromises = require('fs/promises')
const Path = require('path')
const Logger = require('../Logger')
const { readEpubEntries, unpackEntry } = require('./epubZip')

/**
 * Keeps unpacked copies of audio that is compressed in an epub, because seeking needs the audio as it is. Storyteller compressed
 * the audio before version 2.11.10. The epub itself is not changed.
 *
 * The copies are in the cache folder, one folder for each epub. They can be removed at any time: a missing file is unpacked again
 * when it is needed.
 */

/** Free space to leave on the disk, in bytes */
const MIN_FREE_SPACE = 500 * 1024 * 1024
/** Folders that changed this recently can be of a book that is still being scanned, in milliseconds */
const MIN_UNUSED_AGE = 60 * 60 * 1000

/** @type {Map<string, Promise<string>>} by path of the unpacked file */
const unpacking = new Map()

const hash = (text) => crypto.createHash('sha1').update(text).digest('hex')
const getCacheFolder = () => Path.join(global.MetadataPath, 'cache', 'epub-audio')
const getEpubFolder = (epubPath) => Path.join(getCacheFolder(), hash(epubPath))
/** Starts the names of the files, so that those of an older version of the epub are not used */
const getVersion = (epubStats) => hash(`${epubStats.size}-${epubStats.mtimeMs}`).slice(0, 12)

/**
 * @param {string} epubPath
 * @param {fs.Stats} epubStats
 * @param {string} entryName
 * @returns {string}
 */
function getUnpackedPath(epubPath, epubStats, entryName) {
  return Path.join(getEpubFolder(epubPath), `${getVersion(epubStats)}-${hash(entryName).slice(0, 16)}${Path.posix.extname(entryName).toLowerCase()}`)
}

/**
 * @param {string} path
 * @param {number} size
 * @returns {Promise<boolean>}
 */
async function isUnpacked(path, size) {
  const stats = await fsPromises.stat(path).catch(() => null)
  return stats?.size === size
}

/**
 * @param {string} folder
 * @param {number} size
 * @throws when there is not enough space for files of this size
 */
async function checkFreeSpace(folder, size) {
  const { bavail, bsize } = await fsPromises.statfs(folder)
  if (bavail * bsize >= size + MIN_FREE_SPACE) return
  throw Object.assign(new Error(`Unpacking its audio needs ${Math.ceil(size / 1024 / 1024)} MB and there is not enough free space at "${getCacheFolder()}"`), { code: 'ENOSPC' })
}

/**
 * Get the path of the unpacked copy of an audio file in an epub. Unpacks it if needed.
 *
 * @param {string} epubPath
 * @param {fs.Stats} epubStats
 * @param {import('./epubZip').EpubEntry} entry
 * @returns {Promise<string>}
 */
async function getUnpackedAudio(epubPath, epubStats, entry) {
  const path = getUnpackedPath(epubPath, epubStats, entry.name)
  // Players request several parts of a file at once
  if (unpacking.has(path)) return unpacking.get(path)

  const promise = (async () => {
    if (await isUnpacked(path, entry.size)) return path

    const tempPath = `${path}.tmp`
    try {
      await fsPromises.mkdir(Path.dirname(path), { recursive: true })
      await checkFreeSpace(Path.dirname(path), entry.size)
      await unpackEntry(epubPath, entry, fs.createWriteStream(tempPath))
      await fsPromises.rename(tempPath, path)
    } catch (error) {
      await fsPromises.rm(tempPath, { force: true }).catch(() => {})
      throw error
    }
    return path
  })()
  unpacking.set(path, promise)
  try {
    return await promise
  } finally {
    unpacking.delete(path)
  }
}
module.exports.getUnpackedAudio = getUnpackedAudio

/**
 * Unpack all compressed audio of an epub, and remove what is left of older versions of it
 *
 * @param {string} epubPath
 * @param {string[]} entryNames
 * @throws when it fails, e.g. because there is not enough space
 */
async function unpackEpubAudio(epubPath, entryNames) {
  const epubStats = await fsPromises.stat(epubPath)
  const epubEntries = await readEpubEntries(epubPath)
  const entries = entryNames.map((name) => epubEntries[name])
  const folder = getEpubFolder(epubPath)
  await fsPromises.mkdir(folder, { recursive: true })

  for (const name of await fsPromises.readdir(folder)) {
    if (!name.startsWith(`${getVersion(epubStats)}-`)) await fsPromises.rm(Path.join(folder, name), { force: true })
  }

  let size = 0
  for (const entry of entries) {
    if (!(await isUnpacked(getUnpackedPath(epubPath, epubStats, entry.name), entry.size))) size += entry.size
  }
  if (!size) return

  await checkFreeSpace(folder, size)

  Logger.info(`[epubAudioUnpacker] Unpacking ${Math.ceil(size / 1024 / 1024)} MB of audio from "${epubPath}"`)
  for (const entry of entries) await getUnpackedAudio(epubPath, epubStats, entry)
}
module.exports.unpackEpubAudio = unpackEpubAudio

/**
 * Remove the unpacked audio of epubs that are no longer used for their audio
 *
 * @param {string[]} usedEpubPaths
 */
async function removeUnusedAudio(usedEpubPaths) {
  const usedFolders = new Set(usedEpubPaths.map(hash))
  const names = await fsPromises.readdir(getCacheFolder()).catch(() => [])
  for (const name of names) {
    if (usedFolders.has(name)) continue
    const path = Path.join(getCacheFolder(), name)
    const stats = await fsPromises.stat(path).catch(() => null)
    if (!stats || Date.now() - stats.mtimeMs < MIN_UNUSED_AGE) continue
    Logger.info(`[epubAudioUnpacker] Removing unpacked audio that is no longer used "${path}"`)
    await fsPromises.rm(path, { recursive: true, force: true }).catch((error) => Logger.error(`[epubAudioUnpacker] Failed to remove "${path}"`, error))
  }
}
module.exports.removeUnusedAudio = removeUnusedAudio
