import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs, {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { writeLocaleAtomically, type LocaleBundle } from './files.mts'
import {
    analyzeCommittedHistory,
    analyzeRepairableProspective,
    snapshotFromBundles,
    summarizeHistory,
    type HistoryAnalysis,
} from './history.mts'
import {
    applyBaseline,
    createHistoryState,
    PENDING_PROVENANCE,
    type HistoryEvent,
} from './history-events.mts'
import {
    buildReviewCandidates,
    keepAvailability,
    planReviewAction,
    prepareI18nReview,
    REVIEW_ACTION,
    reviewEditFindings,
    reviewEditProblems,
    reviewLocaleSession,
    runI18nReview,
} from './review.mts'

const LOCALE_DIR = 'i18n'

function git(cwd: string, args: string[]) {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
    }).trim()
}

function createRepository() {
    const directory = mkdtempSync(join(tmpdir(), 'lexmit-i18n-review-'))
    git(directory, ['init', '-q'])
    git(directory, ['config', 'user.email', 'review-test@example.invalid'])
    git(directory, ['config', 'user.name', 'Review Test'])
    git(directory, ['config', 'core.autocrlf', 'false'])
    mkdirSync(join(directory, LOCALE_DIR))
    return directory
}

function writeLocales(directory: string, locales: Record<string, LocaleBundle | null>) {
    for (const [id, bundle] of Object.entries(locales)) {
        const path = join(directory, LOCALE_DIR, `${id}.json`)
        if (bundle === null) {
            if (existsSync(path)) unlinkSync(path)
            continue
        }
        writeFileSync(path, `${JSON.stringify(bundle, null, 4)}\n`, 'utf8')
    }
}

function commitLocales(
    directory: string,
    locales: Record<string, LocaleBundle | null>,
    message: string
) {
    writeLocales(directory, locales)
    git(directory, ['add', '-A'])
    git(directory, ['commit', '-q', '-m', message])
    return git(directory, ['rev-parse', 'HEAD'])
}

function readLocale(directory: string, id: string) {
    return JSON.parse(
        readFileSync(join(directory, LOCALE_DIR, `${id}.json`), 'utf8')
    ) as LocaleBundle
}

function reviewOptions(directory: string, baseline: string, extra = {}) {
    return {
        cwd: directory,
        baseline,
        localeDir: LOCALE_DIR,
        i18nDir: join(directory, LOCALE_DIR),
        ...extra,
    }
}

