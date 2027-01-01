const fsPromises = require('fs/promises')
const Path = require('path')
const { pipeline } = require('stream/promises')
const { parseDocument, DomUtils } = require('htmlparser2')
const { LRUCache } = require('lru-cache')
const Logger = require('../Logger')
const globals = require('./globals')
const { getAudioMimeTypeFromExtname } = require('./fileUtils')
const { getUnpackedAudio } = require('./epubAudioUnpacker')
const { readEpubEntries, readEpubDocument, getEntryRange, isEncrypted, isStored } = require('./epubZip')

/**
 * Read-along epubs (EPUB 3 media overlays) contain the whole audiobook. A book without audio files uses that audio as its tracks.
 *
 * Each of these tracks has a path inside the epub, e.g. `/books/Book.epub/Audio/01.mp4`, so it is unique like the path of any
 * other audio file. Audio that is stored uncompressed is read from the epub, where it is a range of bytes. Other audio is unpacked
 * to the cache folder first.
 */

/** More tracks than this is not an audiobook cut at its chapters, but e.g. one file for each sentence */
const MAX_TRACKS = 1000
/** A chapter that starts this close to the start of a track is moved to it, in seconds. Alignment puts a sentence on the wrong side of a cut now and then. */
const TRACK_START_TOLERANCE = 10

/**
 * @typedef EpubAudioTrack
 * @property {string} entryName - path in the epub
 * @property {string} filename - unique in the epub
 * @property {number} size - when not compressed
 * @property {boolean} isCompressed - it has to be unpacked to play it
 *
 * @typedef EpubAudioChapter
 * @property {string} title
 * @property {string|null} entryName - the track it starts in, or null if its text has no audio
 * @property {number} time - in the time of that track
 *
 * @typedef EpubAudio
 * @property {EpubAudioTrack[]} tracks - in the order they are played
 * @property {EpubAudioChapter[]} chapters
 */

/** @type {LRUCache<string, { version: string, promise: Promise<EpubAudio|null> }>} */
const epubAudioCache = new LRUCache({ max: 2000 })
/** @type {LRUCache<string, { version: string, promise: Promise<Record<string, import('./epubZip').EpubEntry>> }>} */
const entriesCache = new LRUCache({ max: 50 })

/**
 * Keep the result of reading an epub for as long as the file does not change
 *
 * @template T
 * @param {LRUCache} cache
 * @param {string} epubPath
 * @param {fs.Stats} stats
 * @param {() => Promise<T>} read
 * @returns {Promise<T>}
 */
function getCached(cache, epubPath, stats, read) {
  const version = `${stats.ino}-${stats.size}-${stats.mtimeMs}`
  const cached = cache.get(epubPath)
  if (cached?.version === version) return cached.promise

  const promise = read()
  cache.set(epubPath, { version, promise })
  promise.catch(() => {
    if (cache.peek(epubPath)?.promise === promise) cache.delete(epubPath)
  })
  return promise
}

const localName = (element) => element.name.split(':').pop()
const findElements = (name, node) => DomUtils.findAll((element) => localName(element) === name, node.children)
const findElement = (name, node) => findElements(name, node)[0]
const getText = (element) => DomUtils.textContent(element).replace(/\s+/g, ' ').trim()

/**
 * Resolve a link in a file of the epub
 *
 * @param {string} href
 * @param {string} fromPath - path of the file that has the link
 * @returns {{ path: string, fragment: string }}
 */
function resolveLink(href, fromPath) {
  const [link, fragment = ''] = href.split('#')
  return { path: Path.posix.join(Path.posix.dirname(fromPath), decodeURIComponent(link.split('?')[0])), fragment: decodeURIComponent(fragment) }
}

/**
 * Parse a SMIL clock value to seconds: `1:02:03.5`, `02:03.5`, `12.5s`, `12.5`
 *
 * @param {string} [value]
 * @returns {number}
 */
