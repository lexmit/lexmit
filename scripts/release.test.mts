import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bumpVersion, release, releaseChangelog } from './release.mts'

test('versions bump by the requested part and reset the lower parts', () => {
    assert.equal(bumpVersion('0.1.0', 'patch'), '0.1.1')
    assert.equal(bumpVersion('0.1.3', 'minor'), '0.2.0')
    assert.equal(bumpVersion('0.4.2', 'major'), '1.0.0')
    assert.throws(() => bumpVersion('0.2.0-beta.1', 'patch'), /plain x\.y\.z/u)
})

test('released entries move under the new version and Unreleased starts empty', () => {
    const changelog = [
        '# Changelog',
        '',
        '## Unreleased',
        '',
        '### Fixed',
        '',
        '- A fix.',
        '',
        '## 0.1.0',
        '',
        '- First release.',
        '',
    ].join('\n')
    assert.equal(
        releaseChangelog(changelog, '0.1.1'),
        [
            '# Changelog',
            '',
            '## Unreleased',
            '',
            '## 0.1.1',
            '',
            '### Fixed',
            '',
            '- A fix.',
            '',
            '## 0.1.0',
            '',
            '- First release.',
            '',
        ].join('\n')
    )
})

test('a release with nothing under Unreleased is refused', () => {
    assert.throws(
        () => releaseChangelog('# Changelog\n\n## Unreleased\n\n## 0.1.0\n\n- First.\n', '0.1.1'),
        /Unreleased section in CHANGELOG\.md is empty/u
    )
    assert.throws(() => releaseChangelog('# Changelog\n', '0.1.1'), /no "## Unreleased"/u)
})

test('an existing tag stops the release before anything changes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'lexmit-release-'))
    const git = (...args: string[]) =>
        execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim()
    const cwd = process.cwd()
    try {
        git('init', '-q', '-b', 'main')
        git('config', 'user.name', 'Release Test')
        git('config', 'user.email', 'release@example.test')
        git('config', 'commit.gpgsign', 'false')
        git('config', 'tag.gpgsign', 'false')
        writeFileSync(join(dir, 'package.json'), '{\n    "version": "0.1.0"\n}\n')
        writeFileSync(join(dir, 'CHANGELOG.md'), '# Changelog\n\n## Unreleased\n\n- A fix.\n')
        git('add', '.')
        git('commit', '-qm', 'start')
        git('tag', '-a', 'v0.1.1', '-m', 'v0.1.1')
        const head = git('rev-parse', 'HEAD')

        process.chdir(dir)
        assert.throws(() => release('patch'), /^Error: Tag v0\.1\.1 already exists$/u)
        assert.equal(git('rev-parse', 'HEAD'), head)
        assert.equal(git('status', '--porcelain'), '')
    } finally {
        process.chdir(cwd)
        rmSync(dir, { recursive: true, force: true })
    }
})
