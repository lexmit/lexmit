import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { CONFIG_FILE } from './config.mts'
import { createGitAdapter } from './git.mts'
import {
    analyzeCommittedHistory,
    BASELINE_ORIGIN,
    describeHistoryAvailability,
    describeHistoryBaseline,
    HISTORY_UNAVAILABLE,
    I18nHistoryDataError,
    I18nHistoryUnavailableError,
    resolveHistoryBaseline,
    summarizeHistory,
} from './history.mts'
import type { CliOutput } from './io.mts'
import { runI18nStatus } from './translate.mts'
import { runI18nEnforcement } from './verify.mts'

const LOCALE_DIR = 'i18n'
const LAYOUT = {
    localeDir: LOCALE_DIR,
    readme: 'README.md',
    statusAssetDir: 'assets/status',
    contributorsFile: 'contributors.json',
    translationGuide: 'docs/translating.md',
}
// A number is not a locale value, so a commit holding this file can never be a baseline.
const INVALID = { en: { key: 'Hello' }, de: { key: 42 } }
const VALID = { en: { key: 'Hello' }, de: { key: 'Hallo' } }

function git(cwd: string, args: string[]) {
    return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
}

function createRepo() {
    const dir = mkdtempSync(join(tmpdir(), 'lexmit-baseline-'))
    git(dir, ['init', '-q', '-b', 'main'])
    git(dir, ['config', 'user.email', 'baseline@example.test'])
    git(dir, ['config', 'user.name', 'Baseline Test'])
    git(dir, ['config', 'commit.gpgsign', 'false'])
    git(dir, ['config', 'core.autocrlf', 'false'])
    mkdirSync(join(dir, LOCALE_DIR), { recursive: true })
    return dir
}

function withRepo(run: (dir: string) => unknown) {
    const dir = createRepo()
    try {
        return run(dir)
    } finally {
        rmSync(dir, { recursive: true, force: true })
    }
}

function writeLocales(dir: string, locales: Record<string, unknown>) {
    for (const [id, bundle] of Object.entries(locales)) {
        writeFileSync(join(dir, LOCALE_DIR, `${id}.json`), JSON.stringify(bundle, null, 4))
    }
}

function writeConfig(dir: string, extra: Record<string, unknown> = {}) {
    writeFileSync(join(dir, CONFIG_FILE), JSON.stringify({ ...LAYOUT, ...extra }, null, 4))
}

function commit(dir: string, message: string) {
    git(dir, ['add', '-A'])
    git(dir, ['commit', '-q', '-m', message])
    return git(dir, ['rev-parse', 'HEAD'])
}

function shallowClone(dir: string, depth = 1) {
    const clone = mkdtempSync(join(tmpdir(), 'lexmit-baseline-shallow-'))
    rmSync(clone, { recursive: true, force: true })
    const url = `file:///${dir.replace(/\\/g, '/')}`
    execFileSync('git', ['clone', '-q', `--depth=${depth}`, url, clone], { stdio: 'pipe' })
    assert.equal(git(clone, ['rev-parse', '--is-shallow-repository']), 'true')
    return clone
}

function output() {
    let value = ''
    const stream: CliOutput = { write: (chunk) => (value += chunk) }
    return { stream, value: () => value }
}

function verify(dir: string, args: string[] = []) {
    const stdout = output()
    const stderr = output()
    const status = runI18nEnforcement(args, {
        cwd: dir,
        localeDir: LOCALE_DIR,
        stdout: stdout.stream,
        stderr: stderr.stream,
    })
    return { status, stdout: stdout.value(), stderr: stderr.value() }
}

function derived(dir: string) {
    const baseline = resolveHistoryBaseline({ cwd: dir })
    assert.equal(baseline.origin, BASELINE_ORIGIN.DERIVED)
    return baseline.commit
}