async function withRepository<T>(run: (directory: string) => T | Promise<T>) {
    const directory = createRepository()
    try {
        return await run(directory)
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
}

type Revision = Record<string, LocaleBundle>

function semanticHistory(revisions: Revision[]) {
    const baselineSnapshot = snapshotFromBundles('baseline', revisions[0]!)
    const state = applyBaseline(createHistoryState(), baselineSnapshot, 'baseline')
    let history: HistoryAnalysis = {
        baseline: 'baseline',
        revision: 'baseline',
        revisions: ['baseline'],
        snapshot: baselineSnapshot,
        state,
        events: [],
        committedEvents: [],
        gaps: [],
        stats: { revisions: 1, gitCalls: undefined, blobLoads: undefined, bundleParses: 0 },
    }
    const events: HistoryEvent[] = []
    for (let index = 1; index < revisions.length; index += 1) {
        const snapshot = snapshotFromBundles(`revision-${index}`, revisions[index]!)
        const next = analyzeRepairableProspective(history, snapshot)
        events.push(...next.prospectiveEvents!)
        history = {
            ...next,
            revision: snapshot.revision,
            events: [...events],
            committedEvents: [...events],
            prospective: false,
        }
    }
    return history
}

function candidateFor(revisions: Revision[], locale = 'de') {
    const candidate = buildReviewCandidates(semanticHistory(revisions), locale)[0]
    assert.ok(candidate, 'no review candidate')
    return candidate
}

function captureStream() {
    let output = ''
    return {
        stream: {
            write(value: string) {
                output += value
            },
        },
        value: () => output,
    }
}

function scriptedAnswers(values: (string | Error)[]) {
    let index = 0
    return async () => {
        if (index >= values.length) throw new Error('Scripted review input exhausted')
        const answer = values[index]!
        index += 1
        if (answer instanceof Error) throw answer
        return answer
    }
}

for (const [form, committedValue, editedValue] of [
    ['NFC', '\u00e9', 'e\u0301'],
    ['NFD', 'e\u0301', '\u00e9'],
] satisfies [string, string, string][]) {
    for (const [request, committedMarker, workingValue] of [
        ['an unmarked target', false, undefined],
        ['an uncommitted review marker', false, `? ${committedValue}`],
        ['an uncommitted normalized target', false, editedValue],
        ['a committed review marker', true, undefined],
    ] satisfies [string, boolean, string | undefined][]) {
        test(`normalization from ${form} requires observable acceptance with ${request}`, async () => {
            await withRepository(async (directory) => {
                const baseline = commitLocales(
                    directory,
                    { en: { value: 'A' }, de: { value: committedValue } },
                    'baseline'
                )
                commitLocales(
                    directory,
                    {
                        en: { value: 'B' },
                        de: { value: committedMarker ? `? ${committedValue}` : committedValue },
                    },
                    'source change'
                )
                if (workingValue !== undefined)
                    writeLocales(directory, { de: { value: workingValue } })
                const review = prepareI18nReview({
                    ...reviewOptions(directory, baseline),
                    localeId: 'de',
                })
                const candidate = review.candidates[0]!
                if (committedMarker) {
                    assert.deepEqual(reviewEditProblems(candidate, editedValue), [])
                    const plan = planReviewAction(
                        review.locale.bundle as LocaleBundle,
                        candidate,
                        REVIEW_ACTION.EDIT,
                        editedValue
                    )
                    assert.ok(plan.kind === 'write')
                    assert.deepEqual(plan.bundle, { value: editedValue })
                    commitLocales(directory, { de: plan.bundle }, 'accept source')
                    const history = analyzeCommittedHistory(reviewOptions(directory, baseline))
                    const entry = summarizeHistory(history).locales.get('de')!.entries.get('value')!
                    assert.equal(entry.effectiveState, 'accepted')
                    assert.equal(entry.checkpoint.sourceText, 'B')
                    assert.equal(history.events.at(-1)!.kind, 'keep')
                    return
                }
                assert.match(
                    reviewEditProblems(candidate, editedValue).join('\n'),
                    /canonically identical/
                )
                const bundle = review.locale.bundle as LocaleBundle
                for (const plan of [
                    planReviewAction(bundle, candidate, REVIEW_ACTION.EDIT, editedValue),
                    planReviewAction(bundle, candidate, REVIEW_ACTION.KEEP),
                ]) {
                    assert.deepEqual(plan, {
                        kind: 'invalid',
                        problems: [{ code: 'no-acceptance-diff', remediation: 'sync-and-commit' }],
                    })
                }
                const localePath = join(directory, LOCALE_DIR, 'de.json')
                const before = readFileSync(localePath)
                const indexBefore = git(directory, ['write-tree'])
                let writes = 0
                const output = captureStream()
                assert.deepEqual(
                    await reviewLocaleSession({
                        reload: () => review,
                        review,
                        ask: scriptedAnswers(['e', editedValue, '']),
                        stdout: output.stream,
                        write() {
                            writes += 1
                        },
                    }),
                    { edited: 0, kept: 0, skipped: 1 }
                )
                assert.match(output.value(), /canonically identical/)
                assert.equal(writes, 0)
                assert.deepEqual(readFileSync(localePath), before)
                assert.equal(git(directory, ['write-tree']), indexBefore)
                const history = analyzeCommittedHistory(reviewOptions(directory, baseline))
                assert.equal(
                    summarizeHistory(history).locales.get('de')!.entries.get('value')!
                        .effectiveState,
                    'review'
                )
            })
        })
    }
}

test('candidate context uses carried checkpoint English and current source and target', () => {
    const candidate = candidateFor([
        { en: { value: 'A' }, de: { value: 'X' } },
        { en: { value: 'B' }, de: { value: '? X' } },
        { en: { value: 'C' }, de: { value: '? X' } },
    ])
    assert.equal(candidate.key, 'value')
    assert.equal(candidate.lastAcceptedSourceText, 'A')
    assert.equal(candidate.currentSourceText, 'C')
    assert.equal(candidate.currentTargetText, 'X')
    assert.equal(candidate.placeholderCompatible, true)
    assert.equal(candidate.pendingProvenance, PENDING_PROVENANCE.SOURCE_CHANGE)
})

test('explicit requests and source-triggered Pending are both review candidates', () => {
    const explicit = candidateFor([
        { en: { value: 'B' }, de: { value: 'X' } },
        { en: { value: 'B' }, de: { value: '? X' } },
    ])
    const sourceTriggered = candidateFor([
        { en: { value: 'A' }, de: { value: 'X' } },
        { en: { value: 'B' }, de: { value: '? X' } },
    ])
    assert.equal(explicit.pendingProvenance, PENDING_PROVENANCE.EXPLICIT_REQUEST)
    assert.equal(explicit.lastAcceptedSourceText, 'B')
    assert.equal(explicit.currentSourceText, 'B')
    assert.equal(sourceTriggered.pendingProvenance, PENDING_PROVENANCE.SOURCE_CHANGE)
})

test('Pending edit context shows the current target rather than the checkpoint target', () => {
    const candidate = candidateFor([
        { en: { value: 'A' }, de: { value: 'X' } },
        { en: { value: 'B' }, de: { value: '? X' } },
        { en: { value: 'B' }, de: { value: '? Y' } },
    ])
    assert.equal(candidate.lastAcceptedTargetText, 'X')
    assert.equal(candidate.currentTargetText, 'Y')
})

test('Keep, Edit, and Skip have exact persisted-state semantics', () => {
    const bundle = { value: '? X {name}' }
    const candidate = candidateFor([
        { en: { value: 'A {name}' }, de: { value: 'X {name}' } },
        { en: { value: 'B {name}' }, de: bundle },
    ])
    assert.deepEqual(planReviewAction(bundle, candidate, REVIEW_ACTION.KEEP), {
        kind: 'write',
        bundle: { value: 'X {name}' },
    })
    assert.deepEqual(planReviewAction(bundle, candidate, REVIEW_ACTION.EDIT, 'Y {name}'), {
        kind: 'write',
        bundle: { value: 'Y {name}' },
    })
    assert.deepEqual(planReviewAction(bundle, candidate, REVIEW_ACTION.SKIP), { kind: 'skip' })
})

test('Keep is blocked by a placeholder mismatch first, then by sync-and-commit or an explicit marker', () => {
    const candidate = candidateFor([
        { en: { value: 'A {name}' }, de: { value: 'X {name}' } },
        { en: { value: 'B {name}' }, de: { value: '? X {name}' } },
    ])
    const unrecordable = { ...candidate, unrecordable: [candidate.currentTargetText] }

    assert.deepEqual(keepAvailability(candidate), { available: true })
    assert.deepEqual(keepAvailability(unrecordable), {
        available: false,
        reason: 'no-acceptance-diff',
        remediation: 'sync-and-commit',
    })
    assert.deepEqual(keepAvailability({ ...unrecordable, evidenceIncomplete: true }), {
        available: false,
        reason: 'no-acceptance-diff',
        remediation: 'commit-explicit-marker',
    })
    for (const input of [candidate, unrecordable]) {
        assert.deepEqual(keepAvailability({ ...input, placeholderCompatible: false }), {
            available: false,
            reason: 'placeholder-mismatch',
        })
    }
})

test('Keep and Edit plans replace one leaf without mutating the input bundle', () => {
    const bundle = { nested: { value: '? X {name}', other: 'Other' }, value: '? X {name}' }
    const before = structuredClone(bundle)
    const candidate = candidateFor([
        { en: { nested: { value: 'A {name}' } }, de: { nested: { value: 'X {name}' } } },
        { en: { nested: { value: 'B {name}' } }, de: { nested: { value: '? X {name}' } } },
    ])
    assert.deepEqual(planReviewAction(bundle, candidate, REVIEW_ACTION.KEEP), {
        kind: 'write',
        bundle: { ...before, nested: { ...before.nested, value: 'X {name}' } },
    })
    assert.deepEqual(bundle, before)
    assert.deepEqual(planReviewAction(bundle, candidate, REVIEW_ACTION.EDIT, 'Y {name}'), {
        kind: 'write',
        bundle: { ...before, nested: { ...before.nested, value: 'Y {name}' } },
    })
    assert.deepEqual(bundle, before)
})

test('Keep and Edit plans keep a __proto__ leaf, and can review one', () => {
    // A JavaScript object literal would set the prototype instead, so these come from JSON.
    const reviewed = (revisions: string, key: string) => {
        const parsed = JSON.parse(revisions) as Revision[]
        const candidate = buildReviewCandidates(semanticHistory(parsed), 'de').find(
            (item) => item.key === key
        )
        assert.ok(candidate, `no review candidate for ${key}`)
        const bundle = parsed.at(-1)!.de!
        const keep = planReviewAction(bundle, candidate, REVIEW_ACTION.KEEP)
        const edit = planReviewAction(bundle, candidate, REVIEW_ACTION.EDIT, 'Z')
        assert.ok(keep.kind === 'write' && edit.kind === 'write')
        return [JSON.stringify(keep.bundle), JSON.stringify(edit.bundle)]
    }
    assert.deepEqual(
        reviewed(
            `[{ "en": { "__proto__": "P", "value": "A" }, "de": { "__proto__": "X", "value": "Y" } },
              { "en": { "__proto__": "P2", "value": "A" }, "de": { "__proto__": "? X", "value": "Y" } }]`,
            '__proto__'
        ),
        ['{"__proto__":"X","value":"Y"}', '{"__proto__":"Z","value":"Y"}']
    )
    assert.deepEqual(
        reviewed(
            `[{ "en": { "__proto__": "P", "value": "A" }, "de": { "__proto__": "X", "value": "Y" } },
              { "en": { "__proto__": "P", "value": "B" }, "de": { "__proto__": "X", "value": "? Y" } }]`,
            'value'
        ),
        ['{"__proto__":"X","value":"Y"}', '{"__proto__":"X","value":"Z"}']
    )
})

test('an invalid Edit plan returns the review problems', () => {
    const bundle = { value: '? X {name}' }
    const candidate = candidateFor([
        { en: { value: 'A {name}' }, de: { value: 'X {name}' } },
        { en: { value: 'B {name}' }, de: bundle },
    ])
    const text = 'Y {user}'
    assert.deepEqual(planReviewAction(bundle, candidate, REVIEW_ACTION.EDIT, text), {
        kind: 'invalid',
        problems: reviewEditFindings(candidate, text),
    })
    assert.deepEqual(reviewEditFindings(candidate, text), [
        { code: 'missing-placeholder', names: ['name'], tokens: ['{name}'] },
        { code: 'unexpected-placeholder', names: ['user'], tokens: ['{user}'] },
    ])
})

test('Keep and Edit enforce current placeholders and ordinary target syntax', () => {
    const bundle = { value: '? X {{name}}' }
    const candidate = candidateFor([
        { en: { value: 'A {name}' }, de: { value: 'X {name}' } },
        { en: { value: 'B {name}' }, de: bundle },
    ])
    assert.equal(candidate.placeholderCompatible, false)
    assert.deepEqual(planReviewAction(bundle, candidate, REVIEW_ACTION.KEEP), {
        kind: 'invalid',
        problems: [{ code: 'placeholder-mismatch' }],
    })
    assert.deepEqual(reviewEditProblems(candidate, 'Y {name}'), [])
    assert.match(reviewEditProblems(candidate, 'Y {{name}}').join('\n'), /Missing placeholder/)
    assert.match(reviewEditProblems(candidate, 'Y').join('\n'), /Missing placeholder/)
    assert.match(reviewEditProblems(candidate, '? Y {name}').join('\n'), /reserved/)
    assert.match(reviewEditProblems(candidate, '! Y {name}').join('\n'), /reserved/)
    assert.match(
        reviewEditProblems(candidate, `Y {name}${String.fromCodePoint(0)}`).join('\n'),
        /Unsafe Unicode/
    )

    const duplicateCandidate = candidateFor([
        { en: { value: 'A {name} {name}' }, de: { value: 'X {name} {name}' } },
        { en: { value: 'B {name} {name}' }, de: { value: '? X {name} {name}' } },
    ])
    assert.match(
        reviewEditProblems(duplicateCandidate, 'Y {name}').join('\n'),
        /Missing placeholder/
    )
})

test('an uncommitted explicit request is discovered from the working tree', async () => {
    await withRepository((directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        writeLocales(directory, { de: { value: '? X' } })
        const review = prepareI18nReview({
            ...reviewOptions(directory, baseline),
            localeId: 'de',
        })
        assert.equal(review.candidates.length, 1)
        assert.equal(review.candidates[0]!.pendingProvenance, PENDING_PROVENANCE.EXPLICIT_REQUEST)
    })
})

test('working-tree Keep removes the Pending entry from the review queue', async () => {
    await withRepository((directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        commitLocales(directory, { en: { value: 'B' }, de: { value: '? X' } }, 'pending')
        writeLocales(directory, { de: { value: 'X' } })

        const review = prepareI18nReview({
            ...reviewOptions(directory, baseline),
            localeId: 'de',
        })
        assert.deepEqual(review.candidates, [])
    })
})

test('working-tree Pending edit keeps lineage and exposes the current target', async () => {
    await withRepository((directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        commitLocales(directory, { en: { value: 'B' }, de: { value: '? X' } }, 'pending')
        writeLocales(directory, { de: { value: '? Y' } })

        const review = prepareI18nReview({
            ...reviewOptions(directory, baseline),
            localeId: 'de',
        })
        assert.equal(review.candidates.length, 1)
        assert.equal(review.candidates[0]!.lastAcceptedSourceText, 'A')
        assert.equal(review.candidates[0]!.lastAcceptedTargetText, 'X')
        assert.equal(review.candidates[0]!.currentTargetText, 'Y')
    })
})

test('singular and plural Pending members remain independent candidates in source order', () => {
    const history = semanticHistory([
        {
            en: { countSingle: 'A', count: 'B' },
            de: { countSingle: 'X', count: 'Y' },
        },
        {
            en: { countSingle: 'AA', count: 'BB' },
            de: { countSingle: '? X', count: '? Y' },
        },
    ])
    assert.deepEqual(
        buildReviewCandidates(history, 'de').map(({ key }) => key),
        ['countSingle', 'count']
    )

    const singularOnly = semanticHistory([
        {
            en: { countSingle: 'A', count: 'B' },
            de: { countSingle: 'X', count: 'Y' },
        },
        {
            en: { countSingle: 'AA', count: 'B' },
            de: { countSingle: '? X', count: 'Y' },
        },
    ])
    assert.deepEqual(
        buildReviewCandidates(singularOnly, 'de').map(({ key }) => key),
        ['countSingle']
    )

    const pluralOnly = semanticHistory([
        {
            en: { countSingle: 'A', count: 'B' },
            de: { countSingle: 'X', count: 'Y' },
        },
        {
            en: { countSingle: 'A', count: 'BB' },
            de: { countSingle: 'X', count: '? Y' },
        },
    ])
    assert.deepEqual(
        buildReviewCandidates(pluralOnly, 'de').map(({ key }) => key),
        ['count']
    )
})

test('multi-entry session saves Keep and Edit incrementally while Skip remains Pending', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            {
                en: { first: 'A', second: 'B {name}', third: 'C' },
                de: { first: 'X', second: 'Y {name}', third: 'Z' },
            },
            'baseline'
        )
        commitLocales(
            directory,
            {
                en: { first: 'AA', second: 'BB {name}', third: 'CC' },
                de: { first: '? X', second: '? Y {name}', third: '? Z' },
            },
            'pending'
        )
        let writes = 0
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            ask: scriptedAnswers(['k', 'e', 'Neu {name}', 's']),
            stdout: captureStream().stream,
            stderr: captureStream().stream,
            write(path, bundle) {
                writes += 1
                return writeLocaleAtomically(path, bundle)
            },
        })
        assert.equal(status, 0)
        assert.equal(writes, 2)
        assert.deepEqual(readLocale(directory, 'de'), {
            first: 'X',
            second: 'Neu {name}',
            third: '? Z',
        })
    })
})

