const fs = require('fs')
const os = require('os')
const Path = require('path')
const { pipeline } = require('stream/promises')
const archiver = require('../../../server/libs/archiver')

/** Create an empty folder with the given files. Returns the path, without symbolic links. */
function createFolder() {
  return fs.realpathSync(fs.mkdtempSync(Path.join(os.tmpdir(), 'abs-epub-test-')))
}

/** Remove a folder made with createFolder */
function removeFolder(folder) {
  const entries = fs.readdirSync(folder, { recursive: true, withFileTypes: true }).map((entry) => ({ path: Path.join(entry.parentPath, entry.name), isFolder: entry.isDirectory() }))
  entries.filter((entry) => !entry.isFolder).forEach((entry) => fs.unlinkSync(entry.path))
  const folders = entries.filter((entry) => entry.isFolder).sort((a, b) => b.path.length - a.path.length)
  folders.forEach((entry) => fs.rmdirSync(entry.path))
  fs.rmdirSync(folder)
}

/**
 * Create an epub with media overlays
 *
 * @param {string} path
 * @param {{ audio?: string, title?: string, clipBegin?: string, content?: string }[]} sections - in reading order. Sections without audio have no overlay.
 * @param {{ compressed?: boolean, files?: Record<string, string>, nav?: string, bookTitle?: string }} [options]
 */
async function createEpub(path, sections, options = {}) {
  const items = sections.map((section, i) => `<item id="t${i}" href="text/${i}.html" media-type="application/xhtml+xml"${section.audio ? ` media-overlay="o${i}"` : ''}/><item id="o${i}" href="overlays/${i}.smil" media-type="application/smil+xml"/>`)
  const links = sections.map((section, i) => (section.title ? `<li><a href="text/${i}.html">${section.title}</a></li>` : ''))
  const files = {
    'META-INF/container.xml': '<container><rootfiles><rootfile full-path="OEBPS/book.opf"/></rootfiles></container>',
    'OEBPS/book.opf': `<package xmlns:dc="http://purl.org/dc/elements/1.1/"><metadata><dc:title>${options.bookTitle || 'Epub Title'}</dc:title><dc:creator opf:role="aut">Epub Author</dc:creator></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${items.join('')}</manifest><spine>${sections.map((_, i) => `<itemref idref="t${i}"/>`).join('')}</spine></package>`,
    'OEBPS/nav.xhtml': options.nav || `<html><body><nav epub:type="landmarks"><a href="text/0.html">Start</a></nav><nav epub:type="toc"><ol>${links.join('')}</ol></nav></body></html>`
  }
  const audio = {}
  sections.forEach((section, i) => {
    files[`OEBPS/text/${i}.html`] = `<p id="s0">Text ${i}</p>`
    if (!section.audio) return
    files[`OEBPS/overlays/${i}.smil`] = `<smil><body><par><text src="../text/${i}.html#s0"/><audio src="../${encodeURI(section.audio)}" clipBegin="${section.clipBegin || '0s'}" clipEnd="9s"/></par></body></smil>`
    audio[`OEBPS/${section.audio}`] = section.content || `audio of ${section.audio}`
  })

  const archive = archiver('zip')
  archive.append('application/epub+zip', { name: 'mimetype', store: true })
  for (const [name, content] of Object.entries({ ...files, ...options.files })) archive.append(content, { name })
  for (const [name, content] of Object.entries(audio)) archive.append(content, { name, store: !options.compressed })
  archive.finalize()
  await pipeline(archive, fs.createWriteStream(path))
  return path
}

module.exports = { createFolder, removeFolder, createEpub }
