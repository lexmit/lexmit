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

// Ids of the entries written since the sides split. Each has one bit per side that wrote it.
export type ChangedEntries = ReadonlyMap<string, bigint>

// HEAD comes first in a merge in progress.
export type Merging = { sides: MergeSide[]; changed: ChangedEntries }

type SideEntry = {
    value: TargetValue
    sourceText: string | undefined
    entry: HistoryEntry | undefined
    revision: string
}
type Merged = {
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

function sideBit(index: number) {
    return 1n << BigInt(index)
}

// Parents precede their children in commits. Both parents and sides are indexes into commits.
export function changedSinceSplit(
    commits: readonly { parents: readonly number[]; changed: readonly string[] }[],
    sides: readonly (number | undefined)[]
): ChangedEntries {
    const bits = sides.map((_, index) => sideBit(index))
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

    const changed = new Map<string, bigint>()
    for (let position = Math.max(...reachedBy.keys()); partial > 0; position -= 1) {
        const by = reachedBy.get(position)
        if (by === undefined) continue
        const commit = commits[position]!
        if (by !== everyone) {
            partial -= 1
            for (const id of commit.changed) changed.set(id, (changed.get(id) ?? 0n) | by)
        }
        for (const parent of commit.parents) reach(parent, by)
    }
    return changed
}

function smallest<T>(items: T[], rank: (item: T) => string): T | undefined {
    let best: T | undefined
    for (const item of items) if (best === undefined || rank(item) < rank(best)) best = item
    return best
}

function isProven({ entry }: SideEntry) {
    return entry !== undefined && entry.gapIds.size === 0
}

// Every pair accepted on any side. Like a history without merges, a merge never forgets one.
// A side with a gap can't vouch for its pairs.
function poolAcceptedPairs(sides: SideEntry[]) {
    const pairs = new Map<string, Checkpoint>()
    for (const { entry } of sides.filter(isProven)) {
        for (const [pair, checkpoint] of entry!.acceptedPairs) {
            const other = pairs.get(pair)
            if (!other || checkpoint.revision < other.revision) pairs.set(pair, checkpoint)
        }
    }
    return pairs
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

type Decision = Pick<HistoryEntry, 'checkpoint' | 'pending'>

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
    return { checkpoint, pending: sourceChange(merged, text, checkpoint) }
}

// Return undefined to use the change from the first parent, as when the merge wrote new text.
function mergeDecision(
    merged: Merged,
    sides: SideEntry[],
    acceptedPairs: ReadonlyMap<string, Checkpoint>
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
    const proven = sides.filter(isProven)
    const unmarked = proven.filter(holds(TARGET_VALUE_KIND.ACCEPTED))
    const marked = proven.filter(
        (side) => holds(TARGET_VALUE_KIND.PENDING)(side) && side.entry!.pending
    )
    // Break ties the same way whichever side comes first.
    const steady = (candidates: SideEntry[]) =>
        smallest(
            candidates,
            ({ entry }) =>
                `${lineageOf(entry!)?.revision} ${entry!.pending?.revision} ${entry!.checkpoint?.revision}`
        )?.entry
    const markedFor = (provenance: PendingProvenance) =>
        steady(marked.filter((side) => side.entry!.pending!.provenance === provenance))
    const isRequest = ({ entry }: SideEntry) =>
        entry!.pending?.provenance === PENDING_PROVENANCE.EXPLICIT_REQUEST
    const holder = steady(unmarked.filter(isRequest)) ?? steady(unmarked)
    const current = steady(
        unmarked.filter(
            (side) =>
                sameText(side.sourceText, sourceText) &&
                sameText(side.entry!.checkpoint?.sourceText, sourceText) &&
                sameText(side.entry!.checkpoint?.targetText, text)
        )
    )
    const accepted = current?.checkpoint ?? acceptedPairs.get(pairKey(sourceText, text))
    // An earlier merge can drop the marker of a request nobody has answered.
    const request = steady([...marked, ...unmarked].filter(isRequest))

    if (value.kind === TARGET_VALUE_KIND.ACCEPTED) {
        if (current) return { checkpoint: current.checkpoint, pending: null }
        // No side has this text unmarked, so the merge itself removed the marker, as a Keep does.
        if (marked.length > 0 && !sides.some(holds(TARGET_VALUE_KIND.ACCEPTED))) {
            const checkpoint = accepted ?? checkpointOf(sourceText, text, merged.revision)
            return { checkpoint, pending: null }
        }
        // English returning to accepted wording ends a Review, but not one somebody asked for.
        if (accepted && !request) return { checkpoint: accepted, pending: null }
        // The request wins over an earlier acceptance of this pair. Keep only what a side has
        // accepted for its own English, or an older checkpoint could hide the request.
        if (accepted && request) {
            const kept = steady(
                unmarked.filter((side) =>
                    sameText(side.entry!.checkpoint?.sourceText, side.sourceText)
                )
            )
            return { checkpoint: kept?.checkpoint ?? null, pending: request.pending }
        }
        if (!holder) return unreplayedDecision(merged, sides, text)
        const { checkpoint } = holder
        return { checkpoint, pending: holder.pending ?? sourceChange(merged, text, checkpoint) }
    }

    if (request) return { checkpoint: request.checkpoint, pending: request.pending }
    for (const provenance of PROVENANCE_RANK) {
        const entry = markedFor(provenance)
        if (entry) return { checkpoint: entry.checkpoint, pending: entry.pending }
    }
    // Adding a marker to text accepted for this English asks for another review.
    if (holder && accepted) {
        const pending = {
            ...sourceChange(merged, text, accepted),
            provenance: PENDING_PROVENANCE.EXPLICIT_REQUEST,
        }
        return { checkpoint: accepted, pending }
    }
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
    // A side without a marker only owes one for the text this replaces.
    const provenances = proven
        .filter(({ value: { kind } }) => kind === TARGET_VALUE_KIND.PENDING)
        .map((side) => side.entry!.pending?.provenance)
    const pending = {
        ...sourceChange(merged, text, lineageOf(donor)),
        provenance:
            PROVENANCE_RANK.find((provenance) => provenances.includes(provenance)) ??
            PENDING_PROVENANCE.MANUAL_EDIT,
    }
    return { checkpoint: donor.checkpoint, pending }
}

function sideEntries(sides: readonly MergeSide[], locale: string, key: string): SideEntry[] {
    return sides.map(({ snapshot, state }) => {
        const value = targetAt(snapshot, locale, key)
        const sourceText = snapshot.source.get(key)
        let entry = state?.entries.get(entryId(locale, key))
        // English may have changed and returned since, leaving a Review that no longer applies.
        if (
            entry?.pending &&
            value.kind === TARGET_VALUE_KIND.ACCEPTED &&
            sameText(entry.checkpoint?.sourceText, sourceText)
        ) {
            entry = { ...entry, pending: null }
        }
        return { value, sourceText, entry, revision: snapshot.revision }
    })
}

// Removing the marker from any of these texts would still leave it in Review. The merge
// can take the unmarked text from a side that has it for different English.
export function textsLeftInReview(
    { sides }: Merging,
    next: HistorySnapshot,
    locale: string,
    key: string
): string[] {
    const known = sideEntries(sides, locale, key)
    const acceptedPairs = poolAcceptedPairs(known)
    const { revision } = next
    const sourceText = next.source.get(key)
    return known.flatMap(({ value }, index) => {
        if (value.kind !== TARGET_VALUE_KIND.ACCEPTED) return []
        const decision = mergeDecision({ value, sourceText, revision }, known, acceptedPairs)
        const review = decision ? decision.pending !== null : index === 0
        return review ? [value.targetText] : []
    })
}

function sameValue(a: TargetValue, b: TargetValue) {
    const textOf = (value: TargetValue) =>
        'targetText' in value ? value.targetText : 'sourceText' in value ? value.sourceText : ''
    return a.kind === b.kind && textOf(a) === textOf(b)
}

function sameEntry(a: HistoryEntry, b: HistoryEntry | undefined) {
    return (
        b !== undefined &&
        a.checkpoint === b.checkpoint &&
        a.lastProvenCheckpoint === b.lastProvenCheckpoint &&
        a.pending === b.pending &&
        a.gapIds.size === 0 &&
        b.gapIds.size === 0 &&
        a.acceptedPairs.size === b.acceptedPairs.size &&
        [...a.acceptedPairs].every(([pair, checkpoint]) => b.acceptedPairs.get(pair) === checkpoint)
    )
}

// Apply the merge to the first side's state and return its events. Reconcile only entries
// changed since the sides split or touched by the merge itself.
export function applyMerge(
    state: HistoryState,
    sides: readonly MergeSide[],
    next: HistorySnapshot,
    changed: ChangedEntries
): HistoryEvent[] {
    const { revision } = next
    const first = sides[0]!.snapshot
    const transition = analyzeTransition(first, next, revision)
    const candidates = new Map<string, { locale: string; key: string }>()
    const add = (locale: string, key: string) =>
        candidates.set(entryId(locale, key), { locale, key })
    for (const id of changed.keys()) {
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
        entries: sides.map((side) => side.state?.entries.get(id)),
    }))
    applyEvidenceGaps(state, first, next)
    const events = applyEvents(state, transition)

    const unreadable = new Set(next.gaps.map((gap) => gap.locale))
    const reviewed = new Set<string>()
    const copied = new Set<string>()
    for (const { id, locale, key, sides: known, entries } of before) {
        const own = state.entries.get(id)
        const acceptedPairs = poolAcceptedPairs(known)
        const merged = {
            value: targetAt(next, locale, key),
            sourceText: next.source.get(key),
            revision,
        }
        const readable = !unreadable.has(locale) && !unreadable.has('en')
        const decision = readable ? mergeDecision(merged, known, acceptedPairs) : undefined
        if (!decision) {
            if (!own || own.gapIds.size > 0) continue
            for (const [pair, checkpoint] of own.acceptedPairs) {
                if (!acceptedPairs.has(pair)) acceptedPairs.set(pair, checkpoint)
            }
            putEntry(state, { ...own, acceptedPairs })
            continue
        }
        const { checkpoint, pending } = decision
        if (checkpoint) {
            const pair = pairKey(checkpoint.sourceText, checkpoint.targetText)
            if (!acceptedPairs.has(pair)) acceptedPairs.set(pair, checkpoint)
        }
        if (pending && merged.value.kind === TARGET_VALUE_KIND.ACCEPTED) {
            reviewed.add(id)
        }
        const lastProven = known.map((side) => side.entry?.lastProvenCheckpoint).find(Boolean)
        const entry = putEntry(state, {
            locale,
            key,
            checkpoint,
            lastProvenCheckpoint: checkpoint ?? lastProven ?? null,
            pending,
            acceptedPairs,
            gapIds: new Set(),
            owner: state.owner,
        })
        const by = changed.get(id)
        const isCopy = known.every(
            (side, index) =>
                (by !== undefined && (by & sideBit(index)) === 0n) ||
                (side.sourceText === merged.sourceText &&
                    sameValue(side.value, merged.value) &&
                    sameEntry(entry, entries[index]))
        )
        if (isCopy) copied.add(id)
    }
    // Leave out entries that match every side that changed them. Their own commits already
    // list them, and later merges would otherwise go through all of them again.
    if (state.changed) state.changed = state.changed.filter((id) => !copied.has(id))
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