async function captureReviewTranscript(directory: string, baseline: string, answers: string[]) {
    const stdout = captureStream()
    const stderr = captureStream()
    const stdin = Object.assign(
        Readable.from(
            (async function* () {
                for (const answer of answers) {
                    await setImmediate()
                    yield `${answer}\n`
                }
                await setImmediate()
            })()
        ),
        { isTTY: true }
    )
    const cwd = process.cwd()
    const noColor = process.env.NO_COLOR
    process.chdir(directory)
    process.env.NO_COLOR = '1'
    try {
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            stdin,
            stdout: stdout.stream,
            stderr: stderr.stream,
        })
        assert.equal(status, 0, stderr.value() + stdout.value())
        assert.equal(stderr.value(), '')
        return stdout.value()
    } finally {
        process.chdir(cwd)
        if (noColor === undefined) delete process.env.NO_COLOR
        else process.env.NO_COLOR = noColor
    }
}

test('review session transcript is unchanged for blocked Keep, Keep, Edit, and Skip', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            {
                en: {
                    incompatible: 'Hello {name}',
                    uncommitted: 'Hello',
                    keep: 'Morning',
                    edit: 'Goodbye {name}',
                    skip: 'Thanks',
                },
                de: {
                    incompatible: 'Hallo {name}',
                    uncommitted: 'Hallo',
                    keep: 'Morgen',
                    edit: 'Tschüss {name}',
                    skip: 'Danke',
                },
            },
            'baseline'
        )
        commitLocales(
            directory,
            {
                en: {
                    incompatible: 'Hello {user}',
                    uncommitted: 'Welcome',
                    keep: 'Good morning',
                    edit: 'See you {name}',
                    skip: 'Thank you',
                },
                de: {
                    incompatible: '? Hallo {name}',
                    uncommitted: 'Hallo',
                    keep: '? Morgen',
                    edit: '? Tschüss {name}',
                    skip: '? Danke',
                },
            },
            'source change'
        )
        writeLocales(directory, { de: { ...readLocale(directory, 'de'), uncommitted: '? Hallo' } })

        const transcript = await captureReviewTranscript(directory, baseline, [
            'k',
            's',
            'k',
            's',
            'k',
            'e',
            'Bis bald',
            'Bis bald {name}',
            's',
        ])
        assert.equal(
            transcript,
            `Deutsch (de): 5 review-pending translation(s)
Path: ${LOCALE_DIR}/de.json

Review actions record your decision; they do not prove linguistic correctness.
Press Ctrl+C to cancel.

[1/5] incompatible

English at last accepted checkpoint:
  Hello {name}

Current English:
  Hello {user}

Current target:
  Hallo {name}

Placeholder status: incompatible (runtime uses English)

[e] Edit, [s] Skip (Keep unavailable: runtime currently uses English)
> Keep is unavailable because runtime currently uses English.

[e] Edit, [s] Skip (Keep unavailable: runtime currently uses English)
>\x20
Skipped

[2/5] uncommitted

English at last accepted checkpoint:
  Hello

Current English:
  Welcome

Current target:
  Hallo

Placeholder status: compatible

[e] Edit, [s] Skip (Keep unavailable: the target is canonically identical to a committed value)
> Keep is unavailable because the target is canonically identical to a committed value. Run lexmit sync de and commit the review marker first.

[e] Edit, [s] Skip (Keep unavailable: the target is canonically identical to a committed value)
>\x20
Skipped

[3/5] keep

English at last accepted checkpoint:
  Morning

Current English:
  Good morning

Current target:
  Morgen

Placeholder status: compatible

[e] Edit, [k] Keep, [s] Skip
>\x20
Saved

[4/5] edit

English at last accepted checkpoint:
  Goodbye {name}

Current English:
  See you {name}

Current target:
  Tschüss {name}

Placeholder status: compatible

[e] Edit, [k] Keep, [s] Skip
>\x20
New German target (Enter to skip):
>\x20
Invalid target:
  Missing placeholder: {name}

Enter the target again, or press Enter to skip:
>\x20
Saved

[5/5] skip

English at last accepted checkpoint:
  Thanks

Current English:
  Thank you

Current target:
  Danke

Placeholder status: compatible

[e] Edit, [k] Keep, [s] Skip
>\x20
Skipped

Review complete: 1 edited, 1 kept.
Saved: 2
Skipped: 3
Remaining: 0
`
        )
        assert.deepEqual(
            readFileSync(join(directory, LOCALE_DIR, 'de.json')),
            Buffer.from(`{
    "incompatible": "? Hallo {name}",
    "uncommitted": "? Hallo",
    "keep": "Morgen",
    "edit": "Bis bald {name}",
    "skip": "? Danke"
}
`)
        )
    })
})

