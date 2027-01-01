const fs = require('fs')
const fsPromises = require('fs/promises')
const zlib = require('zlib')
const { Transform } = require('stream')
const { pipeline } = require('stream/promises')
const StreamZip = require('../libs/nodeStreamZip')

const LOCAL_HEADER_SIZE = 30
const LOCAL_HEADER_SIGNATURE = 0x04034b50
const FLAG_ENCRYPTED = 0x1
const METHOD_STORED = 0
const METHOD_DEFLATED = 8

/**
 * @typedef EpubEntry
 * @property {string} name
 * @property {number} offset - of the local header
 * @property {number} size
 * @property {number} compressedSize
 * @property {number} method
 * @property {number} flags
 * @property {number} crc
 */

/**
 * @param {EpubEntry} entry
 * @returns {boolean}
 */
const isEncrypted = (entry) => !!(entry.flags & FLAG_ENCRYPTED)
module.exports.isEncrypted = isEncrypted

/**
 * @param {EpubEntry} entry
 * @returns {boolean}
 */
const isStored = (entry) => entry.method === METHOD_STORED
module.exports.isStored = isStored

/**
 * Get the files in an epub. Nothing is unpacked.
 *
 * @param {string} epubPath
 * @returns {Promise<Record<string, EpubEntry>>}
 * @throws when it is not a valid zip
 */
async function readEpubEntries(epubPath) {
  // The library leaves the file open when it is not a valid zip, so open it here
  const handle = await fsPromises.open(epubPath, 'r')
  try {
    const zip = new StreamZip.async({ fd: handle.fd })
    return await zip.entries()
  } finally {
    await handle.close()
  }
}
module.exports.readEpubEntries = readEpubEntries

/**
 * Get the bytes of the epub that hold a file, as it is stored
 *
 * @param {string} epubPath
 * @param {EpubEntry} entry
 * @returns {Promise<{ start: number, end: number }>} end is exclusive
 */
async function getEntryRange(epubPath, entry) {
  const handle = await fsPromises.open(epubPath, 'r')
  try {
    // The name and extra field can have other lengths here than in the central directory
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(LOCAL_HEADER_SIZE), 0, LOCAL_HEADER_SIZE, entry.offset)
    if (bytesRead !== LOCAL_HEADER_SIZE || buffer.readUInt32LE(0) !== LOCAL_HEADER_SIGNATURE) throw new Error(`"${entry.name}" is damaged`)
    const start = entry.offset + LOCAL_HEADER_SIZE + buffer.readUInt16LE(26) + buffer.readUInt16LE(28)
    return { start, end: start + entry.compressedSize }
  } finally {
    await handle.close()
  }
}
module.exports.getEntryRange = getEntryRange

/**
 * Unpack a compressed file to a stream
 *
 * @param {string} epubPath
 * @param {EpubEntry} entry
 * @param {import('stream').Writable} output
 * @throws when the file is damaged
 */
async function unpackEntry(epubPath, entry, output) {
  if (entry.method !== METHOD_DEFLATED) throw new Error(`"${entry.name}" has an unsupported compression method`)

  const { start, end } = await getEntryRange(epubPath, entry)
  let size = 0
  let crc = 0
  const verify = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length
      crc = zlib.crc32(chunk, crc)
      callback(null, chunk)
    },
    flush(callback) {
      callback(size === entry.size && crc === entry.crc ? null : new Error(`"${entry.name}" is damaged`))
    }
  })
  await pipeline(fs.createReadStream(epubPath, { start, end: end - 1 }), zlib.createInflateRaw(), verify, output)
}
module.exports.unpackEntry = unpackEntry

/**
 * Read a text, timing or metadata file
 *
 * @param {string} epubPath
 * @param {EpubEntry|undefined} entry
 * @returns {Promise<string>}
 */
async function readEpubDocument(epubPath, entry) {
  if (!entry) throw new Error('A required file is missing')
  const zip = new StreamZip.async({ file: epubPath })
  try {
    const data = await zip.entryData(entry.name)
    return data.toString('utf8')
  } finally {
    await zip.close()
  }
}
module.exports.readEpubDocument = readEpubDocument
