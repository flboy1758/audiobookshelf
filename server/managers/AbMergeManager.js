const crypto = require('crypto')
const Path = require('path')
const fsPromises = require('fs/promises')
const fs = require('../libs/fsExtra')
const Logger = require('../Logger')
const Database = require('../Database')
const TaskManager = require('./TaskManager')
const Task = require('../objects/Task')
const ffmpegHelpers = require('../utils/ffmpegHelpers')
const Ffmpeg = require('../libs/fluentFfmpeg')
const SocketAuthority = require('../SocketAuthority')
const { isWritable, copyToExisting, filePathToPOSIX } = require('../utils/fileUtils')
const Watcher = require('../Watcher')
const LibraryItemScanner = require('../scanner/LibraryItemScanner')
const TrackProgressMonitor = require('../objects/TrackProgressMonitor')

/**
 * @typedef AbMergeEncodeOptions
 * @property {string} codec
 * @property {string} channels
 * @property {string} bitrate
 */

/**
 * Rename a file, without replacing a file that has the new name
 *
 * @param {string} path
 * @param {string} newPath
 * @throws when there is a file with the new name
 */
async function renameToNew(path, newPath) {
  try {
    // Unlike a rename, this fails when the file exists, even if it was added just now
    await fsPromises.link(path, newPath)
  } catch (error) {
    if (error.code === 'EEXIST') throw error
    // Not every file system has hard links
    if (await fs.pathExists(newPath)) throw new Error(`"${newPath}" already exists`)
    await fsPromises.rename(path, newPath)
    return
  }
  await fsPromises.unlink(path).catch((error) => Logger.warn(`[AbMergeManager] Failed to remove "${path}"`, error))
}

/**
 * Move an epub to another folder. It can be a symbolic link that is relative to its folder.
 *
 * @param {string} path
 * @param {string} newPath
 */
async function moveEpub(path, newPath) {
  const stats = await fsPromises.lstat(path)
  const target = stats.isSymbolicLink() ? await fsPromises.readlink(path) : null
  if (await fs.pathExists(newPath)) throw new Error(`"${newPath}" already exists`)
  if (target === null || Path.isAbsolute(target)) {
    await fsPromises.rename(path, newPath)
    return
  }
  await fsPromises.symlink(Path.relative(Path.dirname(newPath), Path.resolve(Path.dirname(path), target)), newPath)
  await fsPromises.unlink(path)
}

class AbMergeManager {
  constructor() {
    this.itemsCacheDir = Path.join(global.MetadataPath, 'cache/items')

    /** @type {Task[]} */
    this.pendingTasks = []
  }

  /**
   *
   * @param {string} libraryItemId
   * @returns {Task|null}
   */
  getPendingTaskByLibraryItemId(libraryItemId) {
    return this.pendingTasks.find((t) => t.task.data.libraryItemId === libraryItemId)
  }

  /**
   * Cancel and fail running task
   *
   * @param {Task} task
   * @returns {Promise<void>}
   */
  cancelEncode(task) {
    const taskFailedString = {
      text: 'Task canceled by user',
      key: 'MessageTaskCanceledByUser'
    }
    task.setFailed(taskFailedString)
    return this.removeTask(task, true)
  }

  /**
   * Get where to put the m4b. It replaces audio files, but an epub with audio is kept next to it.
   * An epub in the root of the library folder is moved to a new folder with the m4b, because files in the root are separate items.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {{ targetDir: string, targetFilename: string }}
   */
  getTarget(libraryItem) {
    if (!libraryItem.isFile) return { targetDir: libraryItem.path, targetFilename: Path.basename(libraryItem.path) + '.m4b' }
    const baseName = Path.basename(libraryItem.path, Path.extname(libraryItem.path))
    const libraryItemDir = Path.dirname(libraryItem.path)
    return { targetDir: libraryItem.media.hasEpubAudio ? Path.join(libraryItemDir, baseName) : libraryItemDir, targetFilename: baseName + '.m4b' }
  }