test('review session transcript is unchanged for a Keep blocked by a malformed historical target', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'Hello' }, de: { value: 'Hallo' } },
            'baseline'
        )
        const localePath = join(directory, LOCALE_DIR, 'de.json')
        writeFileSync(localePath, '{')
        git(directory, ['add', `${LOCALE_DIR}/de.json`])
        git(directory, ['commit', '-q', '-m', 'malformed target'])
        commitLocales(
            directory,
            { en: { value: 'Welcome' }, de: { value: 'Hallo' } },
            'repair target'
        )
        writeLocales(directory, { de: { value: '? Hallo' } })

        const transcript = await captureReviewTranscript(directory, baseline, ['k', 's'])
        assert.equal(
            transcript,
            `Deutsch (de): 1 review-pending translation(s)
Path: ${LOCALE_DIR}/de.json

Review actions record your decision; they do not prove linguistic correctness.
Press Ctrl+C to cancel.

[1/1] value

English at last accepted checkpoint:
  Hello

Current English:
  Welcome

Current target:
  Hallo

Placeholder status: compatible

[e] Edit, [s] Skip (Keep unavailable: the target is canonically identical to a committed value)
> Keep is unavailable because the target is canonically identical to a committed value. First commit an explicit review marker for this key, then review it again.

[e] Edit, [s] Skip (Keep unavailable: the target is canonically identical to a committed value)
>\x20
Skipped

Review complete: 0 edited, 0 kept.
Saved: 0
Skipped: 1
Remaining: 0
`
        )
        assert.deepEqual(
            readFileSync(localePath),
            Buffer.from(`{
    "value": "? Hallo"
}
`)
        )
    })
})

