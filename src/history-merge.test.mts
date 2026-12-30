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
import { planI18nSync, validateAuthoritativePlan } from './sync.mts'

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
        name: 'a merge of three branches takes a Keep only the middle one has',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            bot: [['english'], ['B', '? X']],
            keep: [['bot'], ['B', 'X']],
            merge: [
                ['english', 'keep', 'base'],
                ['B', 'X'],
            ],
        },
        state: 'accepted',
        acceptedFor: 'B',
    },
    {
        name: 'a Keep for new English answers the request, so the old pair counts when it returns',
        graph: {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            english: [['request'], ['B', '? X']],
            keep: [['english'], ['B', 'X']],
            other: [['base'], ['A', 'X']],
            merged: [
                ['other', 'keep'],
                ['B', 'X'],
            ],
            merge: [['merged'], ['A', 'X']],
        },
        state: 'accepted',
        acceptedFor: 'A',
    },
    {
        name: 'a pair withdrawn before the split counts again when its English returns',
        graph: {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            other: [['request'], ['A', '? X']],
            english: [['request'], ['B', '? X']],
            merged: [
                ['other', 'english'],
                ['B', '? X'],
            ],
            keep: [['merged'], ['B', 'X']],
            merge: [['keep'], ['A', 'X']],
        },
        state: 'accepted',
        acceptedFor: 'A',
    },
    {
        name: 'removing the marker in the merge itself is a Keep',
        graph: {
            base: [[], ['A', 'X']],
            one: [['base'], ['A', '? X']],
            two: [['base'], ['A', '? X']],
            merge: [
                ['one', 'two'],
                ['A', 'X'],
            ],
        },
        state: 'accepted',
        acceptedFor: 'A',
    },
    {
        name: 'a Keep made in the merge counts again when a later English change is reverted',
        graph: {
            base: [[], ['A', 'X']],
            one: [['base'], ['A', '? X']],
            two: [['base'], ['B', '? X']],
            kept: [
                ['one', 'two'],
                ['B', 'X'],
            ],
            changed: [['kept'], ['A', 'X']],
            merge: [['changed'], ['B', 'X']],
        },
        state: 'accepted',
        acceptedFor: 'B',
    },
    {
        name: 'removing the marker in the merge itself is a Keep that lasts',
        graph: {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            english: [['base'], ['B', '? X']],
            merged: [
                ['request', 'english'],
                ['A', 'X'],
            ],
            changed: [['merged'], ['B', '? X']],
            keep: [['changed'], ['B', 'X']],
            merge: [['keep'], ['A', 'X']],
        },
        state: 'accepted',
        acceptedFor: 'A',
    },
    {
        name: 'that Keep lasts when another branch had asked to review the same pair',
        graph: {
            base: [[], ['A', 'X']],
            edit: [['base'], ['A', 'Y']],
            one: [['edit'], ['A', '? X']],
            two: [['edit'], ['A', '? X']],
            merged: [
                ['one', 'two'],
                ['A', 'X'],
            ],
            request: [['base'], ['A', '? X']],
            english: [['request'], ['B', 'X']],
            joined: [
                ['merged', 'english'],
                ['B', 'X'],
            ],
            merge: [['joined'], ['A', 'X']],
        },
        state: 'accepted',
        acceptedFor: 'A',
    },
    {
        name: 'a request still marked on one side keeps the text in review',
        graph: {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            english: [['request'], ['B', '? X']],
            restored: [['english'], ['A', '? X']],
            edit: [['english'], ['B', '? Y']],
            undone: [['edit'], ['B', '? X']],
            keep: [['english'], ['B', 'X']],
            merged: [
                ['restored', 'undone'],
                ['A', '? X'],
            ],
            merge: [
                ['merged', 'keep'],
                ['A', 'X'],
            ],
        },
        state: 'review',
        acceptedFor: 'B',
    },
    {
        name: 'a request made in the merge ends like any other request',
        graph: {
            base: [[], ['A', 'X']],
            one: [['base'], ['A', 'X']],
            two: [['base'], ['A', 'X']],
            merged: [
                ['one', 'two'],
                ['A', '? X'],
            ],
            english: [['merged'], ['B', '? X']],
            keep: [['english'], ['B', 'X']],
            merge: [['keep'], ['A', 'X']],
        },
        state: 'accepted',
        acceptedFor: 'A',
    },
    {
        name: 'text the merge marked stays marked after English changed and returned on one side',
        graph: {
            base: [[], ['A', 'X']],
            edit: [['base'], ['A', 'Y']],
            english: [['edit'], ['B', 'Y']],
            restored: [['english'], ['A', 'Y']],
            other: [['edit'], ['A', 'Y']],
            merge: [
                ['restored', 'other'],
                ['A', '? X'],
            ],
        },
        state: 'review',
        acceptedFor: 'A',
    },
    {
        name: 'English deleted and restored counts like English that changed and returned',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', '? X']],
            keep: [['english'], ['B', 'X']],
            deleted: [['keep'], [null, 'X']],
            merge: [['deleted'], ['A', 'X']],
        },
        state: 'accepted',
        acceptedFor: 'A',
    },
    {
        name: 'text the merge marked stays marked when it replaces text that needed review',
        graph: {
            base: [[], ['B', 'Y']],
            english: [['base'], ['A', 'X']],
            edit: [['english'], ['A', 'Y']],
            other: [['base'], ['A', 'Y']],
            merge: [
                ['edit', 'other'],
                ['A', '? X'],
            ],
        },
        state: 'review',
        acceptedFor: 'B',
    },
    {
        name: 'a request whose marker an earlier merge dropped still counts',
        graph: {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            english: [['request'], ['B', '? X']],
            keep: [['english'], ['B', 'X']],
            restored: [['english'], ['A', '? X']],
            dropped: [
                ['keep', 'restored'],
                ['A', 'X'],
            ],
            other: [['dropped'], ['A', 'X']],
            back: [['dropped'], ['B', 'X']],
            merge: [
                ['other', 'back'],
                ['A', 'X'],
            ],
        },
        state: 'review',
        acceptedFor: 'B',
    },
    {
        name: 'text written after English was deleted and restored keeps its marker',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'Y']],
            deleted: [['english'], [null, 'Y']],
            restored: [['deleted'], ['A', 'Y']],
            merge: [['restored'], ['A', '? X']],
        },
        state: 'review',
        acceptedFor: 'B',
    },
    {
        name: 'a Keep on a branch counts again when a later English change is reverted',
        graph: {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            english: [['request'], ['B', '? X']],
            keep: [['request'], ['A', 'X']],
            changed: [['keep'], ['B', 'X']],
            merged: [
                ['english', 'changed'],
                ['B', 'X'],
            ],
            merge: [['merged'], ['A', 'X']],
        },
        state: 'accepted',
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
            const history = replay(graph, 'merge', { swapped })
            const entry = german(history)!
            assert.equal(entry.effectiveState, state)
            assert.equal(entry.checkpoint?.sourceText, acceptedFor)

            // One sync is enough, and it never accepts what needs review.
            const sourceBundle = Object.fromEntries(history.snapshot.source)
            const synced = validateAuthoritativePlan(
                history,
                planI18nSync({ history, sourceBundle })
            )
            assert.equal(german(synced)!.effectiveState, state)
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
        if (parents.length === 1) continue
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

test('a merge takes a pair proven on one side when the other has an evidence gap', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        broken: [['base'], '{'],
        repaired: [['broken'], ['A', 'X']],
        english: [['base'], ['B', '? X']],
        merge: [
            ['repaired', 'english'],
            ['A', 'X'],
        ],
    }
    assert.equal(german(replay(graph, 'merge'))!.effectiveState, 'accepted')
})

