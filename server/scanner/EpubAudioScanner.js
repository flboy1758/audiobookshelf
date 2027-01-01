const crypto = require('crypto')
const Path = require('path')
const sequelize = require('sequelize')
const Logger = require('../Logger')
const Database = require('../Database')
const areEquivalent = require('../utils/areEquivalent')
const { loadEpubAudio, getEpubAudio, getEpubChapters, isTemporaryError } = require('../utils/epubAudio')
const { unpackEpubAudio, removeUnusedAudio } = require('../utils/epubAudioUnpacker')
const AudioFileScanner = require('./AudioFileScanner')

/**
 * @typedef {import('../models/Book').AudioFileObject} AudioFileObject
 * @typedef {import('../models/Book').ChapterObject} ChapterObject
 */

const PROBE_BATCH_SIZE = 32
/** Chapters embedded in audio files are rounded */
const CHAPTER_TIME_TOLERANCE = 0.01
/** Increase this when more epubs can be used for their audio, to check the existing ones again */
const EPUB_AUDIO_VERSION = 2

/**
 * Makes the audio in the epub of a book its audio files. Only for books that have no audio files of their own.
 */
class EpubAudioScanner {
  /**
   * @param {string} epubPath
   * @returns {Promise<boolean>} false if the epub can not be read now
   */
  async hasAudio(epubPath) {
    return !!(await getEpubAudio(epubPath))
  }

  /**
   * Unlike !hasAudio this is false if the epub can not be read now, e.g. because a network drive is not available
   *
   * @param {string} epubPath
   * @returns {Promise<boolean>}
   */
  async hasNoAudio(epubPath) {
    try {
      return !(await loadEpubAudio(epubPath))
    } catch (error) {
      Logger.warn(`[EpubAudioScanner] Failed to check "${epubPath}" for audio: ${error.message}`)
      return false
    }
  }

  /**
   * Whether the epubs of a library item that did not change still have to be checked for audio. This is needed once for books
   * that were added by older versions, and again when the last check failed.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {import('./LibraryItemScanData')} libraryItemData
   * @returns {Promise<boolean>} true if the book has to be scanned again
   */
  async needsScan(libraryItem, libraryItemData) {
    if (libraryItem.mediaType !== 'book' || libraryItemData.audioLibraryFiles.length || libraryItem.extraData?.epubAudioVersion === EPUB_AUDIO_VERSION) return false
    const epubPaths = libraryItemData.ebookLibraryFiles.map((lf) => lf.metadata.path).filter((path) => Path.extname(path).toLowerCase() === '.epub')
    if (!epubPaths.length) return false

    try {
      for (const epubPath of epubPaths) {
        if (await loadEpubAudio(epubPath)) return true
      }
    } catch (error) {
      Logger.warn(`[EpubAudioScanner] Failed to check "${libraryItem.path}" for audio, trying again in the next scan: ${error.message}`)
      return false
    }
    await libraryItem.update({ extraData: { ...libraryItem.extraData, epubAudioVersion: EPUB_AUDIO_VERSION } }, { silent: true })
    return false
  }