test('input ending mid-review stops with saved decisions instead of hanging', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { first: 'A', second: 'B' }, de: { first: 'X', second: 'Y' } },
            'baseline'
        )
        commitLocales(
            directory,
            { en: { first: 'AA', second: 'BB' }, de: { first: '? X', second: '? Y' } },
            'pending'
        )
        const stdout = captureStream()
        const stderr = captureStream()
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            stdin: Readable.from(['k\n']),
            stdout: stdout.stream,
            stderr: stderr.stream,
        })
        assert.equal(status, 1)
        assert.match(stdout.value(), /Review interrupted: 0 edited, 1 kept\./)
        assert.match(stderr.value(), /Input ended before the session finished/)
        assert.deepEqual(readLocale(directory, 'de'), { first: 'X', second: '? Y' })
    })
})

type Change = (directory: string) => void

// Simulate a merge that leaves the working files alone.
function startMerge(directory: string) {
    const head = git(directory, ['rev-parse', 'HEAD~1'])
    writeFileSync(join(directory, '.git', 'MERGE_HEAD'), `${head}\n`)
}

// Three keys wait for review. A step can change the repository while its prompt is open.
async function reviewWhile(steps: [answer: string, change?: Change][], extra = {}) {
    return withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { a: 'A', b: 'B', c: 'C' }, de: { a: 'X', b: 'Y', c: 'Z' } },
            'baseline'
        )
        commitLocales(
            directory,
            { en: { a: 'A2', b: 'B2', c: 'C2' }, de: { a: '? X', b: '? Y', c: '? Z' } },
            'pending'
        )
        const stdout = captureStream()
        const stderr = captureStream()
        let step = 0
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            ask: async () => {
                assert.ok(step < steps.length, 'review requested an unexpected answer')
                const [answer, change] = steps[step]!
                step += 1
                change?.(directory)
                return answer
            },
            stdout: stdout.stream,
            stderr: stderr.stream,
            ...extra,
        })
        const locale = readFileSync(join(directory, LOCALE_DIR, 'de.json'), 'utf8')
        return { status, stdout: stdout.value(), stderr: stderr.value(), locale }
    })
}

test('review keeps edits and commits made while a prompt is open', async () => {
    const result = await reviewWhile([
        ['k'],
        [
            'k',
            (directory) =>
                commitLocales(directory, { de: { a: 'X', b: '? Y', c: 'Neu' } }, 'elsewhere'),
        ],
    ])
    assert.equal(result.stderr, '')
    assert.equal(result.status, 0)
    assert.deepEqual(JSON.parse(result.locale), { a: 'X', b: 'Y', c: 'Neu' })
})

for (const [name, change] of [
    [
        'its English changes',
        (directory) => writeLocales(directory, { en: { a: 'A2', b: 'B3', c: 'C2' } }),
    ],
    [
        'its translation changes',
        (directory) => writeLocales(directory, { de: { a: 'X', b: '? Anna', c: '? Z' } }),
    ],
    [
        // The files stay the same, but B2 is now the English that was last accepted.
        'its last accepted English changes',
        (directory) => {
            const { en, de } = { en: readLocale(directory, 'en'), de: readLocale(directory, 'de') }
            commitLocales(directory, { de: { ...de, b: 'Y2' } }, 'accept')
            commitLocales(directory, { en: { ...en, b: 'B4' }, de: { ...de, b: '? Y2' } }, 'again')
            writeLocales(directory, { en, de })
        },
    ],
] satisfies [string, Change][]) {
    test(`review saves nothing and returns the answer if ${name} during the prompt`, async () => {
        let changed = ''
        const result = await reviewWhile([
            ['k'],
            ['e'],
            [
                'Neu',
                (directory) => {
                    change(directory)
                    changed = readFileSync(join(directory, LOCALE_DIR, 'de.json'), 'utf8')
                },
            ],
        ])
        assert.equal(result.status, 1)
        assert.match(result.stderr, /'b' changed while it was being reviewed\./)
        assert.match(result.stderr, /\nNot saved:\n {2}b: Neu\nRun lexmit review de again\.\n$/)
        assert.match(result.stdout, /Review interrupted: 0 edited, 1 kept\./)
        assert.equal(result.locale, changed)
    })
}

test('review reads both sides once a merge starts while a prompt is open', async () => {
    const result = await reviewWhile([
        [
            's',
            (directory) => {
                // This side still has the old translation of b unmarked under the new English.
                git(directory, ['switch', '-q', '-c', 'other', 'HEAD~1'])
                commitLocales(directory, { en: { a: 'A2', b: 'B2', c: 'C2' } }, 'other')
                const other = git(directory, ['rev-parse', 'HEAD'])
                git(directory, ['switch', '-q', '-'])
                writeFileSync(join(directory, '.git', 'MERGE_HEAD'), `${other}\n`)
            },
        ],
        ['s'],
        ['s'],
    ])
    assert.equal(result.stderr, '')
    const [before, after] = result.stdout.split('[2/3] b')
    assert.doesNotMatch(before!, /Keep unavailable/u)
    assert.match(after!, /Keep unavailable/u)
})

