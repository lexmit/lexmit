import assert from 'node:assert/strict'
import test from 'node:test'
import type { HistoryGit } from './history.mts'
import { entryId } from './history-events.mts'
import {
    analyzeCommittedHistory,
    analyzeRepairableProspective,
    I18nHistoryDataError,
    snapshotFromBundles,
    summarizeHistory,
} from './history.mts'
import { buildReviewCandidates, keepAvailability } from './review.mts'
import { planI18nSync } from './sync.mts'

// The pair gives the English and German for one key. A string is the whole broken German file.
type Texts = [en: string | null, de: string | null] | string
type Commit = [parents: string[], texts: Texts]
type Graph = Record<string, Commit>

function bundle(text: string | null) {
    return JSON.stringify(text === null ? { z: 'z' } : { z: 'z', a: text })
}

// List parents before children as in git rev-list. swapped reverses each merge's parents.
function fakeGit(graph: Graph, head: string, { swapped = false, merging = [] as string[] } = {}) {
    const parentsOf = (id: string) => (swapped ? [...graph[id]![0]].reverse() : graph[id]![0])
    const reachable = (id: string): Set<string> =>
        new Set([id, ...parentsOf(id).flatMap((parent) => [...reachable(parent)])])
    function after(baseline: string, tips: string[]) {
        const listed = new Set<string>()
        function visit(id: string) {
            for (const parent of parentsOf(id)) visit(parent)
            if (id !== baseline && reachable(id).has(baseline)) listed.add(id)
        }
        tips.forEach(visit)
        return [...listed]
    }
    return {
        resolveRevision: (revision: string) => (revision === 'HEAD' ? head : revision),
        isAncestor: (ancestor: string, id: string) => reachable(id).has(ancestor),
        isShallow: () => false,
        hasLegacyGrafts: () => false,
        mergeHeads: () => merging,
        localeCommits: (baseline: string, tips: string[]) =>
            after(baseline, tips).map((id) => ({ id, parents: parentsOf(id) })),
        lastLocaleCommit: (baseline: string, tip: string) => after(baseline, [tip]).at(-1),
        treeBlobs(id: string) {
            const texts = graph[id]![1]
            const [en, de] = typeof texts === 'string' ? ['A', null] : texts
            return new Map([
                ['i18n/en.json', bundle(en)],
                ['i18n/de.json', typeof texts === 'string' ? texts : bundle(de)],
            ])
        },
        readBlobs: (ids: string[]) => new Map(ids.map((id) => [id, id])),
    } as unknown as HistoryGit
}

function replay(graph: Graph, head: string, options?: Parameters<typeof fakeGit>[2]) {
    const git = fakeGit(graph, head, options)
    return analyzeCommittedHistory({ git, baseline: 'base', localeDir: 'i18n' })
}

function german(history: ReturnType<typeof replay>) {
    return summarizeHistory(history).locales.get('de')!.entries.get('a')
}

const cases: { name: string; graph: Graph; state: string; acceptedFor?: string }[] = [
    {
        name: 'a translation of the old English needs review when the other side changed it',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            german: [['base'], ['A', 'Y']],
            merge: [
                ['english', 'german'],
                ['B', 'Y'],
            ],
        },
        state: 'review',
        acceptedFor: 'A',
    },
    {
        name: 'a Keep on a branch survives the merge',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            bot: [['english'], ['B', '? X']],
            keep: [['bot'], ['B', 'X']],
            other: [['english'], ['B', 'X']],
            merge: [
                ['other', 'keep'],
                ['B', 'X'],
            ],
        },
        state: 'accepted',
        acceptedFor: 'B',
    },
    {
        name: 'a branch without the Keep still needs review',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            other: [['base'], ['A', 'X']],
            merge: [
                ['other', 'english'],
                ['B', 'X'],
            ],
        },
        state: 'review',
        acceptedFor: 'A',
    },
    {
        name: 'text written by the merge is accepted for the merged English',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            german: [['base'], ['A', 'Y']],
            merge: [
                ['english', 'german'],
                ['B', 'Z'],
            ],
        },
        state: 'accepted',
        acceptedFor: 'B',
    },
    {
        name: 'a review request on one side withdraws the acceptance both sides shared',
        graph: {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            other: [['base'], ['A', 'X']],
            merge: [
                ['other', 'request'],
                ['A', '? X'],
            ],
        },
        state: 'review',
        acceptedFor: 'A',
    },
    {
        name: 'text accepted on one side counts for the English the other side restored',
        graph: {
            base: [[], ['A', 'X']],
            german: [['base'], ['A', 'Y']],
            english: [['base'], ['B', 'X']],
            restored: [['english'], ['A', 'X']],
            merge: [
                ['restored', 'german'],
                ['A', 'Y'],
            ],
        },
        state: 'accepted',
        acceptedFor: 'A',
    },
    {
        name: 'a merge of three branches decides from all of them',
        graph: {
            base: [[], ['A', 'X']],
            one: [['base'], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            german: [['base'], ['A', 'Y']],
            merge: [
                ['one', 'english', 'german'],
                ['B', 'Y'],
            ],
        },
        state: 'review',
        acceptedFor: 'A',
    },
    {
        name: 'a branch older than the baseline counts by the English in its last commit',
        graph: {
            root: [[], ['A', 'X']],
            base: [['root'], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            old: [['root'], ['A', 'Y']],
            merge: [
                ['english', 'old'],
                ['B', 'Y'],
            ],
        },
        state: 'review',
        acceptedFor: 'A',
    },
    {
        name: 'a scaffold after the merge is Missing whatever the sides had',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            german: [['base'], ['A', 'Y']],
            merge: [
                ['english', 'german'],
                ['B', '! B'],
            ],
        },
        state: 'missing',
    },
]

