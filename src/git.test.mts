import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, renameSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createGitAdapter, gitExecutable } from './git.mts'
import { analyzeCommittedHistory, type HistoryGit } from './history.mts'

function git(cwd: string, args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

test('batched trees match ls-tree through unrelated work, renames, modes, deletion and gitlinks', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-i18n-git-batch-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    git(cwd, ['init', '-q', '-b', 'main'])
    git(cwd, ['config', 'user.name', 'Git Test'])
    git(cwd, ['config', 'user.email', 'git@example.test'])
    git(cwd, ['config', 'commit.gpgsign', 'false'])
    git(cwd, ['config', 'core.autocrlf', 'false'])
    mkdirSync(join(cwd, 'i18n'))
    writeFileSync(join(cwd, 'i18n/en.json'), '{"a":"A"}')
    writeFileSync(join(cwd, 'i18n/de.json'), '{"a":"X"}')
    git(cwd, ['add', '-A'])
    git(cwd, ['commit', '-qm', 'baseline'])
    const baseline = git(cwd, ['rev-parse', 'HEAD'])
    const blob = git(cwd, ['rev-parse', 'HEAD:i18n/de.json'])
    writeFileSync(join(cwd, 'unrelated'), 'unrelated')
    git(cwd, ['add', '-A'])
    git(cwd, ['commit', '-qm', 'unrelated'])
    for (const mode of ['100755', '120000', '160000', '100644']) {
        git(cwd, [
            'update-index',
            '--cacheinfo',
            mode + ',' + (mode === '160000' ? baseline : blob) + ',i18n/de.json',
        ])
        git(cwd, ['commit', '-qm', 'mode ' + mode])
    }
    renameSync(join(cwd, 'i18n/de.json'), join(cwd, 'i18n/fr.json'))
    git(cwd, ['add', '-A'])
    git(cwd, ['commit', '-qm', 'rename'])
    rmSync(join(cwd, 'i18n/fr.json'))
    git(cwd, ['add', '-A'])
    git(cwd, ['commit', '-qm', 'delete'])
    writeFileSync(join(cwd, 'i18n/fr.json'), '{"a":"Y"}')
    git(cwd, ['add', '-A'])
    git(cwd, ['commit', '-qm', 'recreate'])
    const adapter = createGitAdapter({ cwd })
    const commits = adapter.localeCommits(baseline, ['HEAD'], 'i18n')
    const revisions = [baseline, ...commits.map(({ id }) => id)]
    const before = adapter.counters.gitCalls
    const trees = adapter.treesAtRevisions(revisions, 'i18n')
    assert.equal(adapter.counters.gitCalls - before, 2)
    for (const [revision, tree] of trees)
        assert.deepEqual([...tree], [...adapter.treeBlobs(revision, 'i18n')])
    const batched = analyzeCommittedHistory({ cwd, baseline, localeDir: 'i18n' })
    const unbatchedAdapter: HistoryGit = createGitAdapter({ cwd })
    delete unbatchedAdapter.treesAtRevisions
    const unbatched = analyzeCommittedHistory({
        cwd,
        baseline,
        localeDir: 'i18n',
        git: unbatchedAdapter,
    })
    const { stats: batchedStats, ...batchedResult } = batched
    const { stats: unbatchedStats, ...unbatchedResult } = unbatched
    assert.deepEqual(batchedResult, unbatchedResult)
    assert.equal(batchedStats.gitCalls, 10)
    assert.equal(unbatchedStats.gitCalls, 8 + revisions.length)
})

test('a merge of two identical changes is still the last locale commit', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-i18n-git-merge-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    git(cwd, ['init', '-q', '-b', 'main'])
    git(cwd, ['config', 'user.name', 'Git Test'])
    git(cwd, ['config', 'user.email', 'git@example.test'])
    git(cwd, ['config', 'commit.gpgsign', 'false'])
    mkdirSync(join(cwd, 'i18n'))
    function change(text: string) {
        writeFileSync(join(cwd, 'i18n/de.json'), JSON.stringify({ a: text }))
        git(cwd, ['add', '-A'])
        git(cwd, ['commit', '-qm', text])
        return git(cwd, ['rev-parse', 'HEAD'])
    }
    const base = change('A')
    git(cwd, ['checkout', '-q', '-b', 'side'])
    const side = change('B')
    git(cwd, ['checkout', '-q', 'main'])
    writeFileSync(join(cwd, 'main.txt'), 'main')
    const main = change('B')
    git(cwd, ['merge', '-q', '-m', 'merge', 'side'])
    const merge = git(cwd, ['rev-parse', 'HEAD'])
    git(cwd, ['commit', '-q', '--allow-empty', '-m', 'unrelated'])

    const adapter = createGitAdapter({ cwd })
    assert.equal(adapter.lastLocaleCommit(base, 'HEAD', 'i18n'), merge)
    assert.equal(adapter.lastLocaleCommit(base, 'side', 'i18n'), side)
    assert.equal(adapter.lastLocaleCommit(base, base, 'i18n'), undefined)
    // side doesn't contain main, so nothing on it comes after that baseline.
    assert.equal(adapter.lastLocaleCommit(main, 'side', 'i18n'), undefined)
    assert.deepEqual(adapter.localeCommits(main, ['HEAD'], 'i18n'), [])
    assert.deepEqual(adapter.localeCommits(base, ['HEAD'], 'i18n').at(-1), {
        id: merge,
        parents: [main, side],
    })
})