test('review shows current text and passes over entries settled meanwhile', async () => {
    const result = await reviewWhile([
        [
            's',
            (directory) =>
                writeLocales(directory, {
                    en: { a: 'A2', b: 'B2', c: 'C3' },
                    de: { a: '? X', b: 'Fertig', c: '? Z3' },
                }),
        ],
        ['k'],
    ])
    assert.equal(result.stderr, '')
    assert.match(
        result.stdout,
        /\[3\/3\] c\n[^[]*Current English:\n {2}C3\n[^[]*Current target:\n {2}Z3\n/
    )
    assert.doesNotMatch(result.stdout, /\[2\/3\]/)
    assert.deepEqual(JSON.parse(result.locale), { a: '? X', b: 'Fertig', c: 'Z3' })
})

for (const [name, change, message] of [
    [
        'de.json changes',
        (directory) => writeLocales(directory, { de: { a: 'Anna' } }),
        /de\.json changed before it could be saved\./,
    ],
    [
        'en.json changes',
        (directory) => writeLocales(directory, { en: { a: 'A3', b: 'B2', c: 'C2' } }),
        /en\.json changed before it could be saved\./,
    ],
    [
        'HEAD moves',
        (directory) => git(directory, ['commit', '-q', '--allow-empty', '-m', 'elsewhere']),
        /HEAD or the merge changed before the save\./,
    ],
    [
        'a merge starts',
        (directory) => startMerge(directory),
        /HEAD or the merge changed before the save\./,
    ],
] satisfies [string, Change, RegExp][]) {
    test(`review does not replace the locale if ${name} before the rename`, async (t) => {
        let directory = ''
        let expected = ''
        const write = fs.writeFileSync
        t.mock.method(fs, 'writeFileSync', (...args: Parameters<typeof write>) => {
            write(...args)
            if (!String(args[0]).endsWith('.tmp')) return
            change(directory)
            expected = readFileSync(join(directory, LOCALE_DIR, 'de.json'), 'utf8')
        })
        const result = await reviewWhile([['k', (current) => (directory = current)]])
        t.mock.restoreAll()
        assert.equal(result.status, 1)
        assert.match(result.stderr, message)
        assert.equal(result.locale, expected)
    })
}

for (const [name, lines, message] of [
    ['an unknown choice', 'k\nx\nk\nk\n', /'x' is not a choice\./],
    ['an invalid target', 'k\ne\n? Neu\nk\nk\n', /The target is invalid\./],
] satisfies [string, string, RegExp][]) {
    test(`review stops piped answers after ${name}`, async () => {
        const result = await reviewWhile([], { ask: undefined, stdin: Readable.from([lines]) })
        assert.equal(result.status, 1)
        assert.match(result.stderr, message)
        assert.match(result.stderr, /Piped answers after this one were not used\./)
        assert.deepEqual(JSON.parse(result.locale), { a: 'X', b: '? Y', c: '? Z' })
    })
}

test('review stops piped answers after an unavailable Keep', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { a: 'A', b: 'B' }, de: { a: 'X', b: 'Y' } },
            'baseline'
        )
        commitLocales(
            directory,
            { en: { a: '{n} A', b: 'B2' }, de: { a: '? X', b: '? Y' } },
            'pending'
        )
        const stderr = captureStream()
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            stdin: Readable.from(['k\nk\nk\n']),
            stdout: captureStream().stream,
            stderr: stderr.stream,
        })
        assert.equal(status, 1)
        assert.match(stderr.value(), /Keep is unavailable\. Piped answers after this one/)
        assert.deepEqual(readLocale(directory, 'de'), { a: '? X', b: '? Y' })
    })
})

test('review uses every piped line and stops when an entry changes meanwhile', async () => {
    const all = await reviewWhile([], {
        ask: undefined,
        stdin: Readable.from(['k\ne\nNeu\ns\n']),
    })
    assert.equal(all.stderr, '')
    assert.deepEqual(JSON.parse(all.locale), { a: 'X', b: 'Neu', c: '? Z' })

    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { a: 'A', b: 'B' }, de: { a: 'X', b: 'Y' } },
            'baseline'
        )
        const pending = { en: { a: 'A2', b: 'B2' }, de: { a: '? X', b: '? Y' } }
        commitLocales(directory, pending, 'pending')
        let output = ''
        const stderr = captureStream()
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            stdin: Readable.from(['s\nk\n']),
            stdout: {
                write(text: string) {
                    output += text
                    if (!output.endsWith('> ')) return
                    writeLocales(directory, { en: { ...pending.en, b: 'B3' } })
                },
            },
            stderr: stderr.stream,
        })
        assert.equal(status, 1)
        assert.match(stderr.value(), /'b' changed\. Piped answers after this one/)
        assert.deepEqual(readLocale(directory, 'de'), pending.de)
    })
})

test('all-Skip session preserves exact bytes and performs no writes', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            {
                en: { first: 'A', second: 'B', third: 'C' },
                de: { first: 'X', second: 'Y', third: 'Z' },
            },
            'baseline'
        )
        commitLocales(
            directory,
            {
                en: { first: 'AA', second: 'BB', third: 'CC' },
                de: { first: '? X', second: '? Y', third: '? Z' },
            },
            'pending'
        )
        const localePath = join(directory, LOCALE_DIR, 'de.json')
        const before = readFileSync(localePath)
        const indexBefore = git(directory, ['write-tree'])
        let writes = 0
        assert.equal(
            await runI18nReview(['de'], {
                ...reviewOptions(directory, baseline),
                ask: scriptedAnswers(['s', 's', 's']),
                stdout: captureStream().stream,
                stderr: captureStream().stream,
                write() {
                    writes += 1
                },
            }),
            0
        )
        assert.equal(writes, 0)
        assert.deepEqual(readFileSync(localePath), before)
        assert.equal(git(directory, ['write-tree']), indexBefore)
    })
})

test('incompatible Pending disables Keep and Edit can repair placeholders', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A {name}' }, de: { value: 'X {name}' } },
            'baseline'
        )
        commitLocales(
            directory,
            { en: { value: 'B {name}' }, de: { value: '? X {user}' } },
            'pending'
        )
        const stdout = captureStream()
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            ask: scriptedAnswers(['k', 'e', 'Y {name}']),
            stdout: stdout.stream,
            stderr: captureStream().stream,
        })
        assert.equal(status, 0)
        assert.equal(readLocale(directory, 'de').value, 'Y {name}')
        assert.match(stdout.value(), /incompatible \(runtime uses English\)/)
        assert.match(stdout.value(), /Keep is unavailable/)
    })
})

