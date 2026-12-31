const fsPromises = require('fs/promises')
const Path = require('path')
const { Readable } = require('stream')
const { Parser } = require('htmlparser2')
const StreamZip = require('../libs/nodeStreamZip')

const LOCAL_HEADER_SIZE = 30
const CENTRAL_HEADER_SIZE = 46
const END_RECORD_SIZE = 22
const READ_SIZE = 256 * 1024
const MAX_UINT16 = 0xffff
const MAX_UINT32 = 0xffffffff
/** Sizes follow the data instead of being in the local header */
const FLAG_DATA_DESCRIPTOR = 0x8
const FLAG_UTF8_NAME = 0x800
/** 1980-01-01, the earliest date a zip can hold */
const DOS_DATE = 0x21

/**
 * Get the paths of the audio files that a media overlay (SMIL) file plays
 *
 * @param {string} smil
 * @param {string} smilPath - path of the SMIL file in the epub, which its links are relative to
 * @returns {string[]}
 */
function getOverlayAudioPaths(smil, smilPath) {
  const paths = new Set()
  const parser = new Parser(
    {
      onopentag(name, attributes) {
        if (name.split(':').pop() !== 'audio' || !attributes.src) return
        const href = decodeURIComponent(attributes.src.split(/[?#]/)[0])
        paths.add(Path.posix.join(Path.posix.dirname(smilPath), href))
      }
    },
    { xmlMode: true }
  )
  parser.end(smil)
  return [...paths]
}

/**
 * @param {{ entry: Object, name: Buffer }} file
 * @param {number|null} localHeaderOffset - offset for a central directory header, null for a local header
 * @returns {Buffer}
 */
function createZipHeader({ entry, name }, localHeaderOffset = null) {
  const isCentral = localHeaderOffset !== null
  const header = Buffer.alloc(isCentral ? CENTRAL_HEADER_SIZE : LOCAL_HEADER_SIZE)
  let offset = header.writeUInt32LE(isCentral ? 0x02014b50 : 0x04034b50, 0)
  if (isCentral) offset = header.writeUInt16LE(20, offset) // Version made by
  offset = header.writeUInt16LE(20, offset) // Version needed
  offset = header.writeUInt16LE((entry.flags & ~FLAG_DATA_DESCRIPTOR) | FLAG_UTF8_NAME, offset)
  offset = header.writeUInt16LE(entry.method, offset)
  offset = header.writeUInt16LE(0, offset) // Time
  offset = header.writeUInt16LE(DOS_DATE, offset)
  offset = header.writeUInt32LE(entry.crc, offset)
  offset = header.writeUInt32LE(entry.compressedSize, offset)
  offset = header.writeUInt32LE(entry.size, offset)
  header.writeUInt16LE(name.length, offset)
  if (isCentral) header.writeUInt32LE(localHeaderOffset, 42)
  return Buffer.concat([header, name])
}

/**
 * @param {number} count
 * @param {number} directorySize
 * @param {number} directoryOffset
 * @returns {Buffer}
 */
function createZipEndRecord(count, directorySize, directoryOffset) {
  const record = Buffer.alloc(END_RECORD_SIZE)
  record.writeUInt32LE(0x06054b50, 0)
  record.writeUInt16LE(count, 8)
  record.writeUInt16LE(count, 10)
  record.writeUInt32LE(directorySize, 12)
  record.writeUInt32LE(directoryOffset, 16)
  return record
}

/**
 * Copy the files as they are, without decompressing them
 *
 * @param {string} epubPath
 * @param {{ entry: Object, name: Buffer }[]} files
 */
async function* generateZip(epubPath, files) {
  const handle = await fsPromises.open(epubPath, 'r')
  try {
    const read = async (position, length) => {
      const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(length), 0, length, position)
      if (bytesRead !== length) throw new Error(`Unexpected end of epub "${epubPath}"`)
      return buffer
    }

    const directory = []
    let written = 0
    for (const file of files) {
      const { entry } = file
      directory.push(createZipHeader(file, written))
      const header = createZipHeader(file)
      yield header
      written += header.length + entry.compressedSize

      // The name and extra field can have other lengths here than in the central directory
      const sourceHeader = await read(entry.offset, LOCAL_HEADER_SIZE)
      let position = entry.offset + LOCAL_HEADER_SIZE + sourceHeader.readUInt16LE(26) + sourceHeader.readUInt16LE(28)
      const end = position + entry.compressedSize
      while (position < end) {
        const chunk = await read(position, Math.min(READ_SIZE, end - position))
        position += chunk.length
        yield chunk
      }
    }

    const directoryData = Buffer.concat(directory)
    yield directoryData
    yield createZipEndRecord(files.length, directoryData.length, written)
  } finally {
    await handle.close()
  }
}

/**
 * Create a copy of an epub without the audio of its media overlays. The text and the overlays, which hold the timing of each
 * sentence, are kept. Read-along epubs contain the whole audiobook, which a client that plays the audio tracks does not need.
 *
 * @param {string} epubPath
 * @returns {Promise<{ size: number, createStream: () => Readable }|null>} null if there is no such audio
 */
async function getEpubWithoutOverlayAudio(epubPath) {
  const zip = new StreamZip.async({ file: epubPath })
  let entries
  const audioPaths = new Set()
  try {
    entries = Object.values(await zip.entries())
    for (const entry of entries) {
      if (Path.posix.extname(entry.name).toLowerCase() !== '.smil') continue
      const smil = await zip.entryData(entry)
      getOverlayAudioPaths(smil.toString('utf8'), entry.name).forEach((path) => audioPaths.add(path))
    }
  } finally {
    await zip.close()
  }

  // In file order, because the mimetype file has to stay first
  const kept = entries.filter((entry) => !audioPaths.has(entry.name)).sort((a, b) => a.offset - b.offset)
  if (kept.length === entries.length) return null

  const files = kept.map((entry) => ({ entry, name: Buffer.from(entry.name, 'utf8') }))
  const size = files.reduce((total, { entry, name }) => total + LOCAL_HEADER_SIZE + CENTRAL_HEADER_SIZE + name.length * 2 + entry.compressedSize, END_RECORD_SIZE)
  if (files.length >= MAX_UINT16 || size >= MAX_UINT32 || files.some(({ entry }) => entry.size >= MAX_UINT32)) {
    throw new Error('Epub is too large to copy without its audio')
  }
  if (kept.some((entry) => entry.name.includes('\ufffd'))) {
    throw new Error('Epub has file names that are not UTF-8')
  }

  return { size, createStream: () => Readable.from(generateZip(epubPath, files), { objectMode: false }) }
}
module.exports.getEpubWithoutOverlayAudio = getEpubWithoutOverlayAudio