function parseClock(value) {
  const text = value?.trim() || ''
  if (/^\d+(:\d+){1,2}(\.\d+)?$/.test(text)) return text.split(':').reduce((total, part) => total * 60 + Number(part), 0)
  const match = text.match(/^(\d+(?:\.\d+)?|\.\d+)(h|min|ms|s)?$/)
  return match ? Number(match[1]) * { h: 3600, min: 60, s: 1, ms: 0.001 }[match[2] || 's'] : 0
}

/**
 * Get the links of the table of contents, in order
 *
 * @param {(path: string) => Promise<import('domhandler').Document>} readXml
 * @param {{ path: string, type: string, properties: string[] }[]} manifest
 * @returns {Promise<{ title: string, path: string, fragment: string }[]>}
 */
async function readTableOfContents(readXml, manifest) {
  const nav = manifest.find((item) => item.properties.includes('nav'))
  if (nav) {
    const navs = findElements('nav', await readXml(nav.path))
    const toc = navs.find((element) => element.attribs['epub:type']?.split(/\s+/).includes('toc')) || navs[0]
    const links = toc ? findElements('a', toc).filter((element) => element.attribs.href) : []
    if (links.length) return links.map((element) => ({ title: getText(element), ...resolveLink(element.attribs.href, nav.path) }))
  }

  const ncx = manifest.find((item) => item.type === 'application/x-dtbncx+xml')
  if (!ncx) return []
  return findElements('navPoint', await readXml(ncx.path)).flatMap((element) => {
    // A nav point can have others in it, which come after its own label and content
    const label = findElement('navLabel', element)
    const src = findElement('content', element)?.attribs.src
    return label && src ? [{ title: getText(label), ...resolveLink(src, ncx.path) }] : []
  })
}

/**
 * @param {string} epubPath
 * @returns {Promise<EpubAudio|null>} null if there is no audio, or it can not be used
 */
async function readEpubAudio(epubPath) {
  const entries = await readEpubEntries(epubPath)
  if (!Object.keys(entries).some((name) => name.toLowerCase().endsWith('.smil'))) return null

  const readXml = async (path) => parseDocument(await readEpubDocument(epubPath, entries[path]), { xmlMode: true })

  const packagePath = findElement('rootfile', await readXml('META-INF/container.xml'))?.attribs['full-path']
  if (!packagePath) throw new Error('No package document')
  const packageDocument = await readXml(packagePath)

  const manifestById = new Map()
  for (const { attribs } of findElements('item', packageDocument)) {
    if (!attribs.id || !attribs.href) continue
    manifestById.set(attribs.id, {
      path: resolveLink(attribs.href, packagePath).path,
      type: attribs['media-type'],
      overlayId: attribs['media-overlay'],
      properties: attribs.properties?.split(/\s+/) || []
    })
  }

  // The overlays in reading order, each one once
  const overlayPaths = new Set()
  for (const { attribs } of findElements('itemref', packageDocument)) {
    const overlay = manifestById.get(manifestById.get(attribs.idref)?.overlayId)
    if (overlay) overlayPaths.add(overlay.path)
  }

  /** @type {{ entryName: string, time: number, path: string, fragment: string }[]} */
  const clips = []
  for (const overlayPath of overlayPaths) {
    for (const par of findElements('par', await readXml(overlayPath))) {
      const textSrc = findElement('text', par)?.attribs.src
      const audio = findElement('audio', par)
      if (!audio?.attribs.src) continue
      clips.push({
        entryName: resolveLink(audio.attribs.src, overlayPath).path,
        time: parseClock(audio.attribs.clipBegin),
        ...(textSrc ? resolveLink(textSrc, overlayPath) : { path: '', fragment: '' })
      })
    }
  }

  const entryNames = [...new Set(clips.map((clip) => clip.entryName))]
  // Storyteller numbers the audio in the order of the audiobook: `<file number>-<chapter number>`. The reading order can be wrong,
  //   because it sometimes matches a few sentences, e.g. of the acknowledgments, with the audio of another chapter.
  const getNumber = (name) => Path.posix.basename(name).match(/^(\d{5}-\d{5})\.\w+$/)?.[1]
  if (entryNames.every(getNumber)) entryNames.sort((a, b) => getNumber(a).localeCompare(getNumber(b)))
  if (!entryNames.length) return null
  if (entryNames.length > MAX_TRACKS) throw new Error(`It is split into ${entryNames.length} files`)

  const encryptedPaths = new Set()
  if (entries['META-INF/encryption.xml']) {
    // These links are relative to the root of the epub
    findElements('CipherReference', await readXml('META-INF/encryption.xml')).forEach(({ attribs }) => encryptedPaths.add(resolveLink(attribs.URI || '', 'root').path))
  }

  // An audiobook with parts missing is worse than none, so all of the audio has to be usable
  for (const name of entryNames) {
    const entry = entries[name]
    if (!entry) throw new Error(`"${name}" is missing`)
    if (!globals.SupportedAudioTypes.includes(Path.posix.extname(name).slice(1).toLowerCase())) throw new Error(`"${name}" is not a supported audio file`)
    if (isEncrypted(entry) || encryptedPaths.has(name)) throw new Error(`"${name}" is encrypted`)
  }

  // Clients name downloads after the file name, and match the text of the epub with it, so only change it when it is not unique
  const nameCounts = {}
  const getNameKey = (name) => Path.posix.basename(name, Path.posix.extname(name)).toLowerCase()
  entryNames.forEach((name) => (nameCounts[getNameKey(name)] = (nameCounts[getNameKey(name)] || 0) + 1))
  const tracks = entryNames.map((entryName) => ({
    entryName,
    filename: nameCounts[getNameKey(entryName)] === 1 ? Path.posix.basename(entryName) : entryName.replaceAll('/', '_'),
    size: entries[entryName].size,
    isCompressed: !isStored(entries[entryName])
  }))

  const firstClips = new Map()
  for (const clip of clips) {
    if (!firstClips.has(clip.path)) firstClips.set(clip.path, clip)
    const target = `${clip.path}#${clip.fragment}`
    if (!firstClips.has(target)) firstClips.set(target, clip)
  }
  const tableOfContents = await readTableOfContents(readXml, [...manifestById.values()]).catch((error) => {
    Logger.warn(`[epubAudio] Failed to read the table of contents of "${epubPath}"`, error.message)
    return []
  })
  const chapters = tableOfContents.flatMap(({ title, path, fragment }) => {
    const clip = firstClips.get(`${path}#${fragment}`) || firstClips.get(path)
    return title ? [{ title, entryName: clip?.entryName || null, time: clip?.time || 0 }] : []
  })

  return { tracks, chapters }
}