test('invalid Edit input is not written and Enter preserves Pending', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        commitLocales(directory, { en: { value: 'B' }, de: { value: '? X' } }, 'pending')
        let writes = 0
        const stdout = captureStream()
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            ask: scriptedAnswers(['e', '? Invalid', '']),
            stdout: stdout.stream,
            stderr: captureStream().stream,
            write() {
                writes += 1
            },
        })
        assert.equal(status, 0)
        assert.equal(writes, 0)
        assert.equal(readLocale(directory, 'de').value, '? X')
        assert.match(stdout.value(), /Invalid target/)
    })
})

test('review preserves unrelated repairable sync debt exactly', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            {
                en: {
                    review: 'A',
                    missing: 'Missing',
                    stale: 'Old scaffold',
                    drift: 'Old accepted source',
                    obsolete: 'Obsolete source',
                },
                de: {
                    review: 'X',
                    stale: '! Old scaffold',
                    drift: 'Accepted target',
                    obsolete: '! Obsolete source',
                },
            },
            'baseline'
        )
        commitLocales(
            directory,
            {
                en: {
                    review: 'B',
                    missing: 'Missing',
                    stale: 'New scaffold',
                    drift: 'New accepted source',
                },
                de: {
                    review: '? X',
                    stale: '! Old scaffold',
                    drift: 'Accepted target',
                    obsolete: '! Obsolete source',
                },
            },
            'source change with its review marker'
        )

        // 'drift' is a review too: its English moved and no marker has been written yet.
        // Keep is unavailable there until the marker exists, so it is skipped and left alone.
        assert.equal(
            await runI18nReview(['de'], {
                ...reviewOptions(directory, baseline),
                ask: scriptedAnswers(['k', 's']),
                stdout: captureStream().stream,
                stderr: captureStream().stream,
            }),
            0
        )
        assert.deepEqual(readLocale(directory, 'de'), {
            review: 'X',
            stale: '! Old scaffold',
            drift: 'Accepted target',
            obsolete: '! Obsolete source',
        })
    })
})

test('obsolete Accepted and Pending targets still block review before prompting', async () => {
    for (const obsoleteTarget of ['Real target', '? Real target']) {
        await withRepository(async (directory) => {
            const baseline = commitLocales(
                directory,
                {
                    en: { review: 'A', obsolete: 'Old source' },
                    de: { review: 'X', obsolete: 'Real target' },
                },
                'baseline'
            )
            writeLocales(directory, {
                en: { review: 'B' },
                de: { review: '? X', obsolete: obsoleteTarget },
            })
            let prompts = 0
            let writes = 0
            const status = await runI18nReview(['de'], {
                ...reviewOptions(directory, baseline),
                ask: async () => {
                    prompts += 1
                    return 'k'
                },
                stdout: captureStream().stream,
                stderr: captureStream().stream,
                write() {
                    writes += 1
                },
            })
            assert.equal(status, 1)
            assert.equal(prompts, 0)
            assert.equal(writes, 0)
        })
    }
})

test('locale with no Pending values exits successfully without prompting or writing', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        let prompts = 0
        let writes = 0
        const stdout = captureStream()
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            ask: async () => {
                prompts += 1
                return 's'
            },
            stdout: stdout.stream,
            stderr: captureStream().stream,
            write() {
                writes += 1
            },
        })
        assert.equal(status, 0)
        assert.equal(prompts, 0)
        assert.equal(writes, 0)
        assert.match(stdout.value(), /no translations need review/)
    })
})

test('missing history and orphan Pending fail before prompting or writing', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        let prompts = 0
        let writes = 0
        const stderr = captureStream()
        const options = {
            ...reviewOptions(directory, '0000000000000000000000000000000000000000'),
            ask: async () => {
                prompts += 1
                return 's'
            },
            stdout: captureStream().stream,
            stderr: stderr.stream,
            write() {
                writes += 1
            },
        }
        assert.equal(await runI18nReview(['de'], options), 1)
        assert.match(stderr.value(), /Full i18n history through the audited baseline is required/)

        commitLocales(directory, { en: { value: 'A' }, de: {} }, 'withdraw')
        writeLocales(directory, { de: { value: '? X' } })
        assert.equal(await runI18nReview(['de'], { ...options, baseline }), 1)
        assert.equal(prompts, 0)
        assert.equal(writes, 0)
    })
})

test('shallow history refuses review before prompting or writing', async () => {
    await withRepository(async (sourceDirectory) => {
        const baseline = commitLocales(
            sourceDirectory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        commitLocales(sourceDirectory, { en: { value: 'B' }, de: { value: '? X' } }, 'pending')

        const cloneParent = mkdtempSync(join(tmpdir(), 'lexmit-i18n-review-shallow-'))
        const clone = join(cloneParent, 'clone')
        try {
            execFileSync(
                'git',
                ['clone', '-q', '--depth', '1', pathToFileURL(sourceDirectory).href, clone],
                { stdio: ['ignore', 'pipe', 'pipe'] }
            )
            let prompts = 0
            let writes = 0
            const stderr = captureStream()
            const status = await runI18nReview(['de'], {
                ...reviewOptions(clone, baseline),
                ask: async () => {
                    prompts += 1
                    return 'k'
                },
                stdout: captureStream().stream,
                stderr: stderr.stream,
                write() {
                    writes += 1
                },
            })
            assert.equal(status, 1)
            assert.equal(prompts, 0)
            assert.equal(writes, 0)
            assert.match(stderr.value(), /shallow checkout|Full i18n history/)
            assert.equal(readLocale(clone, 'de').value, '? X')
        } finally {
            rmSync(cloneParent, { recursive: true, force: true })
        }
    })
})

test('malformed current data and accepted placeholder mismatch fail before prompting', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            {
                en: { review: 'A', invalid: 'Value {name}' },
                de: { review: 'X', invalid: 'Wert {name}' },
            },
            'baseline'
        )
        let prompts = 0
        let writes = 0
        const options = {
            ...reviewOptions(directory, baseline),
            ask: async () => {
                prompts += 1
                return 's'
            },
            stdout: captureStream().stream,
            stderr: captureStream().stream,
            write() {
                writes += 1
            },
        }

        writeFileSync(join(directory, LOCALE_DIR, 'de.json'), '{ invalid', 'utf8')
        assert.equal(await runI18nReview(['de'], options), 1)

        writeLocales(directory, {
            en: { review: 'B', invalid: 'Value {name}' },
            de: { review: '? X', invalid: 'Wert {user}' },
        })
        assert.equal(await runI18nReview(['de'], options), 1)
        assert.equal(prompts, 0)
        assert.equal(writes, 0)
    })
})

