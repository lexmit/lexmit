import { TARGET_VALUE_KIND, type TargetValue } from './runtime.mts'
import {
    ACCEPTING_EVENTS,
    analyzeTransition,
    applyEvents,
    applyEvidenceGaps,
    checkpointOf,
    entryId,
    HISTORY_EVENT,
    pairKey,
    PENDING_PROVENANCE,
    putEntry,
    sameText,
    targetAt,
    type Checkpoint,
    type HistoryEntry,
    type HistoryEvent,
    type HistorySnapshot,
    type HistoryState,
    type PendingProvenance,
} from './history-events.mts'

// Git records the parents in order, but doesn't say which branch was main. Merging origin/main
// into a local main can reverse that order. Acceptance must come out the same either way.

// A branch has no state if it split off before the baseline or replay failed on it.
// Only the files at its tip count.
export type MergeSide = { snapshot: HistorySnapshot; state: HistoryState | undefined }

export type Divergence = {
    // Ids of the entries written since the sides split.
    changed: Set<string>
    contains: (side: number, revision: string) => boolean
}

// HEAD comes first in a merge in progress.
export type Merging = { sides: MergeSide[]; divergence: Divergence }

type SideEntry = {
    index: number
    value: TargetValue
    sourceText: string | undefined
    entry: HistoryEntry | undefined
    revision: string
}
type Merged = Pick<HistoryEntry, 'locale' | 'key'> & {
    value: TargetValue
    sourceText: string | undefined
    revision: string
}

const PROVENANCE_RANK: PendingProvenance[] = [
    PENDING_PROVENANCE.EXPLICIT_REQUEST,
    PENDING_PROVENANCE.MANUAL_EDIT,
    PENDING_PROVENANCE.BASELINE,
    PENDING_PROVENANCE.ORPHAN,
    PENDING_PROVENANCE.SOURCE_CHANGE,
]

// Parents precede their children in commits. Both parents and sides are indexes into commits.
export function findDivergence(
    commits: readonly { parents: readonly number[]; changed: readonly string[] }[],
    positions: ReadonlyMap<string, number>,
    sides: readonly (number | undefined)[]
): Divergence {
    const bits = sides.map((_, index) => 1n << BigInt(index))
    const everyone = sides.reduce<bigint>(
        (all, side, index) => (side === undefined ? all : all | bits[index]!),
        0n
    )
    const reachedBy = new Map<number, bigint>()
    let partial = 0
    function reach(position: number, by: bigint) {
        const before = reachedBy.get(position) ?? 0n
        const after = before | by
        if (after === before) return
        reachedBy.set(position, after)
        if (before !== 0n) partial -= 1
        if (after !== everyone) partial += 1
    }
    sides.forEach((side, index) => side !== undefined && reach(side, bits[index]!))

    const changed = new Set<string>()
    for (let position = Math.max(...reachedBy.keys()); partial > 0; position -= 1) {
        const by = reachedBy.get(position)
        if (by === undefined) continue
        const commit = commits[position]!
        if (by !== everyone) {
            partial -= 1
            for (const id of commit.changed) changed.add(id)
        }
        for (const parent of commit.parents) reach(parent, by)
    }
    return {
        changed,
        contains(side, revision) {
            const by = reachedBy.get(positions.get(revision) ?? -1)
            return by === undefined || (by & bits[side]!) !== 0n
        },
    }
}

function smallest<T>(items: T[], rank: (item: T) => string): T | undefined {
    let best: T | undefined
    for (const item of items) if (best === undefined || rank(item) < rank(best)) best = item
    return best
}

// A review request withdraws only the acceptances in that side's history. If none remain,
// the pair counts as never accepted.
function poolEvidence(sides: SideEntry[], contains: Divergence['contains']) {
    const acceptedPairs = new Map<string, Checkpoint>()
    const standing = new Map<string, string[]>()
    const known = sides.filter((side) => side.entry !== undefined)
    // A side with a gap can withdraw an acceptance, but not vouch for one.
    const proven = known.filter((side) => side.entry!.gapIds.size === 0)
    for (const { entry } of proven) {
        for (const [pair, revisions] of entry!.standing ?? []) {
            const kept = new Set(standing.get(pair))
            for (const revision of revisions) {
                const withdrawn = known.some(
                    (side) =>
                        contains(side.index, revision) &&
                        !side.entry!.standing?.get(pair)?.includes(revision)
                )
                if (!withdrawn) kept.add(revision)
            }
            if (kept.size > 0) standing.set(pair, [...kept])
        }
    }
    for (const { entry } of proven) {
        for (const [pair, checkpoint] of entry!.acceptedPairs) {
            const other = acceptedPairs.get(pair)
            if (!standing.has(pair) || (other && other.revision <= checkpoint.revision)) continue
            acceptedPairs.set(pair, checkpoint)
        }
    }
    return { acceptedPairs, standing }
}

