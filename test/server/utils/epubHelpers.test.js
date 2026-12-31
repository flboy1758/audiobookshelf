const { expect } = require('chai')
const fs = require('fs')
const os = require('os')
const Path = require('path')
const { pipeline } = require('stream/promises')
const archiver = require('../../../server/libs/archiver')
const StreamZip = require('../../../server/libs/nodeStreamZip')
const { getEpubWithoutOverlayAudio } = require('../../../server/utils/epubHelpers')

const overlay = (...sources) => `<smil xmlns="http://www.w3.org/ns/SMIL"><body>${sources.map((src) => `<par><text src="../text/one.html#s0"/><audio src="${src}" clipBegin="0s" clipEnd="1s"/></par>`).join('')}</body></smil>`

describe('epubHelpers', () => {
  let folder

  beforeEach(() => {
    folder = fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-epub-test-'))
  })

  afterEach(() => {
    fs.readdirSync(folder).forEach((name) => fs.unlinkSync(Path.join(folder, name)))
    fs.rmdirSync(folder)
  })

  async function createEpub(files) {
    const path = Path.join(folder, 'book.epub')
    const archive = archiver('zip')
    archive.append('application/epub+zip', { name: 'mimetype', store: true })
    for (const [name, content] of Object.entries(files)) archive.append(content, { name })
    archive.finalize()
    await pipeline(archive, fs.createWriteStream(path))
    return path
  }

  async function readZip(path) {
    const zip = new StreamZip.async({ file: path })
    const files = {}
    for (const name of Object.keys(await zip.entries())) files[name] = (await zip.entryData(name)).toString('utf8')
    await zip.close()
    return files
  }

  it('leaves out only the audio that the overlays play', async () => {
    const files = {
      'OEBPS/text/one.html': '<p id="s0">Some text. '.repeat(50000),
      'OEBPS/text/döner.html': 'Grüße',
      'OEBPS/overlays/one.smil': overlay('../Audio/Anna%20%26%20Bob.mp4', '../Audio/it&apos;s.mp3'),
      'OEBPS/sounds/click.mp3': 'a sound used by the text'
    }
    const path = await createEpub({ ...files, 'OEBPS/Audio/Anna & Bob.mp4': 'x'.repeat(100000), "OEBPS/Audio/it's.mp3": 'y' })

    const epub = await getEpubWithoutOverlayAudio(path)
    const copyPath = Path.join(folder, 'copy.epub')
    await pipeline(epub.createStream(), fs.createWriteStream(copyPath))

    expect(await readZip(copyPath)).to.deep.equal({ mimetype: 'application/epub+zip', ...files })
    expect(fs.statSync(copyPath).size).to.equal(epub.size)
    // Readers identify an epub by its first file
    expect(fs.readFileSync(copyPath).subarray(30, 58).toString()).to.equal('mimetypeapplication/epub+zip')
  })

  it('returns null for an epub without overlays, even if it has audio', async () => {
    const path = await createEpub({ 'text/one.html': 'text', 'sounds/click.mp3': 'sound' })
    expect(await getEpubWithoutOverlayAudio(path)).to.equal(null)
  })

  it('returns null when the audio of the overlays is not in the epub', async () => {
    const path = await createEpub({ 'overlays/one.smil': overlay('../Audio/one.mp3') })
    expect(await getEpubWithoutOverlayAudio(path)).to.equal(null)
  })

  it('rejects a file that is not a zip', async () => {
    const path = Path.join(folder, 'broken.epub')
    fs.writeFileSync(path, 'not a zip')
    const error = await getEpubWithoutOverlayAudio(path).catch((e) => e)
    expect(error).to.be.instanceOf(Error)
  })
})