// Every merge strategy below starts from a main branch whose locale files fail validation,
// which is why no existing commit could serve as an explicit baseline.
function adoptionBranch(dir: string) {
    writeLocales(dir, INVALID)
    commit(dir, 'invalid locales')
    git(dir, ['switch', '-q', '-c', 'adopt'])
    writeLocales(dir, VALID)
    writeConfig(dir)
    return commit(dir, 'fix locales and adopt lexmit')
}

test('on the adopting branch the commit that adds the config is the baseline', () => {
    withRepo((dir) => {
        const adopting = adoptionBranch(dir)
        writeLocales(dir, { en: { key: 'Hello there' }, de: { key: '? Hallo' } })
        commit(dir, 'later English change')

        assert.equal(derived(dir), adopting)
        const history = analyzeCommittedHistory({ cwd: dir, localeDir: LOCALE_DIR })
        assert.equal(history.baseline, adopting)
        assert.equal(history.baselineOrigin, BASELINE_ORIGIN.DERIVED)
    })
})

test('a squash merge makes the squash commit the baseline', () => {
    withRepo((dir) => {
        writeLocales(dir, INVALID)
        commit(dir, 'invalid locales')
        git(dir, ['switch', '-q', '-c', 'adopt'])
        writeConfig(dir)
        commit(dir, 'adopt lexmit before the fixes')
        writeLocales(dir, VALID)
        commit(dir, 'fix locales')
        git(dir, ['switch', '-q', 'main'])
        git(dir, ['merge', '-q', '--squash', 'adopt'])
        const squash = commit(dir, 'adopt lexmit (#1)')

        assert.equal(derived(dir), squash)
        const result = verify(dir)
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /Semantic check passed/u)
    })
})

test('after a merge commit the baseline is still the commit that added the config', () => {
    withRepo((dir) => {
        const adopting = adoptionBranch(dir)
        git(dir, ['switch', '-q', 'main'])
        writeFileSync(join(dir, 'notes.txt'), 'unrelated')
        commit(dir, 'unrelated work on main')
        git(dir, ['merge', '-q', '--no-ff', '-m', 'Merge adopt', 'adopt'])

        assert.equal(derived(dir), adopting)
        assert.equal(verify(dir).status, 0)
    })
})

test('merging main into a branch from before adoption keeps the baseline of main', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        commit(dir, 'locales before lexmit')
        git(dir, ['switch', '-q', '-c', 'feature'])
        writeLocales(dir, INVALID)
        commit(dir, 'break a locale file before the baseline')
        writeLocales(dir, VALID)
        commit(dir, 'repair it')
        git(dir, ['switch', '-q', 'main'])
        writeConfig(dir)
        const adopting = commit(dir, 'adopt')
        writeLocales(dir, { en: { key: 'Hello there' }, de: { key: 'Hallo' } })
        commit(dir, 'later English change')
        git(dir, ['switch', '-q', 'feature'])
        git(dir, ['merge', '-q', '--no-ff', '-m', 'Merge main', 'main'])

        assert.equal(derived(dir), adopting)
        const history = analyzeCommittedHistory({ cwd: dir, localeDir: LOCALE_DIR })
        const entry = summarizeHistory(history).locales.get('de')!.entries.get('key')!
        assert.equal(entry.effectiveState, 'review')
    })
})

test('the baseline is the merge commit when the merge itself added the config', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        commit(dir, 'locales')
        git(dir, ['switch', '-q', '-c', 'side'])
        writeFileSync(join(dir, 'notes.txt'), 'side')
        commit(dir, 'side')
        git(dir, ['switch', '-q', 'main'])
        git(dir, ['merge', '-q', '--no-ff', '--no-commit', 'side'])
        writeConfig(dir)
        const adopting = commit(dir, 'merge and adopt')
        writeConfig(dir, { readme: 'docs/README.md' })
        commit(dir, 'edit the config')
        assert.equal(derived(dir), adopting)
    })
})