for (const { name, graph, state, acceptedFor } of cases) {
    test(`${name}, in either parent order`, () => {
        for (const swapped of [false, true]) {
            const entry = german(replay(graph, 'merge', { swapped }))!
            assert.equal(entry.effectiveState, state)
            assert.equal(entry.checkpoint?.sourceText, acceptedFor)
        }
    })
}

test('crossing merges and repeated ones keep the decision of the side that made it', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        english: [['base'], ['B', 'X']],
        german: [['base'], ['A', 'Y']],
        left: [
            ['english', 'german'],
            ['B', 'Y'],
        ],
        right: [
            ['german', 'english'],
            ['B', 'Y'],
        ],
        bot: [['left'], ['B', '? Y']],
        keep: [['bot'], ['B', 'Y']],
        merge: [
            ['right', 'keep'],
            ['B', 'Y'],
        ],
        again: [
            ['merge', 'left'],
            ['B', 'Y'],
        ],
    }
    for (const swapped of [false, true]) {
        assert.equal(german(replay(graph, 'right', { swapped }))!.effectiveState, 'review')
        assert.equal(german(replay(graph, 'merge', { swapped }))!.effectiveState, 'accepted')
        assert.equal(german(replay(graph, 'again', { swapped }))!.effectiveState, 'accepted')
    }
})

test('a broken commit on a merged branch leaves only its last files as evidence', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        english: [['base'], ['B', 'X']],
        broken: [['base'], '{"z":null}'],
        repaired: [['broken'], ['A', 'Y']],
        merge: [
            ['english', 'repaired'],
            ['B', 'Y'],
        ],
    }
    assert.equal(german(replay(graph, 'merge'))!.effectiveState, 'review')
    // Swapping the parents puts the broken commit on the first-parent line, where replay fails.
    assert.throws(() => replay(graph, 'merge', { swapped: true }), I18nHistoryDataError)
})

test('sync marks what a merge left in review, and the marker holds after the commit', () => {
    const { graph } = cases[0]!
    const plan = planI18nSync({
        history: replay(graph, 'merge'),
        sourceBundle: { z: 'z', a: 'B' },
    })
    assert.equal(plan.locales[0]!.bundle.a, '? Y')
    const marked: Graph = { ...graph, marked: [['merge'], ['B', '? Y']] }
    assert.equal(german(replay(marked, 'marked'))!.effectiveState, 'review')
})

test('a merge in progress reads the way it will once committed', () => {
    for (const { graph } of cases) {
        const [parents, texts] = graph.merge!
        const history = replay(graph, parents[0]!, { merging: parents.slice(1) })
        const [en, de] = texts as [string, string]
        const next = snapshotFromBundles(
            'merge',
            new Map([
                ['en', { z: 'z', a: en }],
                ['de', { z: 'z', a: de }],
            ])
        )
        assert.deepEqual(
            german(analyzeRepairableProspective(history, next)),
            german(replay(graph, 'merge'))
        )
    }
})

test('Keep is offered during a merge only when the merge commit would record it', () => {
    const { graph } = cases[0]!
    const history = replay(graph, 'english', { merging: ['german'] })
    const next = snapshotFromBundles(
        'merge',
        new Map([
            ['en', { z: 'z', a: 'B' }],
            ['de', { z: 'z', a: 'Y' }],
        ])
    )
    const prospective = analyzeRepairableProspective(history, next)
    const [candidate] = buildReviewCandidates(prospective, 'de', history.snapshot)
    // HEAD has X. A diff against HEAD alone would mistake Y from the other side for new text.
    assert.deepEqual(keepAvailability(candidate!), {
        available: false,
        reason: 'no-acceptance-diff',
        remediation: 'sync-and-commit',
    })
})

test('sync settles when a merge brings back a pair somebody asked to review', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        german: [['base'], ['A', 'Y']],
        request: [['base'], ['A', '? X']],
        english: [['request'], ['B', 'X']],
        merge: [
            ['german', 'english'],
            ['A', 'X'],
        ],
        synced: [['merge'], ['A', '? X']],
    }
    for (const swapped of [false, true]) {
        assert.equal(german(replay(graph, 'merge', { swapped }))!.effectiveState, 'review')
        const entry = german(replay(graph, 'synced', { swapped }))!
        assert.equal(entry.effectiveState, 'review')
        assert.equal(entry.acceptedPairSeen, false)
    }
})

test('sync can mark text from a branch older than the baseline before the merge commit', () => {
    const graph: Graph = {
        root: [[], ['A', 'X']],
        base: [['root'], ['A', 'X']],
        english: [['base'], ['B', 'X']],
        old: [['root'], ['A', 'Y']],
        merge: [
            ['english', 'old'],
            ['B', '? Y'],
        ],
    }
    assert.equal(german(replay(graph, 'merge'))!.lineageCheckpoint?.sourceText, 'A')
})

test('a branch with an evidence gap cannot vouch for an acceptance', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        german: [['base'], ['A', 'Y']],
        broken: [['german'], '{'],
        repaired: [['broken'], ['A', 'Y']],
        other: [['base'], ['A', 'X']],
        merge: [
            ['repaired', 'other'],
            ['A', 'Y'],
        ],
    }
    assert.equal(german(replay(graph, 'merge'))!.effectiveState, 'review')
})

test('merging touches only entries that changed since the sides split', () => {
    const { graph } = cases[0]!
    const history = replay(graph, 'english', { merging: ['german'] })
    assert.deepEqual([...history.merging!.divergence.changed], [entryId('de', 'a')])
})