/**
 * Errors of the file system can be gone the next time, e.g. when a network drive is not available
 *
 * @param {Error} error
 * @returns {boolean}
 */
const isTemporaryError = (error) => /^E[A-Z0-9]+$/.test(error.code || '')
module.exports.isTemporaryError = isTemporaryError

/**
 * Get the audiobook in an epub. A damaged epub is handled as one without audio.
 *
 * @param {string} epubPath
 * @returns {Promise<EpubAudio|null>} null if there is no audio, or it can not be used
 * @throws when the epub can not be read now
 */
async function loadEpubAudio(epubPath) {
  if (Path.extname(epubPath).toLowerCase() !== '.epub') return null
  const stats = await fsPromises.stat(epubPath)
  if (!stats.isFile()) return null
  return getCached(epubAudioCache, epubPath, stats, () =>
    readEpubAudio(epubPath).catch((error) => {
      if (isTemporaryError(error)) throw error
      Logger.warn(`[epubAudio] Not using the audio in "${epubPath}": ${error.message}`)
      return null
    })
  )
}
module.exports.loadEpubAudio = loadEpubAudio

/**
 * Get the audiobook in an epub, or null if there is none that can be used now. Never throws.
 *
 * @param {string} epubPath
 * @returns {Promise<EpubAudio|null>}
 */
async function getEpubAudio(epubPath) {
  return loadEpubAudio(epubPath).catch((error) => {
    // Scans also look for epubs that were moved or removed
    if (error.code !== 'ENOENT') Logger.warn(`[epubAudio] Failed to read "${epubPath}": ${error.message}`)
    return null
  })
}
module.exports.getEpubAudio = getEpubAudio