test('a shallow clone works only when nothing after the baseline is cut off', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        commit(dir, 'before the baseline')
        writeFileSync(join(dir, 'notes.txt'), 'baseline')
        const baseline = commit(dir, 'baseline')
        writeConfig(dir, { historyBaseline: baseline })
        commit(dir, 'adopt')
        const replayClone = (depth: number) => {
            const clone = shallowClone(dir, depth)
            try {
                return analyzeCommittedHistory({ cwd: clone, localeDir: LOCALE_DIR }).baseline
            } finally {
                rmSync(clone, { recursive: true, force: true })
            }
        }
        assert.equal(replayClone(2), baseline)

        git(dir, ['switch', '-q', '-c', 'side'])
        for (const text of ['1', '2', '3']) {
            writeFileSync(join(dir, 'side.txt'), text)
            commit(dir, text)
        }
        git(dir, ['switch', '-q', 'main'])
        git(dir, ['merge', '-q', '--no-ff', '-m', 'merge', 'side'])
        // The clone has the baseline but not the first commit of the side branch.
        assert.throws(() => replayClone(3), /is incomplete/u)
    })
})

test('historyBaseline refuses the id of an annotated tag and names its commit', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        const baseline = commit(dir, 'baseline')
        git(dir, ['tag', '-a', '-m', 'tag', 'v1'])
        writeConfig(dir, { historyBaseline: git(dir, ['rev-parse', 'v1']) })
        commit(dir, 'adopt')
        const { status, stderr } = verify(dir)
        assert.equal(status, 1)
        assert.match(stderr, new RegExp(`is a tag\\. Use its commit ${baseline} instead`, 'u'))
    })
})

test('a merge does not hide locale files that were broken when the config was added', () => {
    withRepo((dir) => {
        writeLocales(dir, INVALID)
        commit(dir, 'invalid locales')
        git(dir, ['switch', '-q', '-c', 'adopt'])
        writeConfig(dir)
        const adopting = commit(dir, 'adopt before the fixes')
        writeLocales(dir, VALID)
        commit(dir, 'fix locales')
        git(dir, ['switch', '-q', 'main'])
        git(dir, ['merge', '-q', '--no-ff', '-m', 'Merge adopt', 'adopt'])

        assert.equal(derived(dir), adopting)
        const result = verify(dir)
        assert.equal(result.status, 1)
        assert.match(result.stderr, /or set historyBaseline/u)
    })
})

test('a rebase merge makes the rebased commit the baseline', () => {
    withRepo((dir) => {
        const original = adoptionBranch(dir)
        writeFileSync(join(dir, 'later.txt'), 'later')
        commit(dir, 'later work on the branch')
        git(dir, ['switch', '-q', 'main'])
        writeFileSync(join(dir, 'notes.txt'), 'unrelated')
        commit(dir, 'unrelated work on main')
        git(dir, ['switch', '-q', 'adopt'])
        git(dir, ['rebase', '-q', 'main'])
        git(dir, ['switch', '-q', 'main'])
        git(dir, ['merge', '-q', '--ff-only', 'adopt'])
        const rebased = git(dir, ['rev-parse', 'HEAD~1'])

        assert.notEqual(rebased, original)
        assert.equal(derived(dir), rebased)
        assert.equal(verify(dir).status, 0)
    })
})

test('deleting and re-adding the config moves the baseline to the re-add', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        commit(dir, 'adopt')
        rmSync(join(dir, CONFIG_FILE))
        commit(dir, 'drop lexmit')
        writeConfig(dir)
        const readded = commit(dir, 'adopt again')
        writeLocales(dir, { en: { key: 'Hello there' }, de: { key: '? Hallo' } })
        commit(dir, 'later English change')

        assert.equal(derived(dir), readded)
    })
})

