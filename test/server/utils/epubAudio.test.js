const { expect } = require('chai')
const express = require('express')
const fs = require('fs')
const http = require('http')
const Path = require('path')
const sinon = require('sinon')
const Logger = require('../../../server/Logger')
const { getEpubAudio, getEpubChapters, resolveEpubAudio, getFfmpegInput, sendEpubAudio } = require('../../../server/utils/epubAudio')
const { unpackEpubAudio, removeUnusedAudio } = require('../../../server/utils/epubAudioUnpacker')
const { createFolder, removeFolder, createEpub } = require('../helpers/epub')

describe('epubAudio', () => {
  let folder
  let path

  beforeEach(() => {
    folder = createFolder()
    path = Path.join(folder, "It's a book.epub")
    sinon.stub(Logger, 'warn')
    sinon.stub(Logger, 'error')
  })

  afterEach(() => {
    sinon.restore()
    removeFolder(folder)
  })

  describe('getEpubAudio', () => {
    it('lists the tracks in reading order with the chapters that start in them', async () => {
      await createEpub(path, [{ title: 'Cover' }, { title: 'One', audio: 'Audio/b b.mp4' }, { title: 'One and a half', audio: 'Audio/b b.mp4', clipBegin: '0:01:05.5' }, { title: 'Two', audio: 'Audio/a.mp4' }], {
        files: { 'OEBPS/sounds/click.mp3': 'not read aloud' }
      })
      const audio = await getEpubAudio(path)
      expect(audio.tracks.map(({ entryName, filename }) => [entryName, filename])).to.deep.equal([
        ['OEBPS/Audio/b b.mp4', 'b b.mp4'],
        ['OEBPS/Audio/a.mp4', 'a.mp4']
      ])
      expect(audio.chapters).to.deep.equal([
        { title: 'Cover', entryName: null, time: 0 },
        { title: 'One', entryName: 'OEBPS/Audio/b b.mp4', time: 0 },
        { title: 'One and a half', entryName: 'OEBPS/Audio/b b.mp4', time: 65.5 },
        { title: 'Two', entryName: 'OEBPS/Audio/a.mp4', time: 0 }
      ])
    })

    it('uses the numbers that Storyteller gives to the audio, because text can be matched with the wrong audio', async () => {
      const sections = ['00006-00001', '00003-00001', '00003-00002', '00007-00001'].map((name) => ({ audio: `Audio/${name}.mp3` }))
      await createEpub(path, sections)
      expect((await getEpubAudio(path)).tracks.map((track) => track.filename)).to.deep.equal(['00003-00001.mp3', '00003-00002.mp3', '00006-00001.mp3', '00007-00001.mp3'])
      await createEpub(path, [...sections, { audio: 'Audio/a.mp3' }])
      expect((await getEpubAudio(path)).tracks[0].filename).to.equal('00006-00001.mp3')
    })

    it('gives tracks with the same name different ones', async () => {
      await createEpub(path, [{ audio: 'Audio/1/a.mp3' }, { audio: 'Audio/2/a.mp3' }, { audio: 'Audio/b.mp3' }])
      expect((await getEpubAudio(path)).tracks.map((track) => track.filename)).to.deep.equal(['OEBPS_Audio_1_a.mp3', 'OEBPS_Audio_2_a.mp3', 'b.mp3'])
    })

    it('uses the audio when the table of contents can not be read', async () => {
      await createEpub(path, [{ audio: 'a.mp3' }], { nav: '<nav><a href="text/%E0%A4%A.html">Bad link</a></nav>' })
      const audio = await getEpubAudio(path)
      expect(audio.tracks).to.have.length(1)
      expect(audio.chapters).to.deep.equal([])
    })

    it('does not use audio that it can not read', async () => {
      await createEpub(path, [{ audio: 'a b.mp3' }], { files: { 'META-INF/encryption.xml': '<encryption xmlns:enc="x"><enc:CipherReference URI="OEBPS/a%20b.mp3"/></encryption>' } })
      expect(await getEpubAudio(path)).to.equal(null)
      expect(Logger.warn.lastCall.args[0]).to.contain('is encrypted')
    })

    it('handles epubs without overlays, damaged epubs and folders', async () => {
      await createEpub(path, [{ title: 'One' }])
      expect(await getEpubAudio(path)).to.equal(null)

      await createEpub(path, [{ audio: 'a.mp3' }])
      const bytes = fs.readFileSync(path)
      fs.writeFileSync(path, bytes.subarray(0, bytes.length / 2))
      expect(await getEpubAudio(path)).to.equal(null)

      fs.mkdirSync(Path.join(folder, 'folder.epub'))
      expect(await getEpubAudio(Path.join(folder, 'folder.epub'))).to.equal(null)
      expect(await getEpubAudio(Path.join(folder, 'missing.epub'))).to.equal(null)
    })
  })

  describe('getEpubChapters', () => {
    const file = (epubEntry, duration) => ({ epubEntry, duration, metadata: { filename: `${epubEntry}.mp3` } })
    const chapter = (title, entryName, time) => ({ title, entryName, time })
    const getChapters = (...args) => getEpubChapters(...args).map(({ title, start, end }) => [title, start, end])

    it('starts chapters at the tracks that they are close to', () => {
      // Two starts in the last sentence of the first track
      expect(getChapters([chapter('One', 'a', 2), chapter('Two', 'a', 99), chapter('Three', 'b', 50)], [file('a', 100), file('b', 100)])).to.deep.equal([
        ['One', 0, 100],
        ['Two', 100, 150],
        ['Three', 150, 200]
      ])
    })

    it('uses the title of a chapter without audio when it is clear which track it is', () => {
      const files = [file('a', 10), file('b', 20), file('c', 30)]
      expect(getChapters([chapter('Cover', null, 0), chapter('One', 'a', 0), chapter('Two', null, 0), chapter('Three', 'c', 0)], files).map(([title]) => title)).to.deep.equal(['One', 'Two', 'Three'])
      // The map has no audio, and it can not be known which of them is the track
      expect(getChapters([chapter('One', 'a', 0), chapter('Map', null, 0), chapter('Two', null, 0), chapter('Three', 'c', 0)], files).map(([title]) => title)).to.deep.equal(['One', 'One', 'Three'])
    })

    it('includes the opening credits in the first chapter', () => {
      expect(getChapters([chapter('One', 'a', 30), chapter('Two', 'a', 60)], [file('a', 100)])).to.deep.equal([
        ['One', 0, 60],
        ['Two', 60, 100]
      ])
    })

    it('has a chapter for every track, also without titles', () => {
      expect(getChapters([chapter('Two', 'b', 0)], [file('a', 10), file('b', 20), file('c', 30)])).to.deep.equal([
        ['a', 0, 10],
        ['Two', 10, 30],
        ['Two', 30, 60]
      ])
      expect(getChapters([], [file('a', 10), file('b', 20)])).to.deep.equal([
        ['a', 0, 10],
        ['b', 10, 30]
      ])
      expect(getChapters([], [])).to.deep.equal([])
    })
  })

  describe('reading audio', () => {
    const content = '0123456789'.repeat(10000)
    let server

    beforeEach(async () => {
      await createEpub(path, [{ audio: 'Audio/first.mp3' }, { audio: 'Audio/é.mp4', content }])
      const app = express()
      app.get('/', async (req, res) => {
        if (!(await sendEpubAudio(req, res, req.query.path, req.query.download))) res.status(501).end()
      })
      server = app.listen(0)
      await new Promise((resolve) => server.once('listening', resolve))
    })

    afterEach(() => new Promise((resolve) => server.close(resolve)))

    function request(audioPath, { method = 'GET', headers = {}, download } = {}) {
      const query = new URLSearchParams({ path: audioPath, ...(download ? { download } : {}) })
      return new Promise((resolve, reject) => {
        const req = http.request({ port: server.address().port, path: `/?${query}`, method, headers, agent: false }, async (res) => {
          const chunks = []
          for await (const chunk of res) chunks.push(chunk)
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() })
        })
        req.on('error', reject)
        req.end()
      })
    }

    it('finds the bytes of the audio, also after the epub changes', async () => {
      const audioPath = `${path}/OEBPS/Audio/é.mp4`
      const read = async () => {
        const { start, end } = await resolveEpubAudio(audioPath)
        return fs.readFileSync(path).subarray(start, end).toString()
      }
      expect(await read()).to.equal(content)
      await createEpub(path, [{ audio: 'Audio/é.mp4', content: 'changed' }])
      expect(await read()).to.equal('changed')
    })

    describe('that is compressed', () => {
      const cacheFolder = () => Path.join(global.MetadataPath, 'cache', 'epub-audio')
      const getFiles = () => fs.readdirSync(cacheFolder(), { recursive: true }).filter((name) => /\.\w+$/.test(name))
      const audioPath = () => `${path}/OEBPS/Audio/é.mp4`
      const tracks = async () => (await getEpubAudio(path)).tracks
      const entryNames = async () => (await tracks()).map((track) => track.entryName)
      let metadataPath

      beforeEach(async () => {
        metadataPath = global.MetadataPath
        global.MetadataPath = Path.join(folder, 'metadata')
        sinon.stub(Logger, 'info')
        await createEpub(path, [{ audio: 'Audio/first.mp3' }, { audio: 'Audio/é.mp4', content }], { compressed: true })
      })

      afterEach(() => {
        global.MetadataPath = metadataPath
      })

      it('is unpacked once, and sent like other audio', async () => {
        expect((await tracks()).map((track) => track.isCompressed)).to.deep.equal([true, true])
        expect(fs.existsSync(cacheFolder())).to.equal(false)

        const [a, b] = await Promise.all([request(audioPath(), { headers: { Range: 'bytes=5-14' } }), request(audioPath())])
        expect([a.status, a.headers['content-range'], a.body]).to.deep.equal([206, 'bytes 5-14/100000', '5678901234'])
        expect([b.status, b.body === content]).to.deep.equal([200, true])
        // Only the file that was requested
        expect(getFiles()).to.have.length(1)
        expect(await getFfmpegInput(audioPath())).to.match(/^subfile,,start,0,end,100000,,:.*\.mp4$/)
      })

      it('is unpacked again after it was removed or the epub changed', async () => {
        await unpackEpubAudio(path, await entryNames())
        const files = getFiles()
        expect(files).to.have.length(2)
        files.forEach((name) => fs.unlinkSync(Path.join(cacheFolder(), name)))
        expect((await request(audioPath())).body === content).to.equal(true)

        await createEpub(path, [{ audio: 'Audio/é.mp4', content: 'changed' }], { compressed: true })
        expect((await request(audioPath())).body).to.equal('changed')
        await unpackEpubAudio(path, await entryNames())
        expect(getFiles()).to.have.length(1)
      })

      it('is not unpacked when there is not enough space or the epub is damaged', async () => {
        sinon.stub(require('fs/promises'), 'statfs').resolves({ bavail: 1000, bsize: 4096 })
        const error = await unpackEpubAudio(path, await entryNames()).catch((e) => e)
        expect(error.message).to.contain('not enough free space')
        expect(getFiles()).to.deep.equal([])
        require('fs/promises').statfs.restore()

        // Change bytes in the compressed audio
        const bytes = fs.readFileSync(path)
        const start = bytes.indexOf('OEBPS/Audio/é.mp4') + Buffer.byteLength('OEBPS/Audio/é.mp4') + 20
        bytes.fill(0xff, start, start + 40)
        fs.writeFileSync(path, bytes)
        expect((await request(audioPath())).status).to.equal(500)
        expect(getFiles()).to.deep.equal([])
      })

      it('is removed when it is no longer used, but not while a book is being scanned', async () => {
        await unpackEpubAudio(path, await entryNames())
        await removeUnusedAudio([])
        expect(getFiles()).to.have.length(2)

        const unpackedFolder = Path.join(cacheFolder(), fs.readdirSync(cacheFolder())[0])
        fs.utimesSync(unpackedFolder, 1, 1)
        await removeUnusedAudio([path])
        expect(getFiles()).to.have.length(2)
        await removeUnusedAudio([])
        expect(fs.readdirSync(cacheFolder())).to.deep.equal([])
      })
    })

    it('only handles paths in an epub file', async () => {
      const inFolder = Path.join(folder, 'folder.epub', 'a.mp3')
      fs.mkdirSync(Path.dirname(inFolder))
      fs.writeFileSync(inFolder, 'audio')
      expect(await resolveEpubAudio(inFolder)).to.equal(null)
      expect(await getFfmpegInput(inFolder)).to.equal(inFolder)
      expect(await getFfmpegInput(`${path}/OEBPS/Audio/é.mp4`)).to.match(/^subfile,,start,\d+,end,\d+,,:\/.*It's a book\.epub$/)
      expect((await request(inFolder)).status).to.equal(501)
      expect((await request(`${path}/OEBPS/Audio/missing.mp4`)).status).to.equal(404)
    })

    it('does not log an error when the player closes the connection', async () => {
      await createEpub(path, [{ audio: 'Audio/é.mp4', content: content.repeat(200) }])
      const address = { port: server.address().port, path: `/?${new URLSearchParams({ path: `${path}/OEBPS/Audio/é.mp4` })}`, agent: false }
      for (const closeAt of ['socket', 'response']) {
        await new Promise((resolve) => {
          const req = http.request(address)
          req.on('error', () => {})
          req.on('close', resolve)
          req.on(closeAt, () => setTimeout(() => req.destroy(), 0))
          req.end()
        })
      }
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(Logger.error.args).to.deep.equal([])
    })

    it('sends the whole file, a part of it, or only the headers', async () => {
      const audioPath = `${path}/OEBPS/Audio/é.mp4`
      const whole = await request(audioPath)
      expect([whole.status, whole.body === content, whole.headers['content-type'], whole.headers['accept-ranges']]).to.deep.equal([200, true, 'audio/mp4', 'bytes'])

      const part = async (range, headers) => {
        const res = await request(audioPath, { headers: { Range: range, ...headers } })
        return [res.status, res.headers['content-range'], res.body.length, res.body.slice(0, 12)]
      }
      expect(await part('bytes=5-14')).to.deep.equal([206, 'bytes 5-14/100000', 10, '5678901234'])
      expect(await part('bytes=99995-')).to.deep.equal([206, 'bytes 99995-99999/100000', 5, '56789'])
      expect(await part('bytes=-3')).to.deep.equal([206, 'bytes 99997-99999/100000', 3, '789'])
      expect((await part('bytes=100000-')).slice(0, 2)).to.deep.equal([416, 'bytes */100000'])
      expect((await part('bytes=0-1', { 'If-Range': '"another version"' }))[0]).to.equal(200)
      expect((await part('bytes=0-1', { 'If-Range': whole.headers.etag }))[0]).to.equal(206)

      const head = await request(audioPath, { method: 'HEAD' })
      expect([head.status, head.headers['content-length'], head.body]).to.deep.equal([200, '100000', ''])
      expect((await request(audioPath, { headers: { 'If-None-Match': whole.headers.etag } })).status).to.equal(304)
      expect((await request(audioPath, { download: 'é.mp4' })).headers['content-disposition']).to.contain('attachment')
    })
  })
})