  /**
   * Get the audio files for the ebook of a book
   *
   * @typedef EpubAudioScanResult
   * @property {AudioFileObject[]} audioFiles - empty if there is no audio
   * @property {ChapterObject[]} chapters
   * @property {boolean} isComplete - false if it failed for a reason that can be gone the next time
   *
   * @param {import('../models/Book').EBookFileObject|null} ebookFile
   * @param {AudioFileObject[]} [existingAudioFiles] - the result of the last scan, returned as it is when nothing changed
   * @param {Object} [extraData] - of the library item
   * @returns {Promise<EpubAudioScanResult>}
   */
  async scan(ebookFile, existingAudioFiles = [], extraData = null) {
    const none = { audioFiles: [], chapters: [], isComplete: true }
    if (ebookFile?.ebookFormat !== 'epub') return none
    const { path: epubPath, mtimeMs, ctimeMs, birthtimeMs } = ebookFile.metadata

    try {
      const epubAudio = await loadEpubAudio(epubPath)
      if (!epubAudio) return none

      const tracks = this.applyTrackEdits(epubAudio.tracks, existingAudioFiles.length ? existingAudioFiles : extraData?.epubEdits?.tracks || [])
      const existingByEntry = new Map(existingAudioFiles.map((af) => [af.epubEntry, af]))
      const getUnchanged = ({ entryName, size }) => {
        const audioFile = existingByEntry.get(entryName)
        return audioFile?.metadata.mtimeMs === mtimeMs && audioFile.metadata.size === size ? audioFile : null
      }

      const newTracks = tracks.filter((track) => !getUnchanged(track))
      const compressedEntryNames = newTracks.filter((track) => track.isCompressed).map((track) => track.entryName)
      if (compressedEntryNames.length) await unpackEpubAudio(epubPath, compressedEntryNames)

      const probedByEntry = new Map()
      for (let i = 0; i < newTracks.length; i += PROBE_BATCH_SIZE) {
        await Promise.all(
          newTracks.slice(i, i + PROBE_BATCH_SIZE).map(async (track) => {
            const metadata = { filename: track.filename, ext: Path.extname(track.filename), path: `${epubPath}/${track.entryName}`, relPath: track.filename, size: track.size, mtimeMs, ctimeMs, birthtimeMs }
            // Identifies the track in the urls of this book. Inodes are numbers, so this is never the same as one.
            const ino = `epub${crypto.createHash('sha1').update(track.entryName).digest('hex').slice(0, 16)}`
            probedByEntry.set(track.entryName, await AudioFileScanner.scan(null, { ino, metadata }, null))
          })
        )
      }
      // The tracks after one that is left out would start at the wrong time
      if ([...probedByEntry.values()].some((audioFile) => !audioFile?.duration)) {
        Logger.warn(`[EpubAudioScanner] Not using the audio in "${epubPath}" because some of it is not valid`)
        return { ...none, isComplete: false }
      }

      const audioFiles = tracks.map((track) => {
        const unchanged = getUnchanged(track)
        const audioFile = unchanged || probedByEntry.get(track.entryName).toJSON()
        const { entryName, index, exclude, manuallyVerified } = track
        // The path of the epub can be different
        const metadata = unchanged ? { ...audioFile.metadata, path: `${epubPath}/${entryName}` } : audioFile.metadata
        return { ...audioFile, metadata, index, exclude, manuallyVerified, epubEntry: entryName }
      })
      return {
        audioFiles: areEquivalent(audioFiles, existingAudioFiles) ? existingAudioFiles : audioFiles,
        chapters: this.getChapters(epubAudio, audioFiles),
        isComplete: true
      }
    } catch (error) {
      Logger.error(`[EpubAudioScanner] Not using the audio in "${epubPath}": ${error.message}`)
      // Keep what is known about the epub when it can only not be read now, e.g. because a network drive is not available
      const isSameEpub = existingAudioFiles.some((af) => af.metadata.path.startsWith(`${epubPath}/`) && af.metadata.mtimeMs === mtimeMs)
      if (isTemporaryError(error) && isSameEpub) return { audioFiles: existingAudioFiles, chapters: extraData?.epubChapters || [], isComplete: false }
      return { ...none, isComplete: !isTemporaryError(error) }
    }
  }

  /**
   * Put tracks in the order that a user chose, without the ones the user excluded
   *
   * @param {import('../utils/epubAudio').EpubAudioTrack[]} tracks
   * @param {{ epubEntry: string, index: number, exclude: boolean, manuallyVerified: boolean }[]} edits - only used if a user edited them
   */
  applyTrackEdits(tracks, edits) {
    const editByEntry = new Map(edits.some((edit) => edit.manuallyVerified) ? edits.map((edit) => [edit.epubEntry, edit]) : [])
    const getEdit = (track) => editByEntry.get(track.entryName)
    const excluded = tracks.filter((track) => getEdit(track)?.exclude)
    const included = tracks.filter((track) => !getEdit(track)?.exclude)
    // Tracks that are new in the epub go last
    if (editByEntry.size) included.sort((a, b) => (getEdit(a)?.index ?? tracks.length + 1) - (getEdit(b)?.index ?? tracks.length + 1))
    return [...excluded.map((track) => ({ ...track, index: -1, exclude: true, manuallyVerified: true })), ...included.map((track, i) => ({ ...track, index: i + 1, exclude: false, manuallyVerified: !!getEdit(track)?.manuallyVerified }))]
  }

  /**
   * Remove the unpacked audio of books that were removed, or have audio files now
   */
  async removeUnusedAudio() {
    const books = await Database.bookModel.findAll({
      attributes: ['ebookFile'],
      where: sequelize.where(sequelize.fn('instr', sequelize.col('audioFiles'), '"epubEntry"'), { [sequelize.Op.gt]: 0 }),
      raw: true
    })
    const ebookFiles = books.map(({ ebookFile }) => (typeof ebookFile === 'string' ? JSON.parse(ebookFile) : ebookFile))
    await removeUnusedAudio(ebookFiles.filter(Boolean).map((ebookFile) => ebookFile.metadata.path))
  }

  /**
   * @param {import('../utils/epubAudio').EpubAudio} epubAudio
   * @param {AudioFileObject[]} audioFiles
   * @returns {ChapterObject[]}
   */
  getChapters(epubAudio, audioFiles) {
    return getEpubChapters(
      epubAudio.chapters,
      audioFiles.filter((af) => !af.exclude)
    )
  }