test('an explicit historyBaseline wins over derivation, even in a shallow clone', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        const explicit = commit(dir, 'valid locales')
        writeConfig(dir, { historyBaseline: explicit })
        const adding = commit(dir, 'adopt with an explicit baseline')
        assert.notEqual(adding, explicit)
        assert.deepEqual(resolveHistoryBaseline({ cwd: dir }), {
            commit: explicit,
            origin: BASELINE_ORIGIN.CONFIG,
        })
        assert.equal(
            analyzeCommittedHistory({ cwd: dir, localeDir: LOCALE_DIR }).baseline,
            explicit
        )

        // An explicit id needs no Git lookup, so a shallow clone does not stop it.
        const clone = shallowClone(dir)
        try {
            assert.equal(resolveHistoryBaseline({ cwd: clone }).commit, explicit)
        } finally {
            rmSync(clone, { recursive: true, force: true })
        }
    })
})

test('a shallow clone refuses to derive the baseline and never returns the tip', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        commit(dir, 'adopt')
        writeLocales(dir, { en: { key: 'Hello there' }, de: { key: '? Hallo' } })
        commit(dir, 'later English change')
        const clone = shallowClone(dir)
        try {
            // The tip of a depth 1 clone looks like it adds every file.
            const tip = git(clone, ['rev-parse', 'HEAD'])
            assert.equal(
                git(clone, [
                    'log',
                    '--first-parent',
                    '--diff-filter=A',
                    '--format=%H',
                    '-1',
                    '--',
                    CONFIG_FILE,
                ]),
                tip
            )
            assert.throws(
                () => resolveHistoryBaseline({ cwd: clone }),
                (error: I18nHistoryUnavailableError) =>
                    error instanceof I18nHistoryUnavailableError &&
                    error.reason === HISTORY_UNAVAILABLE.HISTORY_INCOMPLETE &&
                    /fetch-depth 0/u.test(error.message) &&
                    !error.message.includes(tip)
            )
            const availability = describeHistoryAvailability({
                cwd: clone,
                localeDir: LOCALE_DIR,
            })
            assert.equal(availability.available, false)
            assert.equal(availability.baseline, undefined)

            const result = verify(clone)
            assert.equal(result.status, 1)
            assert.match(result.stderr, /Deriving the baseline needs full history/u)
            assert.match(describeHistoryBaseline({ cwd: clone }), /^Baseline unavailable: /u)
        } finally {
            rmSync(clone, { recursive: true, force: true })
        }
    })
})

test('an uncommitted config stops history commands with a clear error', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        commit(dir, 'locales before lexmit')
        writeConfig(dir)

        const notCommitted = (error: I18nHistoryUnavailableError) =>
            error instanceof I18nHistoryUnavailableError &&
            error.reason === HISTORY_UNAVAILABLE.CONFIG_NOT_COMMITTED &&
            /lexmit\.config\.json is not committed yet/u.test(error.message) &&
            !/Fetch full history/u.test(error.message)
        assert.throws(() => resolveHistoryBaseline({ cwd: dir }), notCommitted)
        assert.throws(
            () => analyzeCommittedHistory({ cwd: dir, localeDir: LOCALE_DIR }),
            notCommitted
        )
        const result = verify(dir)
        assert.equal(result.status, 1)
        assert.match(result.stderr, /is not committed yet/u)
    })
})

test('a repository with no commits has no derived baseline either', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        assert.throws(
            () => resolveHistoryBaseline({ cwd: dir }),
            (error: I18nHistoryUnavailableError) =>
                error.reason === HISTORY_UNAVAILABLE.CONFIG_NOT_COMMITTED
        )
    })
})

test('verify --staged on the adopting commit checks the staged files alone', () => {
    withRepo((dir) => {
        writeLocales(dir, INVALID)
        commit(dir, 'invalid locales')
        writeLocales(dir, { en: { key: 'Hello', more: 'More' }, de: { key: 'Hallo' } })
        writeConfig(dir)
        git(dir, ['add', '-A'])

        const result = verify(dir, ['--staged'])
        assert.equal(result.status, 0, result.stderr)
        assert.match(
            result.stdout,
            /^Baseline this commit \(adds lexmit\.config\.json\)\nSemantic check passed/u
        )
        // The missing German key is marker work for the bot, not review debt.
        assert.match(result.stdout, /1 derived marker update\(s\) pending/u)

        // After the commit, the same files are the derived baseline.
        const adopting = commit(dir, 'adopt')
        assert.equal(derived(dir), adopting)
    })
})