  /**
   * Whether this is an m4b that was being copied when the server stopped
   *
   * @param {string} filename
   * @returns {boolean}
   */
  isPartFile(filename) {
    return /^\.abs-m4b-[0-9a-f-]{36}\.tmp$/.test(filename)
  }

  /**
   * Check that making an m4b from an epub does not overwrite anything
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @returns {Promise<string|null>} error message
   */
  async getTargetError(libraryItem) {
    if (!libraryItem.media.hasEpubAudio) return null
    const { targetDir, targetFilename } = this.getTarget(libraryItem)
    if (await fs.pathExists(Path.join(targetDir, targetFilename))) return `"${targetFilename}" already exists`
    if (!libraryItem.isFile) return null

    // The folder can be another book, unless it is only left over because the server stopped while adding the m4b
    const files = await fsPromises.readdir(targetDir).catch((error) => (error.code === 'ENOENT' ? [] : [error.code]))
    return files.some((file) => !this.isPartFile(file)) ? `"${Path.basename(targetDir)}" already exists` : null
  }

  /**
   *
   * @param {string} userId
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {AbMergeEncodeOptions} [options={}]
   */
  async startAudiobookMerge(userId, libraryItem, options = {}) {
    const task = new Task()

    const { targetDir, targetFilename } = this.getTarget(libraryItem)
    const itemCachePath = Path.join(this.itemsCacheDir, libraryItem.id)
    const tempFilepath = Path.join(itemCachePath, targetFilename)
    const ffmetadataPath = Path.join(itemCachePath, 'ffmetadata.txt')
    const libraryItemDir = libraryItem.isFile ? Path.dirname(libraryItem.path) : libraryItem.path
    const taskData = {
      libraryItemId: libraryItem.id,
      libraryItemDir,
      userId,
      originalTrackPaths: libraryItem.media.includedAudioFiles.map((t) => t.metadata.path),
      inos: libraryItem.media.includedAudioFiles.map((f) => f.ino),
      tempFilepath,
      targetFilename,
      targetFilepath: Path.join(targetDir, targetFilename),
      itemCachePath,
      ffmetadataObject: ffmpegHelpers.getFFMetadataObject(libraryItem, 1),
      chapters: libraryItem.media.chapters?.map((c) => ({ ...c })),
      coverPath: libraryItem.media.coverPath,
      ffmetadataPath,
      duration: libraryItem.media.duration,
      encodeOptions: options
    }

    const taskTitleString = {
      text: 'Encoding M4b',
      key: 'MessageTaskEncodingM4b'
    }
    const taskDescriptionString = {
      text: `Encoding audiobook "${libraryItem.media.title}" into a single m4b file.`,
      key: 'MessageTaskEncodingM4bDescription',
      subs: [libraryItem.media.title]
    }
    task.setData('encode-m4b', taskTitleString, taskDescriptionString, false, taskData)
    TaskManager.addTask(task)
    // From here on, another encode of this item is refused
    this.pendingTasks.push({
      id: task.id,
      task
    })
    Logger.info(`Start m4b encode for ${libraryItem.id} - TaskId: ${task.id}`)

    this.runAudiobookMerge(libraryItem, task, options || {})
  }

