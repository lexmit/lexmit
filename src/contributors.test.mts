import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FIXTURE_LAYOUT } from './fixtures/layout.mts'
import assert from 'node:assert/strict'
import {
    applyMaintainerAttribution,
    collectTranslationContributors,
    fetchGitHubCommits,
    gitLocaleReader,
    localeCommitComparer,
    localeJsonChanged,
    maintainerLogins,
    writeTranslationContributors,
} from './contributors.mts'

const LOCALE_DIR = FIXTURE_LAYOUT.localeDir

async function collectContributorsOnly(...args: Parameters<typeof collectTranslationContributors>) {
    const { contributors } = await collectTranslationContributors(...args)
    return contributors
}

function locale(value: string | undefined) {
    return value === undefined ? undefined : JSON.stringify({ key: value })
}

function runGit(directory: string, args: string[]) {
    return execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim()
}

type HistoryState = {
    source: string | Record<string, unknown>
    target: string | undefined
    author: string
    message?: string
}

const FIXTURE_LOCALE_DIR = 'locales'

function temporaryHistory(states: HistoryState[]) {
    const directory = mkdtempSync(join(tmpdir(), 'lexmit-i18n-attribution-'))
    const localeDirectory = join(directory, FIXTURE_LOCALE_DIR)
    mkdirSync(localeDirectory)
    runGit(directory, ['init', '-q'])
    runGit(directory, ['config', 'user.name', 'Fixture Default'])
    runGit(directory, ['config', 'user.email', 'fixture@example.test'])
    runGit(directory, ['config', 'core.autocrlf', 'false'])
    const commits: { sha: string; parent: string | undefined; author: string }[] = []
    try {
        for (const state of states) {
            writeFileSync(
                join(localeDirectory, 'en.json'),
                JSON.stringify(
                    typeof state.source === 'string' ? { key: state.source } : state.source
                )
            )
            if (state.target === undefined) {
                rmSync(join(localeDirectory, 'de.json'), { force: true })
            } else {
                writeFileSync(join(localeDirectory, 'de.json'), state.target)
            }
            runGit(directory, ['add', '-A'])
            runGit(directory, [
                '-c',
                `user.name=${state.author}`,
                '-c',
                `user.email=${state.author.toLowerCase().replaceAll(' ', '-')}@example.test`,
                'commit',
                '-m',
                state.message ?? state.author,
                '--author',
                `${state.author} <${state.author.toLowerCase().replaceAll(' ', '-')}@example.test>`,
                '--quiet',
            ])
            const sha = runGit(directory, ['rev-parse', 'HEAD'])
            commits.push({ sha, parent: commits.at(-1)?.sha, author: state.author })
        }
        return {
            directory,
            commits,
            // Collects through the production comparer.
            collect() {
                const apiCommits = commits
                    .slice()
                    .reverse()
                    .map((commit) => ({
                        sha: commit.sha,
                        parents: commit.parent ? [{ sha: commit.parent }] : [],
                        author: { type: 'User', login: commit.author },
                    }))
                return collectContributorsOnly(
                    ['de'],
                    async (_localeId, page) => (page === 1 ? apiCommits : []),
                    localeCommitComparer({
                        readLocale: gitLocaleReader(directory, FIXTURE_LOCALE_DIR),
                    })
                )
            },
        }
    } catch (error) {
        rmSync(directory, { recursive: true, force: true })
        throw error
    }
}

async function withTemporaryHistory(
    states: HistoryState[],
    callback: (fixture: ReturnType<typeof temporaryHistory>) => Promise<unknown>
) {
    const fixture = temporaryHistory(states)
    try {
        return await callback(fixture)
    } finally {
        rmSync(fixture.directory, { recursive: true, force: true })
    }
}

const noCreditTransitions = [
    ['absent to scaffold', undefined, '! English'],
    ['scaffold refresh', '! Old English', '! New English'],
    ['accepted to pending marker', 'X', '? X'],
    ['Keep', '? X', 'X'],
    ['source return clear', '? X', 'X'],
    ['target deletion', 'X', undefined],
    ['NFC-equivalent target edit', 'e\u0301', 'é'],
] satisfies [string, string | undefined, string | undefined][]