/**
 * Get the chapters of the book from the audio in an epub. There is always one at the start of each track: clients need those
 * to match the text with an m4b made from the tracks.
 *
 * @param {EpubAudioChapter[]} epubChapters
 * @param {{ epubEntry: string, duration: number, metadata: { filename: string } }[]} audioFiles - in the order they are played
 * @returns {import('../models/Book').ChapterObject[]}
 */
function getEpubChapters(epubChapters, audioFiles) {
  let duration = 0
  const trackStarts = audioFiles.map((audioFile) => {
    const start = duration
    duration += audioFile.duration || 0
    return start
  })
  const startByEntry = new Map(audioFiles.map((audioFile, index) => [audioFile.epubEntry, trackStarts[index]]))

  const titleByStart = new Map()
  const starts = epubChapters.map(({ title, entryName, time }) => {
    if (!startByEntry.has(entryName)) return null
    let start = startByEntry.get(entryName) + time
    const nearest = trackStarts.reduce((a, b) => (Math.abs(b - start) < Math.abs(a - start) ? b : a))
    if (Math.abs(nearest - start) <= TRACK_START_TOLERANCE) start = nearest
    // Links to parts of a page that have no audio of their own get the time of the page
    if (start < duration && !titleByStart.has(start)) titleByStart.set(start, title)
    return start
  })

  // Storyteller can fail to match the text of a whole chapter. Use its title when it is clear which track it is.
  let previousStart = null
  let titlesWithoutStart = []
  epubChapters.forEach(({ title }, index) => {
    const start = starts[index]
    if (start === null) {
      titlesWithoutStart.push(title)
      return
    }
    if (previousStart !== null) {
      const untitled = trackStarts.filter((trackStart) => trackStart > previousStart && trackStart < start && !titleByStart.has(trackStart))
      if (untitled.length === titlesWithoutStart.length) untitled.forEach((trackStart, i) => titleByStart.set(trackStart, titlesWithoutStart[i]))
    }
    previousStart = start
    titlesWithoutStart = []
  })

  // The first chapter includes what comes before it in its track, e.g. the opening credits
  const firstTitled = Math.min(...titleByStart.keys())
  if (firstTitled > 0 && firstTitled < (audioFiles[0]?.duration || 0)) {
    titleByStart.set(0, titleByStart.get(firstTitled))
    titleByStart.delete(firstTitled)
  }
  // A track without a title continues the chapter before it
  const hasTitles = titleByStart.size > 0
  let previousTitle = null
  audioFiles.forEach(({ metadata }, index) => {
    const start = trackStarts[index]
    if (!titleByStart.has(start) && start < duration) titleByStart.set(start, (hasTitles && previousTitle) || Path.basename(metadata.filename, Path.extname(metadata.filename)))
    const end = trackStarts[index + 1] ?? duration
    const lastStart = Math.max(...[...titleByStart.keys()].filter((time) => time < end))
    previousTitle = titleByStart.get(lastStart)
  })

  const chapterStarts = [...titleByStart.keys()].sort((a, b) => a - b)
  return chapterStarts.map((start, index) => ({
    id: index,
    start,
    end: chapterStarts[index + 1] ?? duration,
    title: titleByStart.get(start)
  }))
}
module.exports.getEpubChapters = getEpubChapters

/**
 * Find the bytes of an audio file that is in an epub. Unpacks it if needed.
 *
 * @param {string} path
 * @returns {Promise<{ filePath: string, start: number, end: number, mtime: Date }|null>} filePath is the epub or an unpacked file. end is exclusive. null if the path is not in an epub.
 */
async function resolveEpubAudio(path) {
  for (const match of path.matchAll(/\.epub(?=\/)/gi)) {
    const epubPath = path.slice(0, match.index + match[0].length)
    const stats = await fsPromises.stat(epubPath).catch(() => null)
    // A folder can also be named like an epub
    if (!stats?.isFile()) continue

    const entries = await getCached(entriesCache, epubPath, stats, () => readEpubEntries(epubPath))
    const entryName = path.slice(epubPath.length + 1)
    const entry = entries[entryName]
    if (!entry) throw Object.assign(new Error(`File not found in epub "${path}"`), { code: 'ENOENT' })

    if (!isStored(entry)) return { filePath: await getUnpackedAudio(epubPath, stats, entry), start: 0, end: entry.size, mtime: stats.mtime }
    return { filePath: epubPath, ...(await getEntryRange(epubPath, entry)), mtime: stats.mtime }
  }
  return null
}
module.exports.resolveEpubAudio = resolveEpubAudio