  /**
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {Task} task
   * @param {AbMergeEncodeOptions} encodingOptions
   */
  async runAudiobookMerge(libraryItem, task, encodingOptions) {
    // Make sure the target directory is writable
    if (!(await isWritable(task.data.libraryItemDir))) {
      Logger.error(`[AbMergeManager] Target directory is not writable: ${task.data.libraryItemDir}`)
      const taskFailedString = {
        text: 'Target directory is not writable',
        key: 'MessageTaskTargetDirectoryNotWritable'
      }
      task.setFailed(taskFailedString)
      this.removeTask(task, true)
      return
    }

    try {
      await fs.ensureDir(task.data.itemCachePath)
    } catch (error) {
      Logger.error(`[AbMergeManager] Failed to create folder "${task.data.itemCachePath}"`, error)
      task.setFailed({ text: 'Failed to write metadata file', key: 'MessageTaskFailedToWriteMetadataFile' })
      this.removeTask(task, true)
      return
    }

    // Create ffmetadata file
    if (!(await ffmpegHelpers.writeFFMetadataFile(task.data.ffmetadataObject, task.data.chapters, task.data.ffmetadataPath))) {
      Logger.error(`[AudioMetadataManager] Failed to write ffmetadata file for audiobook "${task.data.libraryItemId}"`)
      const taskFailedString = {
        text: 'Failed to write metadata file',
        key: 'MessageTaskFailedToWriteMetadataFile'
      }
      task.setFailed(taskFailedString)
      this.removeTask(task, true)
      return
    }

    // Canceled before encoding started
    if (task.isFinished) return

    const encodeFraction = 0.95
    const embedFraction = 1 - encodeFraction
    try {
      const trackProgressMonitor = new TrackProgressMonitor(
        libraryItem.media.includedAudioFiles.map((t) => t.duration),
        (trackIndex) => SocketAuthority.adminEmitter('track_started', { libraryItemId: libraryItem.id, ino: task.data.inos[trackIndex] }),
        (trackIndex, progressInTrack, taskProgress) => {
          SocketAuthority.adminEmitter('track_progress', { libraryItemId: libraryItem.id, ino: task.data.inos[trackIndex], progress: progressInTrack })
          SocketAuthority.adminEmitter('task_progress', { libraryItemId: libraryItem.id, progress: taskProgress * encodeFraction })
        },
        (trackIndex) => SocketAuthority.adminEmitter('track_finished', { libraryItemId: libraryItem.id, ino: task.data.inos[trackIndex] })
      )
      task.data.ffmpeg = new Ffmpeg()
      await ffmpegHelpers.mergeAudioFiles(libraryItem.media.includedAudioFiles, task.data.duration, task.data.itemCachePath, task.data.tempFilepath, encodingOptions, (progress) => trackProgressMonitor.update(progress), task.data.ffmpeg)
      delete task.data.ffmpeg
      trackProgressMonitor.finish()
    } catch (error) {
      if (error.message === 'FFMPEG_CANCELED') {
        Logger.info(`[AbMergeManager] Task cancelled ${task.id}`)
      } else {
        Logger.error(`[AbMergeManager] mergeAudioFiles failed`, error)
        const taskFailedString = {
          text: 'Failed to merge audio files',
          key: 'MessageTaskFailedToMergeAudioFiles'
        }
        task.setFailed(taskFailedString)
        this.removeTask(task, true)
      }
      return
    }

    // Write metadata to merged file
    try {
      task.data.ffmpeg = new Ffmpeg()
      await ffmpegHelpers.addCoverAndMetadataToFile(
        task.data.tempFilepath,
        task.data.coverPath,
        task.data.ffmetadataPath,
        1,
        'audio/mp4',
        (progress) => {
          Logger.debug(`[AbMergeManager] Embedding metadata progress: ${100 * encodeFraction + progress * embedFraction}`)
          SocketAuthority.adminEmitter('task_progress', { libraryItemId: libraryItem.id, progress: 100 * encodeFraction + progress * embedFraction })
        },
        task.data.ffmpeg
      )
      delete task.data.ffmpeg
    } catch (error) {
      if (error.message === 'FFMPEG_CANCELED') {
        Logger.info(`[AbMergeManager] Task cancelled ${task.id}`)
      } else {
        Logger.error(`[AbMergeManager] Failed to embed metadata in file "${task.data.tempFilepath}"`)
        const taskFailedString = {
          text: `Failed to embed metadata in file ${Path.basename(task.data.tempFilepath)}`,
          key: 'MessageTaskFailedToEmbedMetadataInFile',
          subs: [Path.basename(task.data.tempFilepath)]
        }
        task.setFailed(taskFailedString)
        this.removeTask(task, true)
      }
      return
    }

    if (libraryItem.media.hasEpubAudio) {
      // Canceled just after encoding finished
      if (task.isFinished) return
      task.data.isAddingM4b = true
      try {
        await this.addM4bToEpub(libraryItem, task.data.tempFilepath, task.data.targetFilepath)
        task.setFinished()
      } catch (error) {
        Logger.error(`[AbMergeManager] Failed to add m4b "${task.data.targetFilepath}"`, error)
        const taskFailedString = {
          text: 'Failed to move m4b file',
          key: 'MessageTaskFailedToMoveM4bFile'
        }
        task.setFailed(taskFailedString)
      }
      // The task is still pending, so that a new encode does not use these files yet
      for (const path of [task.data.tempFilepath, task.data.ffmetadataPath]) {
        await fs.remove(path).catch((error) => Logger.error(`[AbMergeManager] Failed to remove "${path}"`, error))
      }
      await this.removeTask(task, false)
      Logger.info(`[AbMergeManager] Ab task finished ${task.id}`)
      return
    }

    // Move library item tracks to cache
    for (const [index, trackPath] of task.data.originalTrackPaths.entries()) {
      const trackFilename = Path.basename(trackPath)
      let moveToPath = Path.join(task.data.itemCachePath, trackFilename)

      // If the track is the same as the temp file, we need to rename it to avoid overwriting it
      if (task.data.tempFilepath === moveToPath) {
        const trackExtname = Path.extname(task.data.tempFilepath)
        const newTrackFilename = Path.basename(task.data.tempFilepath, trackExtname) + '.backup' + trackExtname
        moveToPath = Path.join(task.data.itemCachePath, newTrackFilename)
      }

      Logger.debug(`[AbMergeManager] Backing up original track "${trackPath}" to ${moveToPath}`)
      if (index === 0) {
        // copy the first track to the cache directory
        await fs.copy(trackPath, moveToPath).catch((err) => {
          Logger.error(`[AbMergeManager] Failed to copy track "${trackPath}" to "${moveToPath}"`, err)
        })
      } else {
        // move the rest of the tracks to the cache directory
        await fs.move(trackPath, moveToPath, { overwrite: true }).catch((err) => {
          Logger.error(`[AbMergeManager] Failed to move track "${trackPath}" to "${moveToPath}"`, err)
        })
      }
    }

    // Move m4b to target, preserving the original track's permissions
    Logger.debug(`[AbMergeManager] Moving m4b from ${task.data.tempFilepath} to ${task.data.targetFilepath}`)
    try {
      await copyToExisting(task.data.tempFilepath, task.data.originalTrackPaths[0])
      await fs.rename(task.data.originalTrackPaths[0], task.data.targetFilepath)
      await fs.remove(task.data.tempFilepath)
    } catch (err) {
      Logger.error(`[AbMergeManager] Failed to move m4b from ${task.data.tempFilepath} to ${task.data.targetFilepath}`, err)
      const taskFailedString = {
        text: 'Failed to move m4b file',
        key: 'MessageTaskFailedToMoveM4bFile'
      }
      task.setFailed(taskFailedString)
      this.removeTask(task, true)
      return
    }

    // Remove ffmetadata file
    await fs.remove(task.data.ffmetadataPath)

    task.setFinished()
    await this.removeTask(task, false)
    Logger.info(`[AbMergeManager] Ab task finished ${task.id}`)
  }