for (const [name, previous, current] of noCreditTransitions) {
    test(`attribution ignores ${name}`, () => {
        assert.equal(
            localeJsonChanged(locale(previous), current === undefined ? '{}' : locale(current)!),
            false
        )
    })
}

const creditTransitions = [
    ['Pending to accepted edit', '? X', 'Y'],
    ['Pending edit remaining Pending', '? X', '? Y'],
    ['first translation over scaffold', '! English', 'Y'],
    ['first translation without scaffold', undefined, 'Y'],
    ['direct accepted edit', 'X', 'Y'],
    ['punctuation edit', 'Hello', 'Hello!'],
    ['capitalization edit', 'word', 'Word'],
    ['target whitespace edit', 'foo bar', 'foo  bar'],
] satisfies [string, string | undefined, string][]

for (const [name, previous, current] of creditTransitions) {
    test(`attribution credits ${name}`, () => {
        assert.equal(localeJsonChanged(locale(previous), locale(current)!), true)
    })
}

test('attribution ignores formatting and object ordering', () => {
    const before = JSON.stringify({ group: { first: 'X', second: 'Y' } })
    const after = '{"group":{"second":"Y","first":"X"}}'
    assert.equal(localeJsonChanged(before, after), false)
})

test('attribution credits canonical content changes in a mixed transition', () => {
    const before = JSON.stringify({
        scaffold: '! Old',
        marker: 'X',
        keep: '? A',
        pendingEdit: '? B',
        direct: 'D',
        removed: 'Gone',
    })
    const after = JSON.stringify({
        scaffold: '! New',
        marker: '? X',
        keep: 'A',
        pendingEdit: '? C',
        direct: 'E',
    })
    assert.equal(localeJsonChanged(before, after), true)
})

test('marker-only maintenance across locales credits no source maintainer', async () => {
    const snapshots = new Map([
        ['de-marker', [locale('X'), locale('? X')]],
        ['ru-marker', [locale('X'), locale('? X')]],
        ['uk-scaffold', [locale(undefined), locale('! English')]],
    ])
    const contributors = await collectContributorsOnly(
        ['de', 'ru', 'uk'],
        async (localeId, page) => {
            if (page > 1) return []
            const sha = localeId === 'uk' ? 'uk-scaffold' : `${localeId}-marker`
            return [
                {
                    sha,
                    parents: [{ sha: `${sha}-parent` }],
                    author: { type: 'User', login: 'SourceMaintainer' },
                },
            ]
        },
        (_localeId, commit) => {
            const [previous, current] = snapshots.get(commit.sha)!
            return localeJsonChanged(previous, current!, _localeId)
        }
    )
    assert.deepEqual(contributors, {})
})

test('pending edit remains attributable even while review is unresolved', async () => {
    const contributors = await collectContributorsOnly(
        ['de'],
        async () => [
            {
                sha: 'pending-edit',
                parents: [{ sha: 'parent' }],
                author: { type: 'User', login: 'TranslatorB' },
            },
        ],
        () => localeJsonChanged(locale('? X'), locale('? Y')!)
    )
    assert.deepEqual(contributors, { de: ['TranslatorB'] })
})

test('linked GitHub authors remain accumulated only for semantic target changes', async () => {
    const transitions = new Map([
        ['translator-a', [undefined, 'Y']],
        ['source-marker', ['Y', '? Y']],
        ['translator-b', ['Y', 'Z']],
        ['reviewer-keep', ['? Z', 'Z']],
    ])
    const contributors = await collectContributorsOnly(
        ['de'],
        async (_localeId, page) =>
            page === 1
                ? [...transitions.keys()].map((sha, index) => ({
                      sha,
                      parents: [{ sha: `parent-${index}` }],
                      author: { type: 'User', login: sha },
                  }))
                : [],
        (_localeId, commit) => {
            const [previous, current] = transitions.get(commit.sha)!
            return localeJsonChanged(locale(previous), locale(current)!)
        }
    )
    assert.deepEqual(contributors, { de: ['translator-a', 'translator-b'] })
})