function sourceChange(merged: Merged, targetText: string, checkpoint: Checkpoint | null) {
    return {
        provenance: PENDING_PROVENANCE.SOURCE_CHANGE,
        revision: merged.revision,
        sourceText: merged.sourceText,
        targetText,
        lineageCheckpoint: checkpoint,
    }
}

function lineageOf(entry: HistoryEntry) {
    return entry.pending?.lineageCheckpoint ?? entry.checkpoint
}

// Set accepts when the merge itself accepts the checkpoint's pair.
type Decision = Pick<HistoryEntry, 'checkpoint' | 'pending'> & { accepts?: true }

// If only an unreplayed branch has this unmarked text, use the English at its tip.
// The text needs review if the merged English differs.
function unreplayedDecision(merged: Merged, sides: SideEntry[], text: string) {
    const { sourceText } = merged
    const holding = sides.filter(
        ({ value }) => value.kind === TARGET_VALUE_KIND.ACCEPTED && sameText(value.targetText, text)
    )
    if (holding.includes(sides[0]!)) return undefined
    if (holding.some((side) => sameText(side.sourceText, sourceText))) return undefined
    const tip = smallest(holding, (side) => side.revision)
    if (tip?.sourceText === undefined || sourceText === undefined) return undefined
    const checkpoint = checkpointOf(tip.sourceText, text, tip.revision)
    return { checkpoint, pending: sourceChange(merged, text, checkpoint), accepts: true } as const
}

// Return undefined to use the change from the first parent, as when the merge wrote new text.
function mergeDecision(
    merged: Merged,
    sides: SideEntry[],
    standing: ReadonlyMap<string, string[]>
): Decision | undefined {
    const { value, sourceText } = merged
    if (value.kind !== TARGET_VALUE_KIND.ACCEPTED && value.kind !== TARGET_VALUE_KIND.PENDING) {
        return { checkpoint: null, pending: null }
    }
    const text = value.targetText
    const holds = (kind: TargetValue['kind']) => (side: SideEntry) =>
        side.value.kind === kind &&
        'targetText' in side.value &&
        sameText(side.value.targetText, text)
    const proven = sides.filter((side) => side.entry && side.entry.gapIds.size === 0)
    const unmarked = proven.filter(holds(TARGET_VALUE_KIND.ACCEPTED))
    // Break ties the same way whichever side comes first.
    const steady = (candidates: SideEntry[]) =>
        smallest(candidates, (side) => lineageOf(side.entry!)?.revision ?? '')?.entry
    const accepts = ({ entry }: SideEntry) =>
        sameText(entry!.checkpoint?.sourceText, sourceText) &&
        sameText(entry!.checkpoint?.targetText, text)

    if (value.kind === TARGET_VALUE_KIND.ACCEPTED) {
        const acceptedAt = smallest(standing.get(pairKey(sourceText, text)) ?? [], (id) => id)
        const accepted = steady(unmarked.filter(accepts))
        if (acceptedAt !== undefined || accepted) {
            const checkpoint = accepted?.checkpoint ?? checkpointOf(sourceText, text, acceptedAt!)
            return acceptedAt === undefined
                ? { checkpoint, pending: null, accepts: true }
                : { checkpoint, pending: null }
        }
        const holder = steady(unmarked)
        if (holder) {
            const { checkpoint } = holder
            const pending = holder.pending ?? sourceChange(merged, text, checkpoint)
            return { checkpoint, pending }
        }
        return unreplayedDecision(merged, sides, text)
    }

    const marked = proven.filter(
        (side) => holds(TARGET_VALUE_KIND.PENDING)(side) && side.entry!.pending
    )
    for (const provenance of PROVENANCE_RANK) {
        const entry = steady(
            marked.filter((side) => side.entry!.pending!.provenance === provenance)
        )
        if (entry) return { checkpoint: entry.checkpoint, pending: entry.pending }
    }
    // Adding a marker to text accepted for this English asks for another review.
    const accepted = steady(unmarked.filter(accepts))
    if (accepted) {
        const { checkpoint } = accepted
        const pending = {
            ...sourceChange(merged, text, checkpoint),
            provenance: PENDING_PROVENANCE.EXPLICIT_REQUEST,
        }
        return { checkpoint, pending }
    }
    const holder = steady(unmarked)
    if (holder) {
        const { checkpoint } = holder
        return { checkpoint, pending: holder.pending ?? sourceChange(merged, text, checkpoint) }
    }
    const unreplayed = unreplayedDecision(merged, sides, text)
    if (unreplayed) return unreplayed
    // The merge wrote new text and marked it for review. Use an earlier acceptance from
    // one side to show which translation it replaces.
    const donor = steady(proven.filter((side) => lineageOf(side.entry!)))
    if (!donor) return undefined
    const provenances = proven.map((side) => side.entry!.pending?.provenance)
    const pending = {
        ...sourceChange(merged, text, lineageOf(donor)),
        provenance:
            PROVENANCE_RANK.find((provenance) => provenances.includes(provenance)) ??
            PENDING_PROVENANCE.MANUAL_EDIT,
    }
    return { checkpoint: donor.checkpoint, pending }
}