test('a request wins over text two branches accepted for other English, whatever their ids', () => {
    for (const [one, two] of [
        ['k1', 'k2'],
        ['k2', 'k1'],
    ] as const) {
        const graph: Graph = {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            english: [['request'], ['C', '? X']],
            [one]: [['english'], ['A', 'X']],
            left: [[one], ['C', 'X']],
            [two]: [['english'], ['B', 'X']],
            right: [[two], ['C', 'X']],
            restored: [['english'], ['A', '? X']],
            joined: [
                ['left', 'right'],
                ['C', 'X'],
            ],
            merge: [
                ['restored', 'joined'],
                ['A', 'X'],
            ],
        }
        for (const swapped of [false, true]) {
            assert.equal(german(replay(graph, 'merge', { swapped }))!.effectiveState, 'review')
        }
    }
})

test('a request an earlier merge left unmarked outlasts one more merge, whatever the ids', () => {
    for (const [request, english] of [
        ['k1', 'k2'],
        ['k2', 'k1'],
    ] as const) {
        const graph: Graph = {
            base: [[], ['A', 'X']],
            [english]: [['base'], ['C', 'X']],
            [request]: [['base'], ['A', '? X']],
            changed: [[request], ['B', '? X']],
            keep: [['changed'], ['B', 'X']],
            restored: [['changed'], ['A', '? X']],
            dropped: [
                ['keep', 'restored'],
                ['A', 'X'],
            ],
            joined: [
                ['dropped', english],
                ['C', 'X'],
            ],
            synced: [['joined'], ['C', '? X']],
            reverted: [['synced'], ['A', '? X']],
        }
        for (const swapped of [false, true]) {
            const history = replay(graph, 'reverted', { swapped })
            const plan = planI18nSync({ history, sourceBundle: { z: 'z', a: 'A' } })
            assert.equal(plan.locales[0]!.bundle.a, '? X')
        }
    }
})