test('verify --staged on the adopting commit still rejects invalid staged files', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        commit(dir, 'valid locales')
        writeLocales(dir, INVALID)
        writeConfig(dir)
        git(dir, ['add', '-A'])

        const result = verify(dir, ['--staged'])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /unsupported number content/u)
    })
})

test('verify --staged passes on the first commit of a new repository', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        git(dir, ['add', '-A'])
        const result = verify(dir, ['--staged'])
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /^Baseline this commit/u)
    })
})

test('verify --staged with a staged explicit baseline replays history as before', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        const explicit = commit(dir, 'valid locales')
        writeLocales(dir, { en: { key: 'Hello there' }, de: { key: '? Hallo' } })
        writeConfig(dir, { historyBaseline: explicit })
        git(dir, ['add', '-A'])
        const result = verify(dir, ['--staged'])
        assert.equal(result.status, 0, result.stderr)
        assert.match(result.stdout, /^Baseline [0-9a-f]{7} \(historyBaseline\)\n/u)
    })
})

function verifyStaged(cwd: string) {
    const cli = fileURLToPath(new URL('./cli.mts', import.meta.url))
    return spawnSync(process.execPath, [cli, 'verify', '--staged'], { cwd, encoding: 'utf8' })
}

test('verify --staged judges the staged config, whatever the working copy says', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        const adopting = commit(dir, 'adopt')
        const badBaseline = { historyBaseline: '1'.repeat(40) }
        for (const [edit, expected] of [
            [{ localeDir: 'missing' }, /English source locale is missing/u],
            [badBaseline, /is not present in this repository/u],
        ] as const) {
            writeConfig(dir, edit)
            git(dir, ['add', CONFIG_FILE])
            assert.match(verifyStaged(dir).stderr, expected)
            writeConfig(dir)
            assert.match(verifyStaged(dir).stderr, expected)
        }

        // A bad or missing working copy does not block a valid commit.
        writeConfig(dir, { historyBaseline: adopting })
        git(dir, ['add', CONFIG_FILE])
        for (const edit of [{ localeDir: 'missing' }, badBaseline]) {
            writeConfig(dir, edit)
            assert.match(verifyStaged(dir).stdout, /\(historyBaseline\)\nSemantic check passed/u)
        }
        writeFileSync(join(dir, CONFIG_FILE), '{')
        assert.equal(verifyStaged(join(dir, LOCALE_DIR)).status, 0)
        rmSync(join(dir, CONFIG_FILE))
        assert.equal(verifyStaged(dir).status, 0)
    })
})

test('verify --staged refuses a commit without a config at the Git root', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        commit(dir, 'adopt')
        git(dir, ['rm', '-q', '--cached', CONFIG_FILE])
        assert.match(verifyStaged(dir).stderr, /must be staged or committed at the Git/u)
        git(dir, ['add', '-N', CONFIG_FILE])
        assert.match(verifyStaged(dir).stderr, /must be staged or committed at the Git/u)

        const nested = join(dir, 'app')
        mkdirSync(nested)
        writeFileSync(join(nested, CONFIG_FILE), JSON.stringify(LAYOUT))
        git(dir, ['add', 'app'])
        assert.match(verifyStaged(nested).stderr, /must be staged or committed at the Git/u)
    })
})