test('linked marker-only identities are excluded while linked editors remain credited', async () => {
    const commits = [
        {
            sha: 'linked-marker',
            parents: [{ sha: 'parent-marker' }],
            author: { type: 'User', login: 'SquashedMarkerAuthor' },
        },
        {
            sha: 'linked-edit',
            parents: [{ sha: 'parent-edit' }],
            author: { type: 'User', login: 'SquashedTranslator' },
        },
        {
            sha: 'linked-merge',
            parents: [{ sha: 'one' }, { sha: 'two' }],
            author: { type: 'User', login: 'SquashedMarkerAuthor' },
        },
    ]
    const contributors = await collectContributorsOnly(
        ['de'],
        async (_localeId, page) => (page === 1 ? commits : []),
        (_localeId, commit) => commit.sha === 'linked-edit'
    )
    assert.deepEqual(contributors, { de: ['SquashedTranslator'] })
})

test('real Git history credits pending edits but not source markers or Keep', async () => {
    await withTemporaryHistory(
        [
            { source: 'A', target: JSON.stringify({ key: 'X' }), author: 'Translator A' },
            { source: 'B', target: JSON.stringify({ key: '? X' }), author: 'Source Maintainer' },
            { source: 'B', target: JSON.stringify({ key: '? Y' }), author: 'Translator B' },
            { source: 'B', target: JSON.stringify({ key: 'Y' }), author: 'Reviewer C' },
            { source: 'C', target: JSON.stringify({ key: 'Z' }), author: 'Translator E' },
        ],
        async (fixture) => {
            assert.deepEqual(await fixture.collect(), {
                de: ['Translator A', 'Translator B', 'Translator E'],
            })
        }
    )
})

test('real Git source and target changes classify marker and content transitions', async () => {
    await withTemporaryHistory(
        [
            { source: 'A', target: JSON.stringify({ key: 'X' }), author: 'Translator A' },
            { source: 'B', target: JSON.stringify({ key: 'Y' }), author: 'Translator B' },
            { source: 'C', target: JSON.stringify({ key: '? Y' }), author: 'Source Maintainer' },
            { source: 'D', target: JSON.stringify({ key: 'Z' }), author: 'Translator D' },
        ],
        async (fixture) => {
            assert.deepEqual(await fixture.collect(), {
                de: ['Translator A', 'Translator B', 'Translator D'],
            })
        }
    )
})

test('real Git deletion receives no credit and recreation receives credit', async () => {
    await withTemporaryHistory(
        [
            { source: 'A', target: JSON.stringify({ key: 'X' }), author: 'Translator A' },
            { source: 'A', target: undefined, author: 'Source Maintainer' },
            { source: 'A', target: JSON.stringify({ key: 'Y' }), author: 'Translator C' },
        ],
        async (fixture) => {
            assert.deepEqual(await fixture.collect(), { de: ['Translator A', 'Translator C'] })
        }
    )
})

test('real Git locale creation credits translations but not scaffolds', async () => {
    await withTemporaryHistory(
        [
            { source: 'A', target: undefined, author: 'Source Maintainer' },
            {
                source: { scaffold: 'English', translated: 'Translation' },
                target: JSON.stringify({
                    scaffold: '! English',
                    translated: 'Übersetzung',
                }),
                author: 'Translator A',
            },
        ],
        async (fixture) => {
            assert.deepEqual(await fixture.collect(), { de: ['Translator A'] })
        }
    )
})

test('real Git formatting-only changes receive no credit', async () => {
    await withTemporaryHistory(
        [
            {
                source: { one: 'One', two: 'Two' },
                target: '{\n    "one": "X",\n    "two": "Y"\n}\n',
                author: 'Translator A',
            },
            {
                source: { one: 'One', two: 'Two' },
                target: '{"two":"Y","one":"X"}',
                author: 'Formatter B',
            },
        ],
        async (fixture) => {
            assert.deepEqual(await fixture.collect(), { de: ['Translator A'] })
        }
    )
})

test('a revision whose JSON never parsed counts as a change', () => {
    const broken = '{"key": "X\n}'
    assert.equal(localeJsonChanged(undefined, broken), true)
    assert.equal(localeJsonChanged(broken, locale('X')!), true)
})

const unreadableValues = [
    ...['""', '"   "', '"\\n\\t"', '"?  "'],
    ...['"? "', '"! "', '"? ? X"', '"! ? X"'],
    ...['42', 'null', 'true', '["x"]', '[]'],
]