test('sync settles when a request meets a Keep from a branch replay cannot read', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        request: [['base'], ['A', '? X']],
        english: [['request'], ['B', '? X']],
        restored: [['english'], ['A', '? X']],
        keep: [['english'], ['B', 'X']],
        broken: [['keep'], '{'],
        repaired: [['broken'], ['B', 'X']],
        merge: [
            ['restored', 'repaired'],
            ['A', 'X'],
        ],
    }
    const history = replay(graph, 'merge')
    const plan = planI18nSync({ history, sourceBundle: { z: 'z', a: 'A' } })
    assert.equal(plan.locales[0]!.bundle.a, '? X')
    assert.equal(german(validateAuthoritativePlan(history, plan))!.effectiveState, 'review')
})

test('sync settles when English changes after a merge dropped a marker', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        request: [['base'], ['A', '? X']],
        english: [['request'], ['B', '? X']],
        restored: [['english'], ['A', '? X']],
        keep: [['english'], ['B', 'X']],
        changed: [['keep'], ['C', 'X']],
        merge: [
            ['restored', 'changed'],
            ['A', 'X'],
        ],
    }
    for (const swapped of [false, true]) {
        const committed = replay(graph, 'merge', { swapped })
        const bundles = new Map([
            ['en', { z: 'z', a: 'B' }],
            ['de', { z: 'z', a: 'X' }],
        ])
        const history = analyzeRepairableProspective(committed, snapshotFromBundles('wt', bundles))
        const plan = planI18nSync({ history, sourceBundle: { z: 'z', a: 'B' } })
        assert.doesNotThrow(() => validateAuthoritativePlan(committed, plan))
    }
})