test('verify --staged agrees with verify on repairs of a broken last commit', () => {
    const path = join(LOCALE_DIR, 'de.json')
    const breaks: Record<string, (dir: string) => void> = {
        'invalid JSON': (dir) => writeFileSync(join(dir, path), '{"key":'),
        'invalid UTF-8': (dir) =>
            writeFileSync(join(dir, path), Buffer.from('{"key":"\xff"}', 'latin1')),
        'missing English': (dir) => rmSync(join(dir, LOCALE_DIR, 'en.json')),
        'misnamed English': (dir) => {
            rmSync(join(dir, LOCALE_DIR, 'en.json'))
            writeFileSync(join(dir, LOCALE_DIR, 'EN.json'), '{')
        },
    }
    for (const [name, breakCommit] of Object.entries(breaks)) {
        withRepo((dir) => {
            writeLocales(dir, VALID)
            writeConfig(dir)
            commit(dir, 'adopt')
            breakCommit(dir)
            const broken = commit(dir, 'break')
            for (const [de, passes] of [
                [{ key: '! Hello' }, true],
                [{}, true],
                [{ key: 'Hallo' }, false],
                [{ key: '? Hallo' }, false],
                // Only a broken de.json hides whether this translation is new.
                [{ key: '! Hello', added: 'Neu' }, name.endsWith('English')],
            ] as const) {
                const label = `${name}: ${JSON.stringify(de)}`
                rmSync(join(dir, LOCALE_DIR, 'EN.json'), { force: true })
                const en = 'added' in de ? { ...VALID.en, added: 'New' } : VALID.en
                writeLocales(dir, { en, de })
                git(dir, ['add', '-A'])
                const staged = verify(dir, ['--staged'])
                assert.notEqual(verify(dir).status, 0, label)
                commit(dir, 'repair')
                for (const result of [staged, verify(dir)]) {
                    if (passes) assert.equal(result.status, 0, label + result.stderr)
                    else assert.match(result.stderr, /Insufficient historical evidence/u, label)
                }
                git(dir, ['reset', '-q', '--hard', broken])
            }
        })
    }
})

test('verify --staged still refuses to remove a language whose file is broken', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        commit(dir, 'adopt')
        writeFileSync(join(dir, LOCALE_DIR, 'de.json'), '{')
        commit(dir, 'break')
        git(dir, ['rm', '-q', `${LOCALE_DIR}/de.json`])
        assert.match(verifyStaged(dir).stderr, /target locale is missing: de/u)
    })
})

test('verify --staged reads only the regular files the commit would hold', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        commit(dir, 'adopt')
        writeLocales(dir, { de: { key: 'Moin' }, fr: { key: 'Salut' } })
        git(dir, ['add', `${LOCALE_DIR}/de.json`])
        git(dir, ['add', '-N', `${LOCALE_DIR}/fr.json`])
        assert.equal(verifyStaged(dir).status, 0)

        // A link's text can be valid JSON, but a checkout reads the file it points to.
        const link = execFileSync('git', ['hash-object', '-w', '--stdin'], {
            cwd: dir,
            input: '{"key":"Hallo"}',
            encoding: 'utf8',
        }).trim()
        const path = `${LOCALE_DIR}/de.json`
        git(dir, ['update-index', '--cacheinfo', `120000,${link},${path}`])
        assert.match(verifyStaged(dir).stderr, /Not a regular file: i18n\/de\.json/u)
    })
})

test('invalid locale files at a derived baseline explain why that commit was checked', () => {
    withRepo((dir) => {
        writeLocales(dir, INVALID)
        writeConfig(dir)
        const adopting = commit(dir, 'adopt before the fixes')
        writeLocales(dir, VALID)
        commit(dir, 'fix locales')

        assert.throws(
            () => analyzeCommittedHistory({ cwd: dir, localeDir: LOCALE_DIR }),
            (error: Error) =>
                error instanceof I18nHistoryDataError &&
                error.message.includes(`de.json@${adopting}`) &&
                error.message.endsWith(
                    'The baseline is the commit that added lexmit.config.json. ' +
                        'Add the config in the same commit as the locale fixes, or set historyBaseline.'
                )
        )
        // A baseline the caller chose is not explained as a derived one.
        assert.throws(
            () => analyzeCommittedHistory({ cwd: dir, localeDir: LOCALE_DIR, baseline: adopting }),
            (error: Error) =>
                error instanceof I18nHistoryDataError &&
                !error.message.includes('The baseline is the commit')
        )
        const result = verify(dir)
        assert.equal(result.status, 1)
        assert.match(result.stderr, /Add the config in the same commit as the locale fixes/u)
    })
})