  /**
   * Put an m4b that was made from an epub next to it, and scan the library item. The epub itself is never changed.
   *
   * If the server stops at any point, the next scan still finds one library item: the m4b has a name that scans ignore until
   * the epub is in the same folder.
   *
   * @param {import('../models/LibraryItem')} libraryItem
   * @param {string} m4bPath
   * @param {string} targetPath
   */
  async addM4bToEpub(libraryItem, m4bPath, targetPath) {
    // Encoding takes long enough for the files of the item to have changed
    libraryItem = await Database.libraryItemModel.getExpandedById(libraryItem.id)
    if (!libraryItem?.media?.hasEpubAudio) throw new Error('The audio of this item changed')
    const { targetDir: currentTargetDir, targetFilename } = this.getTarget(libraryItem)
    if (Path.join(currentTargetDir, targetFilename) !== targetPath) throw new Error('This item was moved')
    const targetError = await this.getTargetError(libraryItem)
    if (targetError) throw new Error(targetError)

    const epubPath = libraryItem.media.ebookFile.metadata.path
    const targetDir = Path.dirname(targetPath)
    // Scans ignore this name
    const partPath = Path.join(targetDir, `.abs-m4b-${crypto.randomUUID()}.tmp`)
    const movedEpubPath = libraryItem.isFile ? Path.join(targetDir, Path.basename(epubPath)) : null
    const epubStats = await fsPromises.stat(epubPath)

    Watcher.addIgnoreDir(targetDir)
    try {
      const undo = []
      try {
        if (movedEpubPath) {
          await fsPromises.mkdir(targetDir, { recursive: true })
          // Only removes it when it is empty
          undo.push(() => fsPromises.rmdir(targetDir))
        }
        for (const file of await fsPromises.readdir(targetDir)) {
          if (this.isPartFile(file)) await fsPromises.rm(Path.join(targetDir, file), { force: true })
        }

        undo.push(() => fsPromises.rm(partPath, { force: true }))
        await fsPromises.copyFile(m4bPath, partPath, fsPromises.constants.COPYFILE_EXCL)
        // Give it the permissions of the epub. Not every file system or user can do this.
        for (const path of movedEpubPath ? [targetDir, partPath] : [partPath]) await fsPromises.chown(path, epubStats.uid, epubStats.gid).catch(() => {})
        await fsPromises.chmod(partPath, epubStats.mode & 0o666).catch(() => {})

        if (movedEpubPath) {
          await moveEpub(epubPath, movedEpubPath)
          undo.push(() => moveEpub(movedEpubPath, epubPath))
        }
        await renameToNew(partPath, targetPath)
      } catch (error) {
        for (const step of undo.reverse()) {
          await step().catch((undoError) => Logger.error(`[AbMergeManager] Failed to undo adding "${targetPath}"`, undoError))
        }
        throw error
      }

      // The m4b is in place. If this fails the next scan of the library finds it.
      const updatedDetails = movedEpubPath ? { path: filePathToPOSIX(targetDir), relPath: Path.basename(targetDir), libraryFolderId: libraryItem.libraryFolderId, isFile: false } : null
      await LibraryItemScanner.scanLibraryItem(libraryItem.id, updatedDetails).catch((error) => {
        Logger.error(`[AbMergeManager] Failed to scan library item "${libraryItem.id}" after adding "${targetPath}"`, error)
      })
    } finally {
      Watcher.removeIgnoreDir(targetDir)
    }
  }

