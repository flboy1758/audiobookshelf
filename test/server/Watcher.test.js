const { expect } = require('chai')
const sinon = require('sinon')
const Logger = require('../../server/Logger')
const Watcher = require('../../server/Watcher')

describe('Watcher', () => {
  let clock

  beforeEach(() => {
    clock = sinon.useFakeTimers()
    sinon.stub(Logger, 'debug')
  })

  afterEach(() => {
    clock.restore()
    sinon.restore()
  })

  it('stops ignoring every directory, also when they are removed shortly after each other', () => {
    Watcher.addIgnoreDir('/library/a')
    Watcher.addIgnoreDir('/library/b')
    Watcher.removeIgnoreDir('/library/a')
    clock.tick(1000)
    Watcher.removeIgnoreDir('/library/b')
    clock.tick(5000)
    expect(Watcher.ignoreDirs).to.deep.equal([])
    expect(Watcher.pendingDirsToRemoveFromIgnore).to.deep.equal([])
  })
})