test('unreadable historical values earn no credit and do not hide the strings around them', () => {
    for (const bad of unreadableValues) {
        const changed = (before: string, after: string) => localeJsonChanged(before, after)
        assert.equal(changed('{"key":"X"}', `{"key":${bad}}`), false, bad)
        assert.equal(changed(`{"key":${bad}}`, '{"key":"X"}'), true, bad)
        for (const [open, close] of [
            ['{', '}'],
            ['{"group":{', '}}'],
        ]) {
            const beside = (other: string) => `${open}"key":${bad},"other":"${other}"${close}`
            assert.equal(changed(beside('Y'), beside('Y')), false, bad)
            assert.equal(changed(beside('Y'), beside('Z')), true, bad)
        }
    }
})

test('a value repaired after adoption does not stop real Git collection', async () => {
    const source = { key: 'Close', next: 'Next' }
    for (const bad of unreadableValues) {
        await withTemporaryHistory(
            [
                { source, target: locale('Zu'), author: 'Translator A' },
                { source, target: locale('Zu')!.replace('"Zu"', bad), author: 'Breaker' },
                { source, target: `{"key":${bad},"next":"Weiter"}`, author: 'Translator B' },
                { source, target: '{"key":"Schließen","next":"Weiter"}', author: 'Translator C' },
            ],
            async (fixture) => {
                const credited = { de: ['Translator A', 'Translator B', 'Translator C'] }
                assert.deepEqual(await fixture.collect(), credited, bad)
            }
        )
    }
})

test('strings are compared by their full path, and a colliding path keeps the last value', () => {
    const groups = (one: string, two: string) => `{"one":{"key":"${one}"},"two":{"key":"${two}"}}`
    assert.equal(localeJsonChanged(groups('X', 'Y'), groups('Z', 'Y')), true)
    assert.equal(localeJsonChanged(locale('X'), '{"group":{"key":"X"},"group.key":"! A"}'), false)
})

test('a file that is not a JSON object counts as a change', () => {
    for (const root of ['[]', 'null', '"text"']) {
        assert.equal(localeJsonChanged(locale('X'), root), true)
        assert.equal(localeJsonChanged(root, locale('X')!), true)
        assert.equal(localeJsonChanged(locale('X'), locale('Y')!, root), true)
    }
})

test('adding or removing a BOM earns no credit', () => {
    const marked = '\ufeff' + locale('X')!
    assert.equal(localeJsonChanged(marked, locale('X')!), false)
    assert.equal(localeJsonChanged(locale('X'), marked), false)
    assert.equal(localeJsonChanged(marked, locale('Y')!), true)
})

test('a blank English string is skipped and its key becomes an orphan', () => {
    const source = JSON.stringify({ empty: '', title: 'Title' })
    assert.equal(localeJsonChanged('{}', JSON.stringify({ empty: 'Leer' }), source), false)
    assert.equal(
        localeJsonChanged('{}', JSON.stringify({ empty: 'Leer', title: 'Titel' }), source),
        true
    )
})

test('real Git restructure of an array compares without throwing', async () => {
    await withTemporaryHistory(
        [
            {
                source: { title: 'Title', dayAbbr: ['S', 'M'] },
                target: JSON.stringify({ title: 'Titel', dayAbbr: ['So', 'Mo'] }),
                author: 'Creator',
            },
            {
                source: { title: 'Title', dayAbbr: { sun: 'S', mon: 'M' } },
                target: JSON.stringify({ title: 'Titel', dayAbbr: { sun: 'So', mon: 'Mo' } }),
                author: 'Adopter',
            },
        ],
        async (fixture) => {
            // The keyed values are new and differ from English, so the restructure counts.
            assert.deepEqual(await fixture.collect(), {
                de: ['Adopter', 'Creator'],
            })
        }
    )
})

test('real Git credits string changes made next to an array', async () => {
    await withTemporaryHistory(
        [
            {
                source: { title: 'Title', days: ['S'], blank: '' },
                target: JSON.stringify({ title: 'Titel', days: ['So'], blank: ' ' }),
                author: 'Creator',
            },
            {
                source: { title: 'Title', days: ['S', 'M'] },
                target: JSON.stringify({ title: 'Titel', days: ['So', 'Mo'] }),
                author: 'Array Editor',
            },
            {
                source: { title: 'Title', days: ['S', 'M'] },
                target: JSON.stringify({ title: 'Überschrift', days: ['So', 'Mo', 'Di'] }),
                author: 'Translator',
            },
            {
                source: { title: 'Title' },
                target: JSON.stringify({ title: 'Überschrift' }),
                author: 'Adopter',
            },
        ],
        async (fixture) => {
            assert.deepEqual(await fixture.collect(), {
                de: ['Creator', 'Translator'],
            })
        }
    )
})