  /**
   * Remove ab merge task
   *
   * @param {Task} task
   * @param {boolean} [removeTempFilepath=false]
   */
  async removeTask(task, removeTempFilepath = false) {
    Logger.info('[AbMergeManager] Removing task ' + task.id)

    const pendingTask = this.pendingTasks.find((d) => d.id === task.id)
    if (pendingTask) {
      this.pendingTasks = this.pendingTasks.filter((d) => d.id !== task.id)
      if (task.data.ffmpeg) {
        Logger.warn(`[AbMergeManager] Killing ffmpeg process for task ${task.id}`)
        task.data.ffmpeg.kill()
        // wait for ffmpeg to exit, so that the output file is unlocked
        await new Promise((resolve) => setTimeout(resolve, 500))
      }
    }

    if (removeTempFilepath) {
      // On failed tasks remove the bad file if it exists
      if (await fs.pathExists(task.data.tempFilepath)) {
        await fs
          .remove(task.data.tempFilepath)
          .then(() => {
            Logger.info('[AbMergeManager] Deleted target file', task.data.tempFilepath)
          })
          .catch((err) => {
            Logger.error('[AbMergeManager] Failed to delete target file', err)
          })
      }
      if (await fs.pathExists(task.data.ffmetadataPath)) {
        await fs
          .remove(task.data.ffmetadataPath)
          .then(() => {
            Logger.info('[AbMergeManager] Deleted ffmetadata file', task.data.ffmetadataPath)
          })
          .catch((err) => {
            Logger.error('[AbMergeManager] Failed to delete ffmetadata file', err)
          })
      }
    }

    TaskManager.taskFinished(task)
  }
}
module.exports = AbMergeManager