test('English that returned on one side ends the request, whichever side comes first', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        request: [['base'], ['A', '? X']],
        english: [['request'], ['B', '? X']],
        keep: [['english'], ['B', 'X']],
        restored: [['english'], ['A', '? X']],
        dropped: [
            ['keep', 'restored'],
            ['A', 'X'],
        ],
        other: [['dropped'], ['A', 'X']],
        back: [['dropped'], ['B', 'X']],
        merged: [
            ['other', 'back'],
            ['B', 'X'],
        ],
        changed: [['merged'], ['C', 'X']],
        bot: [['changed'], ['C', '? X']],
        reverted: [['bot'], ['B', '? X']],
    }
    for (const swapped of [false, true]) {
        const history = replay(graph, 'reverted', { swapped })
        const plan = planI18nSync({ history, sourceBundle: { z: 'z', a: 'B' } })
        assert.equal(plan.locales[0]!.bundle.a, 'X')
    }
})

test('merging touches only entries that changed since the sides split', () => {
    const { graph } = cases[0]!
    const history = replay(graph, 'english', { merging: ['german'] })
    assert.deepEqual([...history.merging!.changed.keys()], [entryId('de', 'a')])
})

test('later merges skip what a merge copied from the side that changed it', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        german: [['base'], ['A', 'Y']],
        other: [['base'], ['A', 'X']],
        copied: [
            ['other', 'german'],
            ['A', 'Y'],
        ],
        dropped: [
            ['other', 'german'],
            ['A', 'X'],
        ],
        edited: [['copied'], ['A', 'Z']],
        later: [['german'], ['A', 'Y']],
    }
    for (const swapped of [false, true]) {
        const changedAfter = (head: string) => [
            ...replay(graph, head, { swapped, merging: ['later'] }).merging!.changed.keys(),
        ]
        assert.deepEqual(changedAfter('copied'), [])
        assert.deepEqual(changedAfter('dropped'), [entryId('de', 'a')])
        assert.deepEqual(changedAfter('edited'), [entryId('de', 'a')])
    }
})

test('an acceptance that filled an evidence gap holds when the repaired branch merges again', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        other: [['base'], ['A', 'X']],
        broken: [['base'], '{'],
        fixed: [['broken'], ['A', 'X']],
        merge: [
            ['other', 'fixed'],
            ['A', 'X'],
        ],
        later: [['fixed'], ['A', 'X']],
        again: [
            ['merge', 'later'],
            ['A', 'X'],
        ],
    }
    for (const swapped of [false, true]) {
        assert.equal(german(replay(graph, 'again', { swapped }))!.effectiveState, 'accepted')
    }
})

// An earlier merge drops the marker of an open request.
const droppedRequest: Graph = {
    base: [[], ['A', 'X']],
    request: [['base'], ['A', '? X']],
    english: [['request'], ['B', '? X']],
    keep: [['english'], ['B', 'X']],
    restored: [['english'], ['A', '? X']],
    dropped: [
        ['keep', 'restored'],
        ['A', 'X'],
    ],
}