test('a target value copied from English earns no credit', () => {
    const source = JSON.stringify({ key: 'Vanilla' })
    for (const copied of ['Vanilla', '? Vanilla']) {
        assert.equal(localeJsonChanged(locale('VANILLA'), locale(copied)!, source), false)
    }
    for (const [target, english] of [
        ['e\u0301', '\u00e9'],
        ['\u00e9', 'e\u0301'],
    ] as const) {
        assert.equal(localeJsonChanged(locale('X'), locale(target)!, locale(english)), false)
    }
    assert.equal(localeJsonChanged(locale('VANILLA'), locale('Vanille')!, source), true)
})

test('a translated change still credits next to a copied one', () => {
    const source = JSON.stringify({ brand: 'Vanilla', title: 'Title' })
    const before = JSON.stringify({ brand: 'VANILLA', title: 'Titel' })
    assert.equal(
        localeJsonChanged(
            before,
            JSON.stringify({ brand: 'Vanilla', title: 'Überschrift' }),
            source
        ),
        true
    )
    assert.equal(
        localeJsonChanged(before, JSON.stringify({ brand: 'Vanilla', title: 'Titel' }), source),
        false
    )
})

test('a target key without an English counterpart earns no credit', () => {
    const source = JSON.stringify({ key: 'Key' })
    assert.equal(localeJsonChanged('{}', JSON.stringify({ langZhCN: '简体中文' }), source), false)
    assert.equal(localeJsonChanged('{}', JSON.stringify({ key: 'Schlüssel' }), source), true)
})

test('English that never parsed cannot rule out a change', () => {
    assert.equal(localeJsonChanged(locale('X'), locale('Y')!, '{'), true)
})

test('real Git compares a target with English at the same commit, not its parent', async () => {
    await withTemporaryHistory(
        [
            { source: 'Moin', target: JSON.stringify({ key: 'Hallo' }), author: 'Creator' },
            { source: 'Hello', target: JSON.stringify({ key: 'Moin' }), author: 'Translator' },
            { source: 'Plain', target: JSON.stringify({ key: 'Plain' }), author: 'Copier' },
        ],
        async (fixture) => {
            assert.deepEqual(await fixture.collect(), { de: ['Creator', 'Translator'] })
        }
    )
})

test('maintainer attribution keeps a maintainer only where they created the locale', () => {
    const credited = applyMaintainerAttribution(
        {
            de: ['ShulhaOleh', 'TarekLP'],
            ru: ['ShulhaOleh'],
            uk: ['ShevRuslan1', 'ShulhaOleh'],
        },
        new Set(['ShulhaOleh']),
        { de: 'TarekLP', ru: 'ShulhaOleh', uk: 'ShevRuslan1' }
    )
    assert.deepEqual(credited, {
        de: ['TarekLP'],
        ru: ['ShulhaOleh'],
        uk: ['ShevRuslan1'],
    })
})

test('maintainer attribution drops a locale left with no contributors', () => {
    const credited = applyMaintainerAttribution({ pl: ['ShulhaOleh'] }, new Set(['ShulhaOleh']), {
        pl: 'SomeoneElse',
    })
    assert.deepEqual(credited, {})
})

test('maintainer attribution never filters ordinary contributors', () => {
    const credited = applyMaintainerAttribution(
        { uk: ['ShevRuslan1', 'TarekLP'] },
        new Set(['ShulhaOleh']),
        {}
    )
    assert.deepEqual(credited, { uk: ['ShevRuslan1', 'TarekLP'] })
})

test('a new locale excludes every maintainer that did not create it', () => {
    const credited = applyMaintainerAttribution(
        { fr: ['ShulhaOleh', 'SecondMaintainer', 'FrenchTranslator'] },
        new Set(['ShulhaOleh', 'SecondMaintainer']),
        { fr: 'FrenchTranslator' }
    )
    assert.deepEqual(credited, { fr: ['FrenchTranslator'] })
})