  /**
   * Whether the chapters of a book are the ones that were made from these audio files, and not edited by a user
   *
   * @param {import('../models/Book')} book
   * @param {AudioFileObject[]} audioFiles
   * @param {Object} [extraData] - of the library item
   * @returns {boolean}
   */
  hasChaptersOfAudioFiles(book, audioFiles, extraData) {
    let chapters = []
    if (audioFiles[0]?.epubEntry) chapters = extraData?.epubChapters || []
    else if (audioFiles.length) chapters = AudioFileScanner.getBookChaptersFromAudioFiles(book.title, audioFiles, { addLog: () => {} })

    const bookChapters = book.chapters || []
    const isSameTime = (a, b) => Math.abs(a - b) <= CHAPTER_TIME_TOLERANCE
    return bookChapters.length === chapters.length && bookChapters.every((chapter, i) => chapter.title === chapters[i].title && isSameTime(chapter.start, chapters[i].start) && isSameTime(chapter.end, chapters[i].end))
  }

  /**
   * Get what else changes when a book starts or stops using the audio in its epub. Keeps what a user edited, also while the book
   * uses audio files. Call this before updating the book.
   *
   * @param {import('../models/Book')} book
   * @param {AudioFileObject[]} previousAudioFiles
   * @param {EpubAudioScanResult} epubAudio
   * @param {Object} [extraData] - of the library item
   * @returns {{ replaceChapters: boolean, chapters: ChapterObject[], extraData: Object }} replaceChapters is false if the book has chapters to keep
   */
  getChanges(book, previousAudioFiles, epubAudio, extraData) {
    const { epubChapters, epubEdits, ...otherData } = extraData || {}
    const hadEpubAudio = previousAudioFiles.some((af) => af.epubEntry)
    const replaceChapters = this.hasChaptersOfAudioFiles(book, previousAudioFiles, extraData)

    if (!epubAudio.audioFiles.length) {
      let edits = epubEdits
      if (hadEpubAudio) {
        edits = {}
        if (!replaceChapters) edits.chapters = book.chapters
        if (previousAudioFiles.some((af) => af.manuallyVerified)) edits.tracks = previousAudioFiles.map(({ epubEntry, index, exclude, manuallyVerified }) => ({ epubEntry, index, exclude, manuallyVerified }))
      }
      return { replaceChapters, chapters: [], extraData: edits && Object.keys(edits).length ? { ...otherData, epubEdits: edits } : otherData }
    }

    // An m4b made from the epub has the edited chapters too, so they do not look edited while it is used
    const duration = epubAudio.audioFiles.reduce((total, af) => total + (af.exclude ? 0 : af.duration), 0)
    const savedChapters = Math.abs((epubEdits?.chapters?.at(-1)?.end ?? Infinity) - duration) <= 1 ? epubEdits.chapters : null
    return { replaceChapters, chapters: savedChapters || epubAudio.chapters, extraData: { ...otherData, epubChapters: epubAudio.chapters } }
  }

  /**
   * Remember whether the epub was checked for audio. Does not save the library item.
   *
   * @param {Object} extraData - of the library item
   * @param {EpubAudioScanResult} epubAudio
   * @returns {Object}
   */
  setChecked(extraData, epubAudio) {
    const { epubAudioVersion, ...otherData } = extraData || {}
    return epubAudio.isComplete ? { ...otherData, epubAudioVersion: EPUB_AUDIO_VERSION } : otherData
  }

  /**
   * Update the audio of a book after one of its files was removed, or another ebook was chosen. Does not save the book or library item.
   *
   * @param {import('../models/LibraryItem')} libraryItem - with media
   * @param {AudioFileObject[]} previousAudioFiles - of the book before the change
   * @returns {Promise<boolean>} true if the audio changed between the epub and audio files
   */
  async updateLibraryItem(libraryItem, previousAudioFiles) {
    const book = libraryItem.media
    const otherAudioFiles = book.audioFiles.filter((af) => !af.epubEntry)
    const existingAudioFiles = previousAudioFiles.filter((af) => af.epubEntry)
    const epubAudio = otherAudioFiles.length ? { audioFiles: [], chapters: [], isComplete: true } : await this.scan(book.ebookFile, existingAudioFiles, libraryItem.extraData)
    if (epubAudio.audioFiles === existingAudioFiles || (!epubAudio.audioFiles.length && !existingAudioFiles.length)) return false

    const { replaceChapters, chapters, extraData } = this.getChanges(book, previousAudioFiles, epubAudio, libraryItem.extraData)
    if (replaceChapters) {
      book.chapters = chapters
      book.changed('chapters', true)
    }
    book.audioFiles = [...otherAudioFiles, ...epubAudio.audioFiles]
    book.changed('audioFiles', true)
    book.duration = book.includedAudioFiles.reduce((total, af) => total + (af.duration || 0), 0)
    libraryItem.extraData = this.setChecked(extraData, epubAudio)
    libraryItem.changed('extraData', true)
    return true
  }
}
module.exports = new EpubAudioScanner()