/** ffmpeg only opens files inside other files from a concat list when this is allowed */
module.exports.FFMPEG_CONCAT_OPTIONS = ['-protocol_whitelist file,subfile,crypto,data']

/**
 * Get the input for ffmpeg or ffprobe to read an audio file, which can be in an epub
 *
 * @param {string} path
 * @returns {Promise<string>}
 */
async function getFfmpegInput(path) {
  const source = await resolveEpubAudio(path)
  return source ? `subfile,,start,${source.start},end,${source.end},,:${source.filePath}` : path
}
module.exports.getFfmpegInput = getFfmpegInput

/**
 * Send an audio file that is in an epub. Supports range requests like res.sendFile does, which players need to seek.
 *
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {string} path
 * @param {string} [downloadFilename] - set to send the file as an attachment
 * @returns {Promise<boolean>} false if nothing was sent because the path is not in an epub
 */
async function sendEpubAudio(req, res, path, downloadFilename = null) {
  let source
  /** @type {fsPromises.FileHandle} */
  let handle
  try {
    source = await resolveEpubAudio(path)
    if (!source) return false
    handle = await fsPromises.open(source.filePath, 'r').catch(async (error) => {
      if (error.code !== 'ENOENT') throw error
      // The cache was purged just now, so it has to be unpacked again
      source = await resolveEpubAudio(path)
      return fsPromises.open(source.filePath, 'r')
    })
  } catch (error) {
    Logger.error(`[epubAudio] Failed to find audio "${path}"`, error)
    res.sendStatus(error.code === 'ENOENT' ? 404 : 500)
    return true
  }

  try {
    await sendAudioSource(req, res, source, handle, path, downloadFilename)
  } catch (error) {
    // Players close the connection whenever they have enough
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE' && error.code !== 'ERR_STREAM_UNABLE_TO_PIPE') {
      Logger.error(`[epubAudio] Failed to send audio "${path}"`, error)
      res.destroy()
    }
  } finally {
    await handle.close().catch(() => {})
  }
  return true
}
module.exports.sendEpubAudio = sendEpubAudio

/**
 * @param {import('express').Request} req
 * @param {import('express').Response} res
 * @param {{ start: number, end: number, mtime: Date }} source
 * @param {fsPromises.FileHandle} handle - of the file that has the audio
 * @param {string} path
 * @param {string} [downloadFilename]
 */
async function sendAudioSource(req, res, source, handle, path, downloadFilename) {
  const size = source.end - source.start
  const etag = `"${size.toString(16)}-${source.start.toString(16)}-${source.mtime.getTime().toString(16)}"`
  const lastModified = source.mtime.toUTCString()
  if (downloadFilename) res.attachment(downloadFilename)
  res.set({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=0',
    'Content-Type': getAudioMimeTypeFromExtname(Path.extname(path)) || 'application/octet-stream',
    ETag: etag,
    'Last-Modified': lastModified
  })
  if (req.fresh) {
    res.status(304).end()
    return
  }

  let start = 0
  let end = size - 1
  const ifRange = req.headers['if-range']
  const ranges = !ifRange || ifRange === etag || ifRange === lastModified ? req.range(size, { combine: true }) : undefined
  if (ranges === -1) {
    res.set('Content-Range', `bytes */${size}`).sendStatus(416)
    return
  }
  // Like res.sendFile, answer a request for several ranges with the whole file
  if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
    start = ranges[0].start
    end = ranges[0].end
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${size}`)
  }
  res.set('Content-Length', String(end - start + 1))
  if (req.method === 'HEAD' || !size) {
    res.end()
    return
  }

  if (res.destroyed) return
  await pipeline(handle.createReadStream({ start: source.start + start, end: source.start + end, autoClose: false }), res)
}