test('promoting a translator to maintainer leaves their credit intact', () => {
    const contributors = { uk: ['ShevRuslan1'], de: ['TarekLP'] }
    const creators = { uk: 'ShevRuslan1', de: 'TarekLP' }
    const before = applyMaintainerAttribution(contributors, new Set(['ShulhaOleh']), creators)
    const after = applyMaintainerAttribution(
        contributors,
        new Set(['ShulhaOleh', 'ShevRuslan1']),
        creators
    )
    assert.deepEqual(after, before)
    assert.deepEqual(after, { uk: ['ShevRuslan1'], de: ['TarekLP'] })
})

test('a promoted maintainer loses credit only where they did not create the locale', () => {
    const credited = applyMaintainerAttribution(
        { uk: ['ShevRuslan1'], fr: ['ShevRuslan1'] },
        new Set(['ShevRuslan1']),
        { uk: 'ShevRuslan1', fr: 'FrenchTranslator' }
    )
    assert.deepEqual(credited, { uk: ['ShevRuslan1'] })
})

test('declared maintainers are removed where they did not create the locale', () => {
    const maintainers = maintainerLogins(new Set(['ShevRuslan1', 'ShulhaOleh']), ['Ruslan4234'])
    const credited = applyMaintainerAttribution(
        {
            uk: ['Ruslan4234', 'ShevRuslan1', 'tozetsu'],
            'zh-CN': ['Ruslan4234', 'tozetsu'],
        },
        maintainers,
        { uk: 'ShevRuslan1', 'zh-CN': 'tozetsu' }
    )
    assert.deepEqual(credited, { uk: ['ShevRuslan1', 'tozetsu'], 'zh-CN': ['tozetsu'] })
})

test('a declared maintainer who created the locale keeps the credit', () => {
    const credited = applyMaintainerAttribution(
        { uk: ['Ruslan4234'], fr: ['Ruslan4234', 'FrenchTranslator'] },
        maintainerLogins([], ['Ruslan4234']),
        { uk: 'Ruslan4234', fr: 'FrenchTranslator' }
    )
    assert.deepEqual(credited, { uk: ['Ruslan4234'], fr: ['FrenchTranslator'] })
})

test('maintainer matching ignores the case of logins', () => {
    const credited = applyMaintainerAttribution(
        { uk: ['Ruslan4234', 'ShulhaOleh', 'ShevRuslan1'], de: ['TarekLP'] },
        maintainerLogins(new Set(['shulhaoleh', 'SHEVRUSLAN1']), ['ruslan4234']),
        { uk: 'shevruslan1', de: 'tareklp' }
    )
    assert.deepEqual(credited, { uk: ['ShevRuslan1'], de: ['TarekLP'] })
})

test('the oldest commit for a locale is reported as its creator', async () => {
    const { creators } = await collectTranslationContributors(
        ['uk'],
        async (_localeId, page) =>
            page === 1
                ? [
                      {
                          sha: 'latest',
                          parents: [{ sha: 'mid' }],
                          author: { type: 'User', login: 'ShulhaOleh' },
                      },
                      {
                          sha: 'first',
                          parents: [],
                          author: { type: 'User', login: 'ShevRuslan1' },
                      },
                  ]
                : [],
        () => true
    )
    assert.deepEqual(creators, { uk: 'ShevRuslan1' })
})

for (const count of [0, 99, 100, 101, 200]) {
    test('creator attribution survives ' + count + ' paginated commits', async () => {
        const commits = Array.from({ length: count }, (_, index) => ({
            sha: 'commit-' + index,
            parents: [],
            author: { type: 'User', login: index === count - 1 ? 'Creator' : 'Translator' },
        }))
        const pages: number[] = []
        const { contributors, creators } = await collectTranslationContributors(
            ['de'],
            async (_localeId, page) => {
                pages.push(page)
                return commits.slice((page - 1) * 100, page * 100)
            },
            () => true
        )
        assert.deepEqual(creators, count === 0 ? {} : { de: 'Creator' })
        assert.deepEqual(
            applyMaintainerAttribution(contributors, new Set(['Creator']), creators),
            count === 0 ? {} : { de: ['Creator', 'Translator'] }
        )
        assert.deepEqual(
            pages,
            Array.from({ length: Math.floor(count / 100) + 1 }, (_, i) => i + 1)
        )
    })
}