test('pathspec settings inherited from Git do not hide locale commits', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-i18n-git-pathspec-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    git(cwd, ['init', '-q', '-b', 'main'])
    git(cwd, ['config', 'user.name', 'Git Test'])
    git(cwd, ['config', 'user.email', 'git@example.test'])
    git(cwd, ['config', 'commit.gpgsign', 'false'])
    mkdirSync(join(cwd, 'i18n'))
    for (const text of ['A', 'B']) {
        writeFileSync(join(cwd, 'i18n/en.json'), JSON.stringify({ a: text }))
        git(cwd, ['add', '-A'])
        git(cwd, ['commit', '-qm', text])
    }
    const base = git(cwd, ['rev-parse', 'HEAD~1'])
    for (const name of ['LITERAL', 'GLOB', 'NOGLOB', 'ICASE']) {
        const variable = `GIT_${name}_PATHSPECS`
        const previous = process.env[variable]
        process.env[variable] = '1'
        try {
            const adapter = createGitAdapter({ cwd })
            assert.equal(adapter.localeCommits(base, ['HEAD'], 'i18n').length, 1, variable)
            assert.equal(adapter.treeBlobs('HEAD', 'i18n').size, 1, variable)
        } finally {
            if (previous === undefined) delete process.env[variable]
            else process.env[variable] = previous
        }
    }
})

const baseline = 'a'.repeat(40)
const revision = 'b'.repeat(40)
const oldBlob = 'c'.repeat(40)
const newBlob = 'd'.repeat(40)
const record = ':100644 100644 ' + oldBlob + ' ' + newBlob + ' M'
function adapterWithOutput(output: string) {
    return createGitAdapter({
        cwd: '.',
        run: (args) => ({
            status: 0,
            stderr: Buffer.alloc(0),
            stdout: Buffer.from(
                args[0] === 'ls-tree' ? '100644 blob ' + oldBlob + '\ti18n/de.json\0' : output
            ),
        }),
    })
}

test('NUL framing preserves tabs and newlines in diff paths', () => {
    const path = 'i18n/tab\tline\n.json'
    const output =
        revision + '\0:000000 100644 ' + '0'.repeat(40) + ' ' + newBlob + ' A\0' + path + '\0'
    assert.equal(
        adapterWithOutput(output)
            .treesAtRevisions([baseline, revision], 'i18n')
            .get(revision)!
            .get(path),
        newBlob
    )
})

for (const [name, output] of [
    ['missing revision', ''],
    ['unterminated record', revision + '\0' + record + '\0i18n/de.json'],
    ['wrong revision', baseline + '\0'],
    ['changes before revision', record + '\0i18n/de.json\0'],
    ['invalid record', revision + '\0:broken\0i18n/de.json\0'],
    ['missing path', revision + '\0' + record + '\0'],
    ['out-of-scope path', revision + '\0' + record + '\0elsewhere/de.json\0'],
    [
        'wrong previous object',
        revision + '\0' + record.replace(oldBlob, newBlob) + '\0i18n/de.json\0',
    ],
    [
        'unsupported mode',
        revision + '\0' + record.replace('100644 100644', '100644 100600') + '\0i18n/de.json\0',
    ],
    ['empty intermediate record', revision + '\0\0'],
] satisfies [string, string][]) {
    test('malformed diff transport refuses ' + name, () => {
        assert.throws(
            () => adapterWithOutput(output).treesAtRevisions([baseline, revision], 'i18n'),
            /git diff-tree/
        )
    })
}

test('on Windows Git is found only in absolute PATH folders', () => {
    const anything = () => true
    const unsafe = '.;tools;\\Git\\cmd;\\;\\\\server;C:'
    assert.throws(() => gitExecutable('win32', unsafe, anything), /Git was not found/u)
    const quoted = (candidate: string) => candidate === 'C:\\Tools;Git\\cmd\\git.exe'
    assert.equal(
        gitExecutable('win32', '.;"C:\\Tools;Git\\cmd"', quoted),
        'C:\\Tools;Git\\cmd\\git.exe'
    )
    assert.equal(gitExecutable('win32', '//server/share', anything), '\\\\server\\share\\git.exe')
    const locked = (candidate: string) => {
        if (candidate.startsWith('C:')) throw new Error('EACCES')
        return true
    }
    assert.equal(gitExecutable('win32', 'C:\\Locked;D:\\Git', locked), 'D:\\Git\\git.exe')
})

test('Git reads more than 64 MiB of blob data in one batch', (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'lexmit-i18n-git-large-'))
    t.after(() => rmSync(cwd, { recursive: true, force: true }))
    git(cwd, ['init', '-q'])
    const ids = ['a', 'b'].map((letter) =>
        execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd,
            input: Buffer.alloc(33 * 1024 * 1024, letter),
            encoding: 'utf8',
        }).trim()
    )
    const blobs = createGitAdapter({ cwd }).readBlobs(ids)
    assert.deepEqual(
        ids.map((id) => blobs.get(id)!.length),
        [33 * 1024 * 1024, 33 * 1024 * 1024]
    )
})