const syncs: { name: string; graph: Graph; writes: string }[] = [
    {
        name: 'keeps a marker the merge added to text accepted on both sides',
        graph: {
            base: [[], ['A', 'X']],
            one: [['base'], ['A', 'X']],
            two: [['base'], ['A', 'X']],
            head: [
                ['one', 'two'],
                ['A', '? X'],
            ],
        },
        writes: '? X',
    },
    {
        name: 'clears a marker written for English the merge took back',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            bot: [['english'], ['B', '? X']],
            other: [['base'], ['A', 'X']],
            head: [
                ['other', 'bot'],
                ['A', '? X'],
            ],
        },
        writes: 'X',
    },
    {
        name: 'accepts a pair from either side after the merge wrote new text',
        graph: {
            base: [[], ['A', 'X']],
            english: [['base'], ['B', 'X']],
            german: [['base'], ['A', 'Y']],
            merge: [
                ['english', 'german'],
                ['B', 'Z'],
            ],
            changed: [['merge'], ['B', 'Y']],
            head: [['changed'], ['A', 'Y']],
        },
        writes: 'Y',
    },
    {
        name: 'accepts new text of a merge when its English returns',
        graph: {
            base: [[], ['A', 'X']],
            one: [['base'], ['B', 'X']],
            two: [['base'], ['B', 'X']],
            merge: [
                ['one', 'two'],
                ['B', 'Z'],
            ],
            changed: [['merge'], ['A', 'Z']],
            bot: [['changed'], ['A', '? Z']],
            head: [['bot'], ['B', '? Z']],
        },
        writes: 'Z',
    },
    {
        name: 'keeps a dropped request after merging a marker for other English',
        graph: {
            ...droppedRequest,
            changed: [['base'], ['C', 'X']],
            bot: [['changed'], ['C', '? X']],
            merge: [
                ['dropped', 'bot'],
                ['C', '? X'],
            ],
            head: [['merge'], ['A', '? X']],
        },
        writes: '? X',
    },
    {
        name: 'forgets a dropped request once English returned to accepted wording',
        graph: {
            ...droppedRequest,
            returned: [['dropped'], ['B', 'X']],
            changed: [['base'], ['C', 'X']],
            merge: [
                ['returned', 'changed'],
                ['C', 'X'],
            ],
            bot: [['merge'], ['C', '? X']],
            head: [['bot'], ['B', '? X']],
        },
        writes: 'X',
    },
    {
        name: 'keeps a request that only one of two merged branches has seen',
        graph: {
            base: [[], ['A', 'X']],
            request: [['base'], ['A', '? X']],
            english: [['base'], ['B', 'X']],
            merged: [
                ['english', 'request'],
                ['B', '? X'],
            ],
            bot: [['english'], ['B', '? X']],
            both: [
                ['bot', 'merged'],
                ['B', '? X'],
            ],
            head: [['both'], ['A', '? X']],
        },
        writes: '? X',
    },
]

for (const { name, graph, writes } of syncs) {
    test(`sync ${name}`, () => {
        for (const swapped of [false, true]) {
            const history = replay(graph, Object.keys(graph).at(-1)!, { swapped })
            const sourceBundle = Object.fromEntries(history.snapshot.source)
            const plan = planI18nSync({ history, sourceBundle })
            assert.equal(plan.locales[0]!.bundle.a, writes)
        }
    })
}

test('a marker the merge put on text from a branch older than the baseline is a request', () => {
    const graph: Graph = {
        before: [[], ['A', 'X']],
        base: [['before'], ['A', 'X']],
        old: [['before'], ['A', 'Y']],
        merge: [
            ['base', 'old'],
            ['A', '? Y'],
        ],
    }
    const history = replay(graph, 'merge')
    const plan = planI18nSync({ history, sourceBundle: { z: 'z', a: 'A' } })
    assert.equal(plan.locales[0]!.bundle.a, '? Y')
})

test('a merged branch with an orphan marker or unreadable files does not stop replay', () => {
    const graph: Graph = {
        before: [[], ['A', 'X']],
        base: [['before'], ['A', 'X']],
        gone: [['base'], ['A', null]],
        orphan: [['gone'], ['A', '? Y']],
        fixed: [['orphan'], ['A', 'Y']],
        english: [['base'], ['B', 'X']],
        merge: [
            ['english', 'fixed'],
            ['B', 'Y'],
        ],
        old: [['before'], '{"z":null}'],
        next: [
            ['merge', 'old'],
            ['B', 'Y'],
        ],
    }
    assert.equal(german(replay(graph, 'merge'))!.effectiveState, 'review')
    assert.equal(german(replay(graph, 'next'))!.effectiveState, 'review')
})

test('a merge in progress stops when HEAD has a file replay cannot read', () => {
    const graph: Graph = {
        base: [[], ['A', 'X']],
        broken: [['base'], '{'],
        other: [['base'], ['A', 'Y']],
    }
    assert.throws(() => replay(graph, 'broken', { merging: ['other'] }), /de/u)
})
