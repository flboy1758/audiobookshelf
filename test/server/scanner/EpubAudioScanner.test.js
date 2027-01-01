const { expect } = require('chai')
const { Sequelize } = require('sequelize')
const fs = require('fs')
const Path = require('path')
const sinon = require('sinon')

const Database = require('../../../server/Database')
const Logger = require('../../../server/Logger')
const SocketAuthority = require('../../../server/SocketAuthority')
const Watcher = require('../../../server/Watcher')
const AbMergeManager = require('../../../server/managers/AbMergeManager')
const LibraryItemController = require('../../../server/controllers/LibraryItemController')
const ToolsController = require('../../../server/controllers/ToolsController')
const EpubAudioScanner = require('../../../server/scanner/EpubAudioScanner')
const LibraryItemScanner = require('../../../server/scanner/LibraryItemScanner')
const LibraryScanner = require('../../../server/scanner/LibraryScanner')
const LibraryScan = require('../../../server/scanner/LibraryScan')
const AudioMetaTags = require('../../../server/objects/metadata/AudioMetaTags')
const ffmpegHelpers = require('../../../server/utils/ffmpegHelpers')
const prober = require('../../../server/utils/prober')
const { createFolder, removeFolder, createEpub } = require('../helpers/epub')

// Runs the scanner on real files. Only reading the audio itself is replaced, because that needs ffprobe.
describe('Books with the audio in the epub', () => {
  let root
  let folder
  let library
  let durations

  const narrated = [
    { title: 'One', audio: 'Audio/00001-00002.mp4' },
    { title: 'Two', audio: 'Audio/00001-00003.mp4' }
  ]

  beforeEach(async () => {
    root = createFolder()
    folder = Path.join(root, 'library')
    fs.mkdirSync(folder)
    global.MetadataPath = Path.join(root, 'metadata')
    fs.mkdirSync(Path.join(global.MetadataPath, 'items'), { recursive: true })
    fs.mkdirSync(Path.join(global.MetadataPath, 'cache/items'), { recursive: true })
    global.ServerSettings = { metadataFileFormat: 'json', scannerFindCovers: false }
    global.isWin = false

    Database.sequelize = new Sequelize({ dialect: 'sqlite', storage: ':memory:', logging: false })
    Database.sequelize.uppercaseFirst = (str) => (str ? `${str[0].toUpperCase()}${str.substr(1)}` : '')
    await Database.buildModels()
    Database.libraryFilterData = {}
    sinon.stub(Database, 'serverSettings').value(global.ServerSettings)

    for (const level of ['info', 'debug', 'warn', 'error']) sinon.stub(Logger, level)
    for (const emitter of ['emitter', 'adminEmitter', 'libraryItemEmitter', 'libraryItemsEmitter']) sinon.stub(SocketAuthority, emitter)
    sinon.stub(LibraryScan.prototype, 'saveLog')
    sinon.stub(Watcher, 'addIgnoreDir')
    sinon.stub(Watcher, 'removeIgnoreDir')

    durations = {}
    sinon.stub(prober, 'probe').callsFake(async (input) => {
      const size = input.startsWith('subfile') ? 100 : 207
      return { audioStream: {}, duration: durations[Path.basename(input)] || size, size: 1, chapters: [], audioMetaTags: new AudioMetaTags({ tagTitle: 'Audio Title', tagArtist: 'Audio Author', tagComposer: 'A Narrator' }) }
    })

    library = await Database.libraryModel.create({ name: 'Library', mediaType: 'book', settings: { audiobooksOnly: false } })
    await Database.libraryFolderModel.create({ path: folder, libraryId: library.id })
  })

  afterEach(async () => {
    sinon.restore()
    await Database.sequelize.close()
    removeFolder(root)
  })

  async function scan(force = false) {
    library = await Database.libraryModel.findByPk(library.id, { include: Database.libraryFolderModel })
    await LibraryScanner.scan(library, force)
    expect(Logger.error.args).to.deep.equal([])
    return getItems()
  }

  async function getItems() {
    const items = await Database.libraryItemModel.findAll({ order: ['path'] })
    return Promise.all(items.map((item) => Database.libraryItemModel.getExpandedById(item.id)))
  }

  const getChapters = (item) => item.media.chapters.map(({ title, start, end }) => [title, start, end])
  const getFilenames = (item) => item.media.audioFiles.map((af) => af.metadata.filename)
  const write = (path, content = 'audio') => {
    fs.mkdirSync(Path.dirname(Path.join(folder, path)), { recursive: true })
    fs.writeFileSync(Path.join(folder, path), content)
  }
  const epub = (path, sections = narrated, options) => {
    fs.mkdirSync(Path.dirname(Path.join(folder, path)), { recursive: true })
    return createEpub(Path.join(folder, path), sections, options)
  }

  describe('scanning', () => {
    it('makes the audio of the epub the tracks of the book', async () => {
      await epub('Author/Book/Book.epub')
      const [item] = await scan()
      expect(getFilenames(item)).to.deep.equal(['00001-00002.mp4', '00001-00003.mp4'])
      expect(getChapters(item)).to.deep.equal([
        ['One', 0, 100],
        ['Two', 100, 200]
      ])
      expect([item.media.duration, item.media.title, item.media.authorName, item.media.narrators]).to.deep.equal([200, 'Epub Title', 'Epub Author', ['A Narrator']])
      expect(item.media.ebookFile.ebookFormat).to.equal('epub')
      expect(item.media.size).to.equal(item.size)
      // The clients put this in urls
      for (const track of item.getTrackList()) expect(track.contentUrl).to.match(/\/file\/[a-z0-9]+$/)
    })

    it('unpacks audio that is compressed, until the book has audio files', async () => {
      const cachePath = Path.join(global.MetadataPath, 'cache/epub-audio')
      const path = await epub('Author/Book/Book.epub', narrated, { compressed: true })
      const bytes = fs.readFileSync(path)
      let [item] = await scan()
      expect(getFilenames(item)).to.deep.equal(['00001-00002.mp4', '00001-00003.mp4'])
      expect(getChapters(item)).to.have.length(2)
      const unpackedFolder = Path.join(cachePath, fs.readdirSync(cachePath)[0])
      expect(fs.readdirSync(unpackedFolder)).to.have.length(2)
      expect(fs.readFileSync(path).equals(bytes)).to.equal(true)

      fs.utimesSync(unpackedFolder, 1, 1)
      await scan(true)
      expect(fs.existsSync(unpackedFolder)).to.equal(true)
      write('Author/Book/Book.m4b')
      ;[item] = await scan()
      expect(getFilenames(item)).to.deep.equal(['Book.m4b'])
      expect(fs.existsSync(unpackedFolder)).to.equal(false)
    })

    it('finds compressed audio of epubs that were checked before it was supported', async () => {
      await epub('Author/Book/Book.epub', narrated, { compressed: true })
      const [before] = await scan()
      await before.media.update({ audioFiles: [], chapters: [], duration: 0 })
      await before.update({ extraData: { epubAudioVersion: 1 } })
      const [item] = await scan()
      expect([item.media.audioFiles.length, item.extraData.epubAudioVersion]).to.deep.equal([2, 2])
    })

    it('does not change anything when scanned again', async () => {
      await epub('Author/Book/Book.epub')
      const [before] = await scan()
      const [after] = await scan(true)
      expect(after.media.audioFiles).to.deep.equal(before.media.audioFiles)
      expect(after.media.chapters).to.deep.equal(before.media.chapters)
      expect(after.media.updatedAt).to.deep.equal(before.media.updatedAt)
      expect(prober.probe.callCount).to.equal(2)
    })

    it('finds the audio of epubs that were added by older versions, once', async () => {
      await epub('Author/Book/Book.epub')
      await epub('Author/Text/Text.epub', [{ title: 'One' }])
      let items = await scan()
      await items[0].media.update({ audioFiles: [], chapters: [], duration: 0 })
      for (const item of items) await item.update({ extraData: {} })

      items = await scan()
      expect(items.map((item) => item.media.audioFiles.length)).to.deep.equal([2, 0])
      expect(getChapters(items[0])).to.have.length(2)
      expect(items.map((item) => item.extraData.epubAudioVersion)).to.deep.equal([2, 2])

      const needsScan = sinon.spy(EpubAudioScanner, 'needsScan')
      await scan()
      expect(await Promise.all(needsScan.returnValues)).to.deep.equal([false, false])
    })

    it('finds that audio later when the library was not available', async () => {
      await epub('Author/Book/Book.epub')
      const [item] = await scan()
      await item.media.update({ audioFiles: [], chapters: [], duration: 0 })
      await item.update({ extraData: {} })
      fs.renameSync(Path.join(folder, 'Author'), Path.join(root, 'Author'))
      write('Other/Other.mp3')
      const missing = (await scan()).find((i) => i.id === item.id)
      expect([missing.isMissing, missing.media.audioFiles.length]).to.deep.equal([true, 0])
      fs.renameSync(Path.join(root, 'Author'), Path.join(folder, 'Author'))
      const found = (await scan()).find((i) => i.id === item.id)
      expect([found.isMissing, found.media.audioFiles.length]).to.deep.equal([false, 2])
    })

    it('tries again when the audio could not be read', async () => {
      await epub('Author/Book/Book.epub')
      const probe = prober.probe
      prober.probe = async () => ({ error: 'failed' })
      await LibraryScanner.scan(await Database.libraryModel.findByPk(library.id, { include: Database.libraryFolderModel }))
      prober.probe = probe
      Logger.error.resetHistory()
      const [failed] = await getItems()
      expect([failed.media.audioFiles.length, failed.extraData.epubAudioVersion]).to.deep.equal([0, undefined])
      const [item] = await scan()
      expect([item.media.audioFiles.length, item.extraData.epubAudioVersion]).to.deep.equal([2, 2])
    })

    it('uses the epub when an audio file next to it is not valid', async () => {
      await epub('Author/Book/Book.epub')
      write('Author/Book/broken.mp3')
      const probe = prober.probe
      prober.probe = async (input) => (input.endsWith('broken.mp3') ? { error: 'failed' } : probe(input))
      await LibraryScanner.scan(await Database.libraryModel.findByPk(library.id, { include: Database.libraryFolderModel }))
      const [item] = await getItems()
      await LibraryScanner.scan(await Database.libraryModel.findByPk(library.id, { include: Database.libraryFolderModel }), true)
      const [after] = await getItems()
      prober.probe = probe
      expect([getFilenames(item).length, getFilenames(after).length]).to.deep.equal([2, 2])
    })

    it('keeps the order and the excluded tracks that a user chose', async () => {
      await epub('Author/Book/Book.epub', [...narrated, { title: 'Three', audio: 'Audio/00001-00004.mp4' }])
      const [item] = await scan()
      const [one, two, three] = item.media.audioFiles
      const edited = [
        { ...one, index: -1, exclude: true, manuallyVerified: true },
        { ...three, index: 1, manuallyVerified: true },
        { ...two, index: 2, manuallyVerified: true }
      ]
      await item.media.update({ audioFiles: edited, duration: 200 })
      const expected = [
        ['00001-00002.mp4', -1, true],
        ['00001-00004.mp4', 1, false],
        ['00001-00003.mp4', 2, false]
      ]
      const check = ([{ media }]) => {
        expect(media.audioFiles.map((af) => [af.metadata.filename, af.index, af.exclude])).to.deep.equal(expected)
        expect(media.duration).to.equal(200)
      }
      check(await scan(true))

      fs.renameSync(Path.join(folder, 'Author/Book'), Path.join(folder, 'Author/Renamed'))
      const renamed = await scan()
      check(renamed)
      expect(renamed[0].media.audioFiles[0].metadata.path).to.contain('/Author/Renamed/Book.epub/')

      write('Author/Renamed/Book.m4b')
      expect(getFilenames((await scan())[0])).to.deep.equal(['Book.m4b'])
      fs.unlinkSync(Path.join(folder, 'Author/Renamed/Book.m4b'))
      check(await scan())
    })

    it('corrects the order of existing books that a user did not change', async () => {
      await epub('Author/Book/Book.epub')
      const [item] = await scan()
      const [one, two] = item.media.audioFiles
      await item.media.update({
        audioFiles: [
          { ...two, index: 1 },
          { ...one, index: 2 }
        ]
      })
      expect(getFilenames((await scan(true))[0])).to.deep.equal(['00001-00002.mp4', '00001-00003.mp4'])
    })

    it('uses audio files instead when they are added, and the epub again when they are removed', async () => {
      await epub('Author/Book/Book.epub')
      await scan()
      write('Author/Book/Book.m4b')
      let [item] = await scan()
      expect(getFilenames(item)).to.deep.equal(['Book.m4b'])
      expect(item.media.duration).to.equal(207)
      // The m4b has no chapters. Those of the epub have the wrong times for it.
      expect(getChapters(item)).to.deep.equal([])

      fs.unlinkSync(Path.join(folder, 'Author/Book/Book.m4b'))
      ;[item] = await scan()
      expect(getFilenames(item)).to.deep.equal(['00001-00002.mp4', '00001-00003.mp4'])
      expect(item.media.duration).to.equal(200)
      expect(getChapters(item)).to.have.length(2)
    })

    it('keeps chapters that were edited', async () => {
      await epub('Author/Book/Book.epub')
      const [item] = await scan()
      await item.media.update({ chapters: [{ id: 0, start: 0, end: 200, title: 'Mine' }] })
      await item.saveMetadataFile()
      write('Author/Book/Book.m4b')
      expect(getChapters((await scan())[0])).to.deep.equal([['Mine', 0, 200]])
    })

    it('keeps them when an m4b that has them too is removed', async () => {
      await epub('Author/Book/Book.epub')
      const [item] = await scan()
      await item.media.update({ chapters: [{ id: 0, start: 0, end: 200, title: 'Mine' }] })
      await item.saveMetadataFile()
      const probe = prober.probe
      prober.probe = async (input) => ({ ...(await probe(input)), duration: input.endsWith('.m4b') ? 200 : 100, chapters: input.endsWith('.m4b') ? [{ id: 0, start: 0, end: 200, title: 'Mine' }] : [] })
      write('Author/Book/Book.m4b')
      expect(getChapters((await scan())[0])).to.deep.equal([['Mine', 0, 200]])
      fs.unlinkSync(Path.join(folder, 'Author/Book/Book.m4b'))
      const [after] = await scan()
      prober.probe = probe
      expect(after.media.audioFiles).to.have.length(2)
      expect(getChapters(after)).to.deep.equal([['Mine', 0, 200]])
    })

    it('updates the tracks when the epub changes', async () => {
      await epub('Author/Book/Book.epub')
      await scan()
      await epub('Author/Book/Book.epub', [...narrated, { title: 'Three', audio: 'Audio/00001-00004.mp4' }])
      const [item] = await scan()
      expect(item.media.audioFiles).to.have.length(3)
      expect(getChapters(item)).to.have.length(3)
      expect(item.media.duration).to.equal(300)
    })

    it('continues after a damaged epub', async () => {
      await epub('Author/A/A.epub')
      const path = await epub('Author/B/B.epub')
      fs.writeFileSync(path, fs.readFileSync(path).subarray(0, 300))
      await epub('Author/C/C.epub')
      library = await Database.libraryModel.findByPk(library.id, { include: Database.libraryFolderModel })
      await LibraryScanner.scan(library)
      expect((await getItems()).map((item) => item.media.audioFiles.length)).to.deep.equal([2, 0, 2])
    })
  })

  describe('libraries for audiobooks only', () => {
    beforeEach(() => library.update({ settings: { audiobooksOnly: true } }))

    const fileUpdate = (path, type) => ({ path: Path.join(folder, path), relPath: path, folderId: library.libraryFolders[0].id, libraryId: library.id, type })

    it('only adds the epubs that have audio', async () => {
      await epub('Loose.epub')
      await epub('Author/Book/Book.epub')
      await epub('Author/Text/Text.epub', [{ title: 'One' }])
      const items = await scan()
      expect(items.map((item) => [item.relPath, item.isFile, item.media.audioFiles.length])).to.deep.equal([
        ['Author/Book', false, 2],
        ['Loose.epub', true, 2]
      ])
      expect((await scan(true)).map((item) => item.isMissing)).to.deep.equal([false, false])
    })

    it('keeps the audio when the epub can not be read for a moment', async () => {
      await epub('Author/Book/Book.epub')
      const [item] = await scan()
      const fsPromises = require('fs/promises')
      const stat = fsPromises.stat
      const stub = sinon.stub(fsPromises, 'stat').callsFake(async (path, ...args) => {
        if (String(path).endsWith('.epub')) throw Object.assign(new Error('failed'), { code: 'EIO' })
        return stat(path, ...args)
      })
      await LibraryItemScanner.scanLibraryItem(item.id)
      stub.restore()
      const [during] = await getItems()
      expect([during.media.audioFiles.length, during.media.ebookFile?.ebookFormat, during.isMissing]).to.deep.equal([2, 'epub', false])
      Logger.error.resetHistory()
      const [after] = await scan()
      expect([after.media.audioFiles.length, after.media.chapters.length, after.extraData.epubAudioVersion]).to.deep.equal([2, 2, 2])
    })

    it('stops using an epub without audio when the setting is turned on', async () => {
      await library.update({ settings: { audiobooksOnly: false } })
      await epub('Author/Book/Book.epub', [{ title: 'One' }])
      write('Author/Book/Book.mp3')
      const [before] = await scan()
      expect(before.media.ebookFile.ebookFormat).to.equal('epub')
      await library.update({ settings: { audiobooksOnly: true } })
      const [after] = await scan(true)
      expect([after.media.ebookFile, getFilenames(after)]).to.deep.equal([null, ['Book.mp3']])
    })

    it('does not merge the other books of an author into an epub', async () => {
      await epub('Author/Loose.epub')
      write('Author/Book1/1.mp3')
      await epub('Author/Book2/Book2.epub')
      expect((await scan()).map((item) => item.relPath)).to.deep.equal(['Author/Book1', 'Author/Book2'])
    })

    it('handles epubs that are added and removed while the server runs', async () => {
      await scan().catch(() => {})
      Logger.error.resetHistory()
      await epub('Author/Book/Book.epub')
      await epub('Author/Text/Text.epub', [{ title: 'One' }])
      await LibraryScanner.scanFilesChanged([fileUpdate('Author/Book/Book.epub', 'added'), fileUpdate('Author/Text/Text.epub', 'added')], { setFinished() {}, data: {} })
      let items = await getItems()
      expect(items.map((item) => [item.relPath, item.media.audioFiles.length])).to.deep.equal([['Author/Book', 2]])

      fs.unlinkSync(Path.join(folder, 'Author/Book/Book.epub'))
      fs.rmdirSync(Path.join(folder, 'Author/Book'))
      await LibraryScanner.scanFilesChanged([fileUpdate('Author/Book/Book.epub', 'deleted')], { setFinished() {}, data: {} })
      items = await getItems()
      expect(items.map((item) => item.isMissing)).to.deep.equal([true])
    })
  })

  describe('files of a library item', () => {
    const response = () => {
      const res = { headersSent: false }
      for (const name of ['status', 'send', 'sendStatus', 'json', 'set']) res[name] = sinon.stub().returns(res)
      return res
    }
    const user = { username: 'root', canDelete: true, canDownload: true, canUpdate: true, isAdminOrUp: true, checkCanAccessLibraryItem: () => true }

    it('finds tracks by their id, and does not delete them', async () => {
      const path = await epub('Author/Book/Book.epub')
      const [item] = await scan()
      const req = { params: { id: item.id, fileid: item.media.audioFiles[0].ino }, user, method: 'DELETE', path: '/file' }
      const res = response()
      await LibraryItemController.middleware(req, res, () => {})
      expect(req.libraryFile.metadata.filename).to.equal('00001-00002.mp4')
      await LibraryItemController.deleteLibraryFile(req, res)
      expect(res.status.calledWith(400)).to.equal(true)
      expect(fs.existsSync(path)).to.equal(true)
    })

    it('updates the audio when a file is deleted', async () => {
      await epub('Author/Book/Book.epub')
      write('Author/Book/Book.m4b')
      const [item] = await scan()
      expect(getFilenames(item)).to.deep.equal(['Book.m4b'])

      const remove = async (ext) => {
        const libraryItem = await Database.libraryItemModel.getExpandedById(item.id)
        const libraryFile = libraryItem.getLibraryFiles().find((lf) => lf.metadata.ext === ext)
        await LibraryItemController.deleteLibraryFile({ libraryItem, libraryFile, params: { fileid: libraryFile.ino }, user }, response())
        return Database.libraryItemModel.getExpandedById(item.id)
      }
      const withoutM4b = await remove('.m4b')
      expect([withoutM4b.media.audioFiles.length, withoutM4b.media.duration, withoutM4b.media.chapters.length, withoutM4b.isMissing]).to.deep.equal([2, 200, 2, false])
      const withoutEpub = await remove('.epub')
      expect([withoutEpub.media.audioFiles.length, withoutEpub.media.duration, withoutEpub.media.chapters.length, withoutEpub.isMissing]).to.deep.equal([0, 0, 0, true])
    })

    it('responds with an error when the epub of a track can not be probed', async () => {
      const path = await epub('Author/Book/Book.epub')
      const [libraryItem] = await scan()
      fs.writeFileSync(path, 'not a zip')
      const res = response()
      await LibraryItemController.getFFprobeData({ libraryItem, user, params: { fileid: libraryItem.media.audioFiles[0].ino } }, res)
      expect(res.json.args[0][0].error).to.be.a('string')
    })

    it('does not embed metadata in the epub', async () => {
      await epub('Author/Book/Book.epub')
      const [libraryItem] = await scan()
      const res = response()
      await ToolsController.embedAudioFileMetadata.call({ audioMetadataManager: {} }, { libraryItem, query: {}, user }, res)
      expect(res.status.calledWith(400)).to.equal(true)
      const batchRes = response()
      await ToolsController.batchEmbedMetadata.call({ audioMetadataManager: {} }, { body: { libraryItemIds: [libraryItem.id] }, query: {}, user }, batchRes)
      expect(batchRes.status.calledWith(400)).to.equal(true)
    })
  })

  describe('making an m4b', () => {
    let manager
    let finished

    beforeEach(() => {
      manager = new AbMergeManager()
      const removeTask = manager.removeTask
      finished = new Promise((resolve) => {
        sinon.stub(manager, 'removeTask').callsFake(async function (task, ...args) {
          await removeTask.call(this, task, ...args)
          resolve(task)
        })
      })
      sinon.stub(ffmpegHelpers, 'mergeAudioFiles').callsFake(async (tracks, duration, cachePath, outputPath) => fs.writeFileSync(outputPath, 'm4b'))
      sinon.stub(ffmpegHelpers, 'addCoverAndMetadataToFile').resolves()
      sinon.stub(ffmpegHelpers, 'writeFFMetadataFile').resolves(true)
    })

    async function makeM4b(item) {
      await manager.startAudiobookMerge('user', item, {})
      return finished
    }

    it('puts it next to the epub', async () => {
      const path = await epub('Author/Book/Other name.epub')
      const bytes = fs.readFileSync(path)
      const [item] = await scan()
      expect((await makeM4b(item)).isFailed).to.equal(false)

      expect(fs.readdirSync(Path.join(folder, 'Author/Book')).sort()).to.deep.equal(['Book.m4b', 'Other name.epub'])
      expect(fs.readFileSync(path).equals(bytes)).to.equal(true)
      const [after] = await getItems()
      expect([after.id, getFilenames(after), after.media.ebookFile.metadata.path]).to.deep.equal([item.id, ['Book.m4b'], path])
    })

    for (const audiobooksOnly of [false, true]) {
      it(`moves an epub in the root of the library to a folder and keeps the item${audiobooksOnly ? ', for audiobooks only' : ''}`, async () => {
        await library.update({ settings: { audiobooksOnly } })
        const path = await epub('Book.epub')
        const bytes = fs.readFileSync(path)
        const [item] = await scan()
        expect((await makeM4b(item)).isFailed).to.equal(false)

        const check = (items) => {
          expect(items.map((i) => [i.id, i.mediaId, i.relPath, i.isFile, i.isMissing])).to.deep.equal([[item.id, item.mediaId, 'Book', false, false]])
          expect(getFilenames(items[0])).to.deep.equal(['Book.m4b'])
          expect(items[0].media.ebookFile.metadata.path).to.equal(Path.join(folder, 'Book/Book.epub'))
        }
        expect(fs.readdirSync(folder)).to.deep.equal(['Book'])
        expect(fs.readFileSync(Path.join(folder, 'Book/Book.epub')).equals(bytes)).to.equal(true)
        check(await getItems())
        check(await scan())
      })
    }

    it('does not overwrite other files', async () => {
      await epub('Book.epub')
      const [item] = await scan()
      expect(await manager.getTargetError(item)).to.equal(null)
      write('Book/notes.txt')
      expect(await manager.getTargetError(item)).to.equal('"Book" already exists')
      // It was added after encoding started
      expect((await makeM4b(item)).isFailed).to.equal(true)
      expect(fs.readdirSync(folder, { recursive: true }).sort()).to.deep.equal(['Book', 'Book.epub', 'Book/notes.txt'])
    })

    it('refuses a second one, and canceling, while the first is added', async () => {
      await epub('Author/Book/Book.epub')
      const [libraryItem] = await scan()
      const fsPromises = require('fs/promises')
      const copyFile = fsPromises.copyFile
      const results = []
      sinon.stub(fsPromises, 'copyFile').callsFake(async (...args) => {
        for (const method of ['encodeM4b', 'cancelM4bEncode']) {
          const res = { status: sinon.stub().returnsThis(), send: sinon.stub(), sendStatus: sinon.stub() }
          await ToolsController[method].call({ abMergeManager: manager }, { libraryItem, params: { id: libraryItem.id }, query: {}, user: { id: 'user' } }, res)
          results.push(res.status.args[0]?.[0])
        }
        return copyFile(...args)
      })
      expect((await makeM4b(libraryItem)).isFailed).to.equal(false)
      expect(results).to.deep.equal([400, 400])
      expect(manager.pendingTasks).to.deep.equal([])
      expect(fs.readFileSync(Path.join(folder, 'Author/Book/Book.m4b'), 'utf8')).to.equal('m4b')
    })

    it('can be started again after it failed to start', async () => {
      await epub('Author/Book/Book.epub')
      const [item] = await scan()
      fs.rmdirSync(Path.join(global.MetadataPath, 'cache/items'))
      fs.writeFileSync(Path.join(global.MetadataPath, 'cache/items'), 'not a folder')
      expect((await makeM4b(item)).isFailed).to.equal(true)
      expect(manager.pendingTasks).to.deep.equal([])
    })

    it('does not replace files that are added while it is copied', async () => {
      await epub('Author/Book/Book.epub')
      write('Author/Book/Book.m4b.tmp', 'mine')
      const [item] = await scan()
      const fsPromises = require('fs/promises')
      const copyFile = fsPromises.copyFile
      sinon.stub(fsPromises, 'copyFile').callsFake(async (...args) => {
        await copyFile(...args)
        write('Author/Book/Book.m4b', 'also mine')
      })
      expect((await makeM4b(item)).isFailed).to.equal(true)
      const read = (name) => fs.readFileSync(Path.join(folder, 'Author/Book', name), 'utf8')
      expect([read('Book.m4b.tmp'), read('Book.m4b')]).to.deep.equal(['mine', 'also mine'])
      expect(fs.readdirSync(Path.join(folder, 'Author/Book'))).to.have.length(3)
    })

    it('moves an epub that is a relative symbolic link', async () => {
      await createEpub(Path.join(root, 'original.epub'), narrated)
      fs.symlinkSync('../original.epub', Path.join(folder, 'Book.epub'))
      const [item] = await scan()
      expect((await makeM4b(item)).isFailed).to.equal(false)
      const moved = Path.join(folder, 'Book/Book.epub')
      expect(fs.lstatSync(moved).isSymbolicLink()).to.equal(true)
      expect(fs.realpathSync(moved)).to.equal(Path.join(root, 'original.epub'))
      expect(fs.readdirSync(folder)).to.deep.equal(['Book'])
    })

    it('works when the file system has no hard links', async () => {
      await epub('Author/Book/Book.epub')
      const [item] = await scan()
      sinon.stub(require('fs/promises'), 'link').rejects(Object.assign(new Error('not supported'), { code: 'EPERM' }))
      expect((await makeM4b(item)).isFailed).to.equal(false)
      expect(fs.readdirSync(Path.join(folder, 'Author/Book')).sort()).to.deep.equal(['Book.epub', 'Book.m4b'])
    })

    for (const failAt of ['copyFile', 'rename', 'link']) {
      it(`puts everything back when it fails at ${failAt}`, async () => {
        const path = await epub('Book.epub')
        const bytes = fs.readFileSync(path)
        const [item] = await scan()
        const stub = sinon.stub(require('fs/promises'), failAt)
        stub.callThrough()
        stub.onCall(0).rejects(Object.assign(new Error('failed'), { code: 'EEXIST' }))
        expect((await makeM4b(item)).isFailed).to.equal(true)
        stub.restore()

        expect(fs.readdirSync(folder)).to.deep.equal(['Book.epub'])
        expect(fs.readFileSync(path).equals(bytes)).to.equal(true)
        Logger.error.resetHistory()
        const items = await scan()
        expect(items.map((i) => [i.id, i.isMissing, i.media.audioFiles.length])).to.deep.equal([[item.id, false, 2]])
      })
    }

    it('finds the same item when the server stops after moving the epub', async () => {
      const path = await epub('Book.epub')
      const [item] = await scan()
      write('Book/.abs-m4b-123e4567-e89b-12d3-a456-426614174000.tmp')
      expect(await manager.getTargetError(item)).to.equal(null)
      fs.renameSync(path, Path.join(folder, 'Book/Book.epub'))
      const items = await scan()
      expect(items.map((i) => [i.id, i.relPath, i.isFile, i.media.audioFiles.length])).to.deep.equal([[item.id, 'Book', false, 2]])
    })
  })
})