function sideEntries(sides: readonly MergeSide[], locale: string, key: string): SideEntry[] {
    return sides.map(({ snapshot, state }, index) => ({
        index,
        value: targetAt(snapshot, locale, key),
        sourceText: snapshot.source.get(key),
        entry: state?.entries.get(entryId(locale, key)),
        revision: snapshot.revision,
    }))
}

// Removing the marker from any of these texts would still leave it in Review. The merge
// can take the unmarked text from a side that has it for different English.
export function textsLeftInReview(
    { sides, divergence }: Merging,
    next: HistorySnapshot,
    locale: string,
    key: string
): string[] {
    const known = sideEntries(sides, locale, key)
    const { standing } = poolEvidence(known, divergence.contains)
    const { revision } = next
    const sourceText = next.source.get(key)
    return known.flatMap(({ index, value }) => {
        if (value.kind !== TARGET_VALUE_KIND.ACCEPTED) return []
        const decision = mergeDecision(
            { locale, key, value, sourceText, revision },
            known,
            standing
        )
        const review = decision ? decision.pending !== null : index === 0
        return review ? [value.targetText] : []
    })
}

// Apply the merge to the first side's state and return its events. Reconcile only entries
// changed since the sides split or touched by the merge itself.
export function applyMerge(
    state: HistoryState,
    sides: readonly MergeSide[],
    next: HistorySnapshot,
    { changed, contains }: Divergence
): HistoryEvent[] {
    const { revision } = next
    const first = sides[0]!.snapshot
    const transition = analyzeTransition(first, next, revision)
    const candidates = new Map<string, { locale: string; key: string }>()
    const add = (locale: string, key: string) =>
        candidates.set(entryId(locale, key), { locale, key })
    for (const id of changed) {
        for (const side of sides) {
            const entry = side.state?.entries.get(id)
            if (entry) add(entry.locale, entry.key)
        }
    }
    for (const event of transition) {
        if (event.locale !== undefined) add(event.locale, event.key)
        else for (const locale of state.locales) add(locale, event.key)
    }

    // Give the state a new owner so the transition can't change the entries saved below.
    state.owner = {}
    const before = [...candidates].map(([id, { locale, key }]) => ({
        id,
        locale,
        key,
        sides: sideEntries(sides, locale, key),
    }))
    applyEvidenceGaps(state, first, next)
    const events = applyEvents(state, transition)

    const unreadable = new Set(next.gaps.map((gap) => gap.locale))
    const reviewed = new Set<string>()
    for (const { id, locale, key, sides: known } of before) {
        const own = state.entries.get(id)
        const { acceptedPairs, standing } = poolEvidence(known, contains)
        const merged = {
            locale,
            key,
            value: targetAt(next, locale, key),
            sourceText: next.source.get(key),
            revision,
        }
        const readable = !unreadable.has(locale) && !unreadable.has('en')
        const decision = readable ? mergeDecision(merged, known, standing) : undefined
        if (!decision) {
            if (!own || own.gapIds.size > 0) continue
            for (const [pair, checkpoint] of own.acceptedPairs) {
                if (!own.standing?.get(pair)?.includes(revision)) continue
                acceptedPairs.set(pair, checkpoint)
                standing.set(pair, [revision])
            }
            putEntry(state, { ...own, acceptedPairs, standing })
            continue
        }
        const { checkpoint, pending } = decision
        if (pending?.provenance === PENDING_PROVENANCE.EXPLICIT_REQUEST) {
            if (pending.revision === revision) {
                const pair = pairKey(merged.sourceText, pending.targetText)
                standing.delete(pair)
                acceptedPairs.delete(pair)
            }
        }
        if (checkpoint && decision.accepts) {
            const pair = pairKey(checkpoint.sourceText, checkpoint.targetText)
            acceptedPairs.set(pair, checkpoint)
            standing.set(pair, [revision])
        }
        if (pending && merged.value.kind === TARGET_VALUE_KIND.ACCEPTED) reviewed.add(id)
        const lastProven = known.map((side) => side.entry?.lastProvenCheckpoint).find(Boolean)
        putEntry(state, {
            locale,
            key,
            checkpoint,
            lastProvenCheckpoint: checkpoint ?? lastProven ?? null,
            pending,
            acceptedPairs,
            standing,
            gapIds: new Set(),
            owner: state.owner,
        })
    }
    // The diff against the first parent can look like an acceptance when the merge
    // took text from another side that still needs review.
    return events.map((event) =>
        event.locale !== undefined &&
        ACCEPTING_EVENTS.has(event.kind) &&
        reviewed.has(entryId(event.locale, event.key))
            ? ({ ...event, kind: HISTORY_EVENT.SOURCE_TRIGGERED_PENDING } as HistoryEvent)
            : event
    )
}