test('every commit API page is pinned to the resolved checkout', async (t) => {
    const urls: URL[] = []
    t.mock.method(globalThis, 'fetch', async (url: string | URL) => {
        urls.push(new URL(url))
        return { ok: true, json: async () => [] }
    })
    const revision = 'a'.repeat(40)
    for (const page of [1, 2]) {
        await fetchGitHubCommits(
            'owner/repository',
            'fixture-token',
            revision,
            LOCALE_DIR,
            'de',
            page
        )
    }
    for (const [index, url] of urls.entries()) {
        assert.equal(url.searchParams.get('sha'), revision)
        assert.equal(url.searchParams.get('path'), 'apps/desktop/src/renderer/src/i18n/de.json')
        assert.equal(url.searchParams.get('page'), String(index + 1))
        assert.equal(url.searchParams.get('per_page'), '100')
    }
})

for (const status of [401, 403, 429, 500]) {
    test(
        'commit API failure ' + status + ' aborts instead of returning empty history',
        async (t) => {
            t.mock.method(globalThis, 'fetch', async () => ({ ok: false, status }))
            await assert.rejects(
                fetchGitHubCommits('owner/repo', 'token', 'a'.repeat(40), LOCALE_DIR, 'de', 1),
                new RegExp('status ' + status)
            )
        }
    )
}

for (const failureAt of ['fetch', 'json']) {
    test('commit API propagates ' + failureAt + ' failure', async (t) => {
        const failure = new Error(failureAt + ' failed')
        t.mock.method(globalThis, 'fetch', async () => {
            if (failureAt === 'fetch') throw failure
            return {
                ok: true,
                json: async () => {
                    throw failure
                },
            }
        })
        await assert.rejects(
            fetchGitHubCommits('owner/repo', 'token', 'a'.repeat(40), LOCALE_DIR, 'de', 1),
            (error) => error === failure
        )
    })
}

test('pagination aborts on malformed later pages', async () => {
    const fullPage = Array.from({ length: 100 }, () => ({ sha: 'a', parents: [], author: null }))
    for (const invalidPage of [{}, [{ sha: 42, parents: [] }], [{ sha: 'a', parents: null }]]) {
        await assert.rejects(
            collectTranslationContributors(
                ['de'],
                async (_locale, page) => (page === 1 ? fullPage : invalidPage),
                () => true
            ),
            /invalid commit/
        )
    }
})

for (const author of [null, { type: 'Bot', login: 'Robot' }]) {
    test('unlinked or bot creator at a full-page boundary does not credit a newer maintainer', async () => {
        const commits = Array.from({ length: 100 }, (_, index) => ({
            sha: 'commit-' + index,
            parents: [],
            author: index === 99 ? author : { type: 'User', login: 'Maintainer' },
        }))
        const { contributors, creators } = await collectTranslationContributors(
            ['de'],
            async (_locale, page) => (page === 1 ? commits : []),
            () => true
        )
        assert.deepEqual(creators, {})
        assert.deepEqual(
            applyMaintainerAttribution(contributors, new Set(['Maintainer']), creators),
            {}
        )
    })
}

test('an empty locale history cannot inherit the preceding locale creator', async () => {
    const result = await collectTranslationContributors(
        ['de', 'fr'],
        async (locale) =>
            locale === 'de'
                ? [{ sha: 'first', parents: [], author: { type: 'User', login: 'Creator' } }]
                : [],
        () => true
    )
    assert.deepEqual(result, { contributors: { de: ['Creator'] }, creators: { de: 'Creator' } })
})

test('translator credits are written into a folder that does not exist yet', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lexmit-credits-'))
    try {
        const path = join(directory, 'i18n', 'credits', 'contributors.json')
        writeTranslationContributors(path, { de: ['TarekLP'] })
        assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { de: ['TarekLP'] })
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
})

test('credits work when a locale file exceeds the default output buffer', async () => {
    const target = JSON.stringify({ key: 'x'.repeat(1024 * 1024) })
    await withTemporaryHistory([{ source: 'A', target, author: 'Anna' }], async (fixture) => {
        assert.deepEqual(await fixture.collect(), { de: ['Anna'] })
    })
})