test('successful progress survives a later write failure', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { first: 'A', second: 'B' }, de: { first: 'X', second: 'Y' } },
            'baseline'
        )
        commitLocales(
            directory,
            { en: { first: 'AA', second: 'BB' }, de: { first: '? X', second: '? Y' } },
            'pending'
        )
        let writes = 0
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            ask: scriptedAnswers(['k', 'k']),
            stdout: captureStream().stream,
            stderr: captureStream().stream,
            write(path, bundle) {
                writes += 1
                if (writes === 2) throw new Error('injected review write failure')
                return writeLocaleAtomically(path, bundle)
            },
        })
        assert.equal(status, 1)
        assert.deepEqual(readLocale(directory, 'de'), { first: 'X', second: '? Y' })
    })
})

test('EOF after a successful decision preserves prior progress', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { first: 'A', second: 'B' }, de: { first: 'X', second: 'Y' } },
            'baseline'
        )
        commitLocales(
            directory,
            { en: { first: 'AA', second: 'BB' }, de: { first: '? X', second: '? Y' } },
            'pending'
        )
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            ask: scriptedAnswers(['k', new Error('EOF')]),
            stdout: captureStream().stream,
            stderr: captureStream().stream,
        })
        assert.equal(status, 1)
        assert.deepEqual(readLocale(directory, 'de'), { first: 'X', second: '? Y' })
    })
})

test('EOF before the first action leaves Pending state and index unchanged', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        commitLocales(directory, { en: { value: 'B' }, de: { value: '? X' } }, 'pending')
        const indexBefore = git(directory, ['write-tree'])
        let writes = 0
        const status = await runI18nReview(['de'], {
            ...reviewOptions(directory, baseline),
            ask: scriptedAnswers([new Error('EOF')]),
            stdout: captureStream().stream,
            stderr: captureStream().stream,
            write() {
                writes += 1
            },
        })
        assert.equal(status, 1)
        assert.equal(writes, 0)
        assert.equal(readLocale(directory, 'de').value, '? X')
        assert.equal(git(directory, ['write-tree']), indexBefore)
    })
})

test('review preserves an existing staged change and leaves commit graph unchanged', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        commitLocales(directory, { en: { value: 'B' }, de: { value: '? X' } }, 'pending')
        writeFileSync(join(directory, 'staged.txt'), 'staged\n', 'utf8')
        git(directory, ['add', 'staged.txt'])
        const indexBefore = git(directory, ['write-tree'])
        const headBefore = git(directory, ['rev-parse', 'HEAD'])
        assert.equal(
            await runI18nReview(['de'], {
                ...reviewOptions(directory, baseline),
                ask: scriptedAnswers(['k']),
                stdout: captureStream().stream,
                stderr: captureStream().stream,
            }),
            0
        )
        assert.equal(git(directory, ['write-tree']), indexBefore)
        assert.equal(git(directory, ['rev-parse', 'HEAD']), headBefore)
    })
})

test('invalid review usage exits 2 without reading history', async (context) => {
    const stderr = captureStream()
    const i18nDir = mkdtempSync(join(tmpdir(), 'lexmit-review-usage-'))
    context.after(() => rmSync(i18nDir, { recursive: true, force: true }))
    for (const args of [[], ['de', 'ru'], ['en'], ['not_a_locale'], ['fr']]) {
        assert.equal(await runI18nReview(args, { stderr: stderr.stream, i18nDir }), 2)
    }
    assert.match(
        stderr.value(),
        /Usage: lexmit review|English source|valid locale code|does not exist/
    )
})

test('prepare returns the same deterministic candidate order without mutating files', async () => {
    await withRepository((directory) => {
        const baseline = commitLocales(
            directory,
            { en: { first: 'A', second: 'B' }, de: { first: 'X', second: 'Y' } },
            'baseline'
        )
        commitLocales(
            directory,
            { en: { first: 'AA', second: 'BB' }, de: { first: '? X', second: '? Y' } },
            'pending'
        )
        const before = readFileSync(join(directory, LOCALE_DIR, 'de.json'), 'utf8')
        const review = prepareI18nReview({
            ...reviewOptions(directory, baseline),
            localeId: 'de',
        })
        assert.deepEqual(
            review.candidates.map(({ key }) => key),
            ['first', 'second']
        )
        assert.equal(readFileSync(join(directory, LOCALE_DIR, 'de.json'), 'utf8'), before)
    })
})

test('the review header shows the locale path with forward slashes', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        commitLocales(directory, { en: { value: 'B' }, de: { value: '? X' } }, 'pending')
        const review = prepareI18nReview({
            ...reviewOptions(directory, baseline),
            localeId: 'de',
        })
        const stdout = captureStream()
        await reviewLocaleSession({
            reload: () => review,
            // Mimic Windows path.relative on Linux with one backslash between the parts.
            review: { ...review, localePath: join(process.cwd(), 'i18n\\de.json') },
            ask: scriptedAnswers(['s']),
            stdout: stdout.stream,
            env: {},
        })
        assert.match(stdout.value(), /\nPath: i18n\/de\.json\n/u)
    })
})

test('session core accepts an injected writer and scripted actions without stdin', async () => {
    await withRepository(async (directory) => {
        const baseline = commitLocales(
            directory,
            { en: { value: 'A' }, de: { value: 'X' } },
            'baseline'
        )
        commitLocales(directory, { en: { value: 'B' }, de: { value: '? X' } }, 'pending')
        const review = prepareI18nReview({
            ...reviewOptions(directory, baseline),
            localeId: 'de',
        })
        assert.deepEqual(
            planReviewAction(
                review.locale.bundle as LocaleBundle,
                review.candidates[0]!,
                REVIEW_ACTION.SKIP
            ),
            { kind: 'skip' }
        )
        const stdout = captureStream()
        const counts = await reviewLocaleSession({
            reload: () => review,
            review,
            ask: scriptedAnswers(['s']),
            stdout: stdout.stream,
            write() {
                throw new Error('Skip must not write')
            },
        })
        assert.deepEqual(counts, { edited: 0, kept: 0, skipped: 1 })
        assert.equal(readLocale(directory, 'de').value, '? X')
        assert.match(stdout.value(), /English at last accepted checkpoint:\n {2}A/)
        assert.match(stdout.value(), /Current English:\n {2}B/)
        assert.match(stdout.value(), /Current target:\n {2}X/)
        assert.match(stdout.value(), /Placeholder status: compatible/)
        assert.match(
            stdout.value(),
            /record your decision; they do not prove linguistic correctness/
        )
    })
})