test('verify names the baseline it used once, and only when it chose it', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        const adopting = commit(dir, 'adopt')
        const result = verify(dir)
        assert.equal(result.status, 0, result.stderr)
        assert.equal(
            result.stdout.split('\n')[0],
            `Baseline ${adopting.slice(0, 7)} (added lexmit.config.json)`
        )
        assert.equal(result.stdout.match(/^Baseline /gmu)?.length, 1)

        const stdout = output()
        runI18nEnforcement([], {
            cwd: dir,
            localeDir: LOCALE_DIR,
            baseline: adopting,
            stdout: stdout.stream,
            stderr: output().stream,
        })
        assert.doesNotMatch(stdout.value(), /Baseline/u)
    })
})

test('status prints the baseline line above the coverage rows', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        const adopting = commit(dir, 'adopt')
        const line = describeHistoryBaseline({ cwd: dir })
        assert.equal(line, `Baseline ${adopting.slice(0, 7)} (added lexmit.config.json)`)

        const stdout = output()
        const status = runI18nStatus({
            i18nDir: join(dir, LOCALE_DIR),
            stdout: stdout.stream,
            stderr: output().stream,
            env: {},
            baselineLine: line,
        })
        assert.equal(status, 0)
        assert.equal(stdout.value().split('\n')[0], line)
        assert.match(stdout.value(), /English \(en\)/u)
    })
})

test('the derived baseline is looked up once per process', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        const adopting = commit(dir, 'adopt')
        const adapter = createGitAdapter({ cwd: dir })
        assert.equal(resolveHistoryBaseline({ cwd: dir, git: adapter }).commit, adopting)
        const calls = adapter.counters.gitCalls
        assert.equal(resolveHistoryBaseline({ cwd: dir, git: adapter }).commit, adopting)
        assert.equal(adapter.counters.gitCalls, calls)
    })
})

test('the derived baseline ignores a UTF-16 log output encoding', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        const adopting = commit(dir, 'adopt')
        git(dir, ['config', 'i18n.logOutputEncoding', 'UTF-16LE'])
        assert.equal(derived(dir), adopting)
    })
})

test('the derived baseline ignores log.follow', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeFileSync(join(dir, 'settings.json'), JSON.stringify(LAYOUT, null, 4))
        commit(dir, 'unrelated settings')
        git(dir, ['mv', 'settings.json', CONFIG_FILE])
        const adopting = commit(dir, 'adopt by rename')
        git(dir, ['config', 'log.follow', 'true'])
        assert.equal(derived(dir), adopting)
    })
})

test('the derived baseline ignores log.showRoot=false when the config is in the root commit', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        const adopting = commit(dir, 'adopt in the root commit')
        writeLocales(dir, { ...VALID, en: { key: 'Hi' } })
        commit(dir, 'change English')
        git(dir, ['config', 'log.showRoot', 'false'])
        assert.equal(git(dir, ['rev-list', '--max-parents=0', 'HEAD']), adopting)
        assert.equal(derived(dir), adopting)
        const result = verify(dir)
        assert.equal(result.status, 0, result.stderr)
    })
})

test('the derived baseline ignores a log encoding passed down by git -c', () => {
    withRepo((dir) => {
        writeLocales(dir, VALID)
        writeConfig(dir)
        const adopting = commit(dir, 'adopt')
        // git -c passes its settings to hooks this way, and they outrank GIT_CONFIG_COUNT.
        const inherited = process.env.GIT_CONFIG_PARAMETERS
        process.env.GIT_CONFIG_PARAMETERS = "'i18n.logOutputEncoding=UTF-16LE'"
        try {
            assert.equal(derived(dir), adopting)
        } finally {
            if (inherited === undefined) delete process.env.GIT_CONFIG_PARAMETERS
            else process.env.GIT_CONFIG_PARAMETERS = inherited
        }
    })
})
