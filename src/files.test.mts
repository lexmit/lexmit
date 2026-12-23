import assert from 'node:assert/strict'
import fs from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import {
    detectIndent,
    readUnlinkedFile,
    serializeLocale,
    unchangedFiles,
    writeLocaleAtomically,
    writeSerializedFileAtomically,
} from './files.mts'

function fixture(t: TestContext) {
    const directory = fs.mkdtempSync(join(tmpdir(), 'lexmit-i18n-files-'))
    t.after(() => {
        t.mock.restoreAll()
        fs.rmSync(directory, { recursive: true, force: true })
    })
    return { directory, path: join(directory, 'de.json') }
}

test('locale serialization preserves nested values and ends with one newline', () => {
    assert.equal(
        serializeLocale({ group: { value: '? Grüße\n' }, empty: '' }),
        '{\n    "group": {\n        "value": "? Grüße\\n"\n    },\n    "empty": ""\n}\n'
    )
})

test('a rewritten locale keeps its indentation and a new one copies the English file', (t) => {
    const { directory, path } = fixture(t)
    fs.writeFileSync(join(directory, 'en.json'), '{\n  "key": "Hello"\n}\n')
    writeLocaleAtomically(path, { key: 'Hallo' })
    assert.equal(fs.readFileSync(path, 'utf8'), '{\n  "key": "Hallo"\n}\n')

    fs.writeFileSync(path, '{\n\t"key": "Hallo"\n}\n')
    writeLocaleAtomically(path, { key: '? Hallo' })
    assert.equal(fs.readFileSync(path, 'utf8'), '{\n\t"key": "? Hallo"\n}\n')

    assert.equal(detectIndent('{}\n'), '    ')
})

test('atomic writer creates, skips identical bytes, and replaces without temporary files', (t) => {
    const { directory, path } = fixture(t)
    assert.equal(writeLocaleAtomically(path, { key: 'Hallo' }), true)
    const before = fs.statSync(path)
    assert.equal(writeLocaleAtomically(path, { key: 'Hallo' }), false)
    assert.equal(fs.statSync(path).mtimeMs, before.mtimeMs)
    assert.equal(writeLocaleAtomically(path, { key: '? Grüß dich' }), true)
    assert.equal(fs.readFileSync(path, 'utf8'), serializeLocale({ key: '? Grüß dich' }))
    assert.deepEqual(fs.readdirSync(directory), ['de.json'])
})

test('failed replacement preserves the destination and removes the temporary file', (t) => {
    const { directory, path } = fixture(t)
    fs.writeFileSync(path, 'original')
    const failure = new Error('rename denied')
    t.mock.method(fs, 'renameSync', () => {
        throw failure
    })
    assert.throws(
        () => writeSerializedFileAtomically(path, 'replacement'),
        (error: Error) => {
            assert.match(error.message, /Failed to replace locale file/)
            assert.equal(error.cause, failure)
            return true
        }
    )
    assert.equal(fs.readFileSync(path, 'utf8'), 'original')
    assert.deepEqual(fs.readdirSync(directory), ['de.json'])
})

test('failed cleanup retains both errors and identifies the recoverable temporary file', (t) => {
    const { directory, path } = fixture(t)
    fs.writeFileSync(path, 'original')
    const replacementError = new Error('rename denied')
    const cleanupError = new Error('cleanup denied')
    t.mock.method(fs, 'renameSync', () => {
        throw replacementError
    })
    t.mock.method(fs, 'unlinkSync', () => {
        throw cleanupError
    })
    assert.throws(
        () => writeSerializedFileAtomically(path, 'replacement'),
        (error: Error) => {
            assert.ok(error instanceof AggregateError)
            assert.deepEqual(error.errors, [replacementError, cleanupError])
            assert.equal(error.cause, cleanupError)
            const temporary = fs.readdirSync(directory).find((name) => name.endsWith('.tmp'))
            assert.ok(temporary)
            assert.ok(error.message.includes(join(directory, temporary)))
            assert.equal(fs.readFileSync(join(directory, temporary), 'utf8'), 'replacement')
            return true
        }
    )
    assert.equal(fs.readFileSync(path, 'utf8'), 'original')
})

test('read failure propagates before creating a temporary file', (t) => {
    const { directory, path } = fixture(t)
    fs.writeFileSync(path, 'original')
    const failure = new Error('read denied')
    t.mock.method(fs, 'readFileSync', () => {
        throw failure
    })
    assert.throws(
        () => writeSerializedFileAtomically(path, 'replacement'),
        (error) => error === failure
    )
    assert.deepEqual(fs.readdirSync(directory), ['de.json'])
})

test('temporary file creation failure leaves existing destination intact', (t) => {
    const { directory, path } = fixture(t)
    fs.writeFileSync(path, 'original')
    const failure = new Error('write denied')
    t.mock.method(fs, 'writeFileSync', () => {
        throw failure
    })
    assert.throws(
        () => writeSerializedFileAtomically(path, 'replacement'),
        (error) => error === failure
    )
    assert.equal(fs.readFileSync(path, 'utf8'), 'original')
    assert.deepEqual(fs.readdirSync(directory), ['de.json'])
})

test('a temporary file left by a dead process is removed after a wait', (t) => {
    const { directory, path } = fixture(t)
    fs.writeFileSync(path, 'original')
    fs.writeFileSync(join(directory, '.de.json.tmp'), 'left over')
    let now = 0
    t.mock.method(performance, 'now', () => (now += 1_000))
    assert.equal(writeSerializedFileAtomically(path, 'replacement'), true)
    assert.equal(fs.readFileSync(path, 'utf8'), 'replacement')
    assert.deepEqual(fs.readdirSync(directory), ['de.json'])
})

test('a save waits while another process holds the temporary file', (t) => {
    const { directory, path } = fixture(t)
    fs.writeFileSync(path, 'original')
    const temporary = join(directory, '.de.json.tmp')
    fs.writeFileSync(temporary, 'theirs')
    let waits = 0
    t.mock.method(Atomics, 'wait', () => {
        waits += 1
        assert.equal(fs.readFileSync(path, 'utf8'), 'original')
        // The other process finishes its save.
        if (waits === 3) fs.renameSync(temporary, path)
        return 'timed-out'
    })
    const unchanged = unchangedFiles([path])
    assert.throws(
        () => writeSerializedFileAtomically(path, 'ours', () => unchanged(path)),
        /de\.json changed before it could be saved\./
    )
    assert.equal(waits, 3)
    assert.equal(fs.readFileSync(path, 'utf8'), 'theirs')
    assert.deepEqual(fs.readdirSync(directory), ['de.json'])
})

test('unchangedFiles notices edited, created and deleted files', (t) => {
    const { directory, path } = fixture(t)
    const other = join(directory, 'en.json')
    fs.writeFileSync(path, 'a')
    const unchanged = unchangedFiles([path, other])
    unchanged(path, other)

    fs.writeFileSync(path, 'b')
    assert.throws(() => unchanged(path), /de\.json changed/)
    fs.rmSync(path)
    assert.throws(() => unchanged(path), /de\.json changed/)
    fs.writeFileSync(path, 'a')
    unchanged(path, other)

    fs.writeFileSync(other, '')
    assert.throws(() => unchanged(path, other), /en\.json changed/)
})

test('the writer refuses a symbolic link, before writing and before the rename', (t) => {
    const { directory, path } = fixture(t)
    const outside = join(directory, 'outside.json')
    fs.writeFileSync(outside, 'outside')
    fs.symlinkSync(outside, path)
    assert.throws(() => readUnlinkedFile(path), /de\.json is a symbolic link/u)
    assert.throws(() => writeSerializedFileAtomically(path, '{}\n'), /de\.json is a symbolic link/u)
    fs.unlinkSync(path)
    const swap = () => fs.symlinkSync(outside, path)
    assert.throws(() => writeSerializedFileAtomically(path, '{}\n', swap), /Failed to replace/u)
    assert.equal(fs.lstatSync(path).isSymbolicLink(), true)
    assert.equal(fs.readFileSync(outside, 'utf8'), 'outside')
    assert.deepEqual(fs.readdirSync(directory).sort(), ['de.json', 'outside.json'])
})
