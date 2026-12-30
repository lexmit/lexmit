import { LayeredMap } from './layered-map.mts'
import { TARGET_VALUE_KIND, type TargetValue } from './runtime.mts'

// Pure reconstruction: two semantic snapshots in, workflow events out, then events folded
// into accepted-checkpoint state. Nothing here touches Git, the filesystem, or the clock,
// so every transition rule in the design can be tested directly.

export const HISTORY_EVENT = Object.freeze({
    SOURCE_ADDED: 'source-added',
    SOURCE_CHANGED: 'source-changed',
    SOURCE_REMOVED: 'source-removed',
    FIRST_TRANSLATION: 'first-translation',
    ACCEPTED_EDIT: 'accepted-edit',
    KEEP: 'keep',
    EDIT_FROM_PENDING: 'edit-from-pending',
    SOURCE_TRIGGERED_PENDING: 'source-triggered-pending',
    EXPLICIT_REVIEW_REQUESTED: 'explicit-review-requested',
    REVIEW_MARKER_MATERIALIZED: 'review-marker-materialized',
    PENDING_EDIT: 'pending-edit',
    PENDING_CREATED: 'pending-created',
    SOURCE_RETURN_CLEARED: 'source-return-cleared',
    SCAFFOLD_CREATED: 'scaffold-created',
    SCAFFOLD_REFRESHED: 'scaffold-refreshed',
    TRANSLATION_WITHDRAWN: 'translation-withdrawn',
    TARGET_REMOVED: 'target-removed',
} as const)

export const PENDING_PROVENANCE = Object.freeze({
    SOURCE_CHANGE: 'source-triggered',
    EXPLICIT_REQUEST: 'explicit-review-requested',
    MANUAL_EDIT: 'manual-pending-edit',
    BASELINE: 'baseline',
    ORPHAN: 'orphan',
} as const)

type EvidenceLocation = { id: string; locale: string; revision: string; message: string }
export type EvidenceGap = EvidenceLocation &
    (
        | { kind: 'invalid-json' | 'invalid-utf8'; path: string; blob: string; cause: unknown }
        | { kind: 'missing-source'; path?: never; blob?: never; cause?: never }
    )
export type HistorySnapshot = {
    revision: string
    source: Map<string, string>
    locales: Map<string, { targets: Map<string, TargetValue> }>
    gaps: EvidenceGap[]
    // Matching Git blob ids let replay skip comparing the keys in an unchanged file.
    blobs?: Map<string, string>
    // Only working-tree and index snapshots keep bundles. Flat maps lose nesting and key order.
    // verify --synchronized compares the parsed bundles with the plan built from English.
    bundles?: Map<string, unknown>
}
export type Checkpoint = {
    sourceText: string | undefined
    targetText: string
    rawSourceText: string | undefined
    rawTargetText: string
    revision: string
}
export type PendingProvenance = (typeof PENDING_PROVENANCE)[keyof typeof PENDING_PROVENANCE]
type Pending = {
    provenance: PendingProvenance
    revision: string
    sourceText: string | undefined
    targetText: string | undefined
    lineageCheckpoint: Checkpoint | null
}
export type HistoryEntry = {
    locale: string
    key: string
    checkpoint: Checkpoint | null
    lastProvenCheckpoint: Checkpoint | null
    pending: Pending | null
    acceptedPairs: Map<string, Checkpoint>
    gapIds: Set<string>
    // Only the state holding this owner may change the entry. Others copy it first.
    owner: object
}
export type HistoryState = {
    entries: LayeredMap<HistoryEntry>
    locales: Set<string>
    owner: object
    // Ids of entries written in this commit. Only histories with merges need them.
    changed: string[] | undefined
}
type SourceEvent = {
    kind: 'source-added' | 'source-changed' | 'source-removed'
    locale?: never
    key: string
    revision: string
    sourceText: string
    previousSourceText?: string
}
type TargetEventBase = {
    locale: string
    key: string
    revision: string
    sourceText: string | undefined
    previousSourceText: string | undefined
    sourceChanged: boolean
    previousKind: TargetValue['kind']
}
export type TargetEvent = TargetEventBase &
    (
        | {
              kind:
                  | 'first-translation'
                  | 'accepted-edit'
                  | 'keep'
                  | 'edit-from-pending'
                  | 'source-triggered-pending'
                  | 'explicit-review-requested'
                  | 'review-marker-materialized'
                  | 'pending-edit'
                  | 'pending-created'
                  | 'source-return-cleared'
              targetText: string
              canonicalChanged?: boolean
              scaffoldText?: never
          }
        | {
              kind: 'scaffold-created' | 'scaffold-refreshed'
              scaffoldText: string
              targetText?: never
              canonicalChanged?: never
          }
        | {
              kind: 'translation-withdrawn' | 'target-removed'
              scaffoldText?: string
              targetText?: never
              canonicalChanged?: never
          }
    )
export type HistoryEvent = SourceEvent | TargetEvent

// Locale ids and dotted keys never contain a control character, so this cannot collide
// with either half of a composed identity.
const KEY_SEPARATOR = '\u0000'

export function entryId(locale: string, key: string) {
    return `${locale}${KEY_SEPARATOR}${key}`
}

export const ACCEPTING_EVENTS = new Set<HistoryEvent['kind']>([
    HISTORY_EVENT.FIRST_TRANSLATION,
    HISTORY_EVENT.ACCEPTED_EDIT,
    HISTORY_EVENT.KEEP,
    HISTORY_EVENT.EDIT_FROM_PENDING,
])

const PENDING_EVENTS = new Set<HistoryEvent['kind']>([
    HISTORY_EVENT.SOURCE_TRIGGERED_PENDING,
    HISTORY_EVENT.EXPLICIT_REVIEW_REQUESTED,
    HISTORY_EVENT.PENDING_CREATED,
])

export function normalize(text: string): string
export function normalize(text: undefined): undefined
export function normalize(text: string | undefined): string | undefined
export function normalize(text: string | undefined) {
    return typeof text === 'string' ? text.normalize('NFC') : text
}

export function pairKey(sourceText: string | undefined, targetText: string | undefined) {
    return `${normalize(sourceText)}${KEY_SEPARATOR}${normalize(targetText)}`
}

function canonicalTargetText(value: TargetValue | undefined) {
    if (!value) return undefined
    if (value.kind === TARGET_VALUE_KIND.ACCEPTED) return value.targetText
    if (value.kind === TARGET_VALUE_KIND.PENDING) return value.targetText
    return undefined
}

export function sameText(left: string | undefined, right: string | undefined) {
    if (left === undefined || right === undefined) return false
    return left === right || normalize(left) === normalize(right)
}

function localeKeys(snapshot: HistorySnapshot, localeId: string) {
    const locale = snapshot.locales.get(localeId)
    return locale ? locale.targets.keys() : [].values()
}

export function targetAt(snapshot: HistorySnapshot, localeId: string, key: string): TargetValue {
    const locale = snapshot.locales.get(localeId)
    if (!locale) return { kind: TARGET_VALUE_KIND.ABSENT }
    return locale.targets.get(key) ?? { kind: TARGET_VALUE_KIND.ABSENT }
}

function classifyAcceptedResult(previous: TargetValue, canonicalNext: string) {
    if (previous.kind === TARGET_VALUE_KIND.ACCEPTED) {
        // An ordinary target that did not change is not an event, even when the source did.
        // Treating it as an implicit Keep would silently accept text nobody reviewed.
        if (sameText(previous.targetText, canonicalNext)) return undefined
        return HISTORY_EVENT.ACCEPTED_EDIT
    }
    if (previous.kind === TARGET_VALUE_KIND.PENDING) {
        return sameText(previous.targetText, canonicalNext)
            ? HISTORY_EVENT.KEEP
            : HISTORY_EVENT.EDIT_FROM_PENDING
    }
    return HISTORY_EVENT.FIRST_TRANSLATION
}

// An accepted-to-pending transition is classified from the same tree transition. A source
// change creates source-triggered pending. With an unchanged source, unchanged canonical
// text requests review and changed canonical text remains a non-accepting pending edit.
function classifyPendingResult(
    previous: TargetValue,
    sourceChanged: boolean,
    canonicalChanged: boolean
) {
    if (previous.kind === TARGET_VALUE_KIND.PENDING) return HISTORY_EVENT.PENDING_EDIT
    if (previous.kind !== TARGET_VALUE_KIND.ACCEPTED) return HISTORY_EVENT.PENDING_CREATED
    if (sourceChanged) return HISTORY_EVENT.SOURCE_TRIGGERED_PENDING
    if (!canonicalChanged) return HISTORY_EVENT.EXPLICIT_REVIEW_REQUESTED
    return HISTORY_EVENT.PENDING_EDIT
}

function classifyScaffoldResult(
    previous: TargetValue,
    nextValue: Extract<TargetValue, { kind: 'untranslated-scaffold' }>
) {
    if (
        previous.kind === TARGET_VALUE_KIND.ACCEPTED ||
        previous.kind === TARGET_VALUE_KIND.PENDING
    ) {
        return HISTORY_EVENT.TRANSLATION_WITHDRAWN
    }
    if (previous.kind === TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD) {
        return sameText(previous.sourceText, nextValue.sourceText)
            ? undefined
            : HISTORY_EVENT.SCAFFOLD_REFRESHED
    }
    return HISTORY_EVENT.SCAFFOLD_CREATED
}

function classifyAbsentResult(previous: TargetValue) {
    if (
        previous.kind === TARGET_VALUE_KIND.ACCEPTED ||
        previous.kind === TARGET_VALUE_KIND.PENDING
    ) {
        return HISTORY_EVENT.TRANSLATION_WITHDRAWN
    }
    if (previous.kind === TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD) {
        return HISTORY_EVENT.TARGET_REMOVED
    }
    return undefined
}

function sourceEvents(
    previous: HistorySnapshot,
    next: HistorySnapshot,
    revision: string
): SourceEvent[] {
    const events: SourceEvent[] = []
    if (
        previous.gaps.some((gap) => gap.locale === 'en') ||
        next.gaps.some((gap) => gap.locale === 'en') ||
        sameFile(previous, next, 'en')
    )
        return events
    const keys = new Set([...previous.source.keys(), ...next.source.keys()])
    for (const key of keys) {
        const before = previous.source.get(key)
        const after = next.source.get(key)
        if (before === undefined && after === undefined) continue
        if (before === undefined) {
            events.push({ kind: HISTORY_EVENT.SOURCE_ADDED, key, revision, sourceText: after! })
            continue
        }
        if (after === undefined) {
            events.push({ kind: HISTORY_EVENT.SOURCE_REMOVED, key, revision, sourceText: before })
            continue
        }
        if (sameText(before, after)) continue
        events.push({
            kind: HISTORY_EVENT.SOURCE_CHANGED,
            key,
            revision,
            previousSourceText: before,
            sourceText: after,
        })
    }
    return events.sort(byKeyOrder)
}

function byKeyOrder(left: { key: string }, right: { key: string }) {
    return left.key < right.key ? -1 : left.key > right.key ? 1 : 0
}

function sameFile(previous: HistorySnapshot, next: HistorySnapshot, localeId: string) {
    const blob = previous.blobs?.get(localeId)
    return blob !== undefined && blob === next.blobs?.get(localeId)
}

function targetEvent(
    previous: HistorySnapshot,
    next: HistorySnapshot,
    localeId: string,
    key: string,
    revision: string
): TargetEvent | undefined {
    const before = targetAt(previous, localeId, key)
    const after = targetAt(next, localeId, key)
    const previousSource = previous.source.get(key)
    const nextSource = next.source.get(key)
    const sourceChanged =
        previousSource !== undefined && nextSource !== undefined
            ? !sameText(previousSource, nextSource)
            : previousSource !== nextSource

    const base = {
        locale: localeId,
        key,
        revision,
        sourceText: nextSource,
        previousSourceText: previousSource,
        sourceChanged,
        previousKind: before.kind,
    }

    if (after.kind === TARGET_VALUE_KIND.ACCEPTED) {
        const kind = classifyAcceptedResult(before, after.targetText)
        if (!kind) return undefined
        return { ...base, kind, targetText: after.targetText }
    }

    if (after.kind === TARGET_VALUE_KIND.PENDING) {
        const canonicalChanged = !sameText(canonicalTargetText(before), after.targetText)
        const kind = classifyPendingResult(before, sourceChanged, canonicalChanged)
        if (kind === HISTORY_EVENT.PENDING_EDIT && !canonicalChanged) return undefined
        return { ...base, kind, targetText: after.targetText, canonicalChanged }
    }

    if (after.kind === TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD) {
        const kind = classifyScaffoldResult(before, after)
        if (!kind) return undefined
        return { ...base, kind, scaffoldText: after.sourceText }
    }

    const kind = classifyAbsentResult(before)
    if (!kind) return undefined
    return { ...base, kind }
}

export function analyzeTransition(
    previous: HistorySnapshot,
    next: HistorySnapshot,
    revision: string
): HistoryEvent[] {
    const events: HistoryEvent[] = sourceEvents(previous, next, revision)
    const locales = new Set([...previous.locales.keys(), ...next.locales.keys()])
    for (const localeId of [...locales].sort()) {
        if (sameFile(previous, next, localeId)) continue
        if (previous.gaps.some((gap) => gap.locale === localeId)) continue
        if (next.gaps.some((gap) => gap.locale === 'en' || gap.locale === localeId)) continue
        const keys = new Set([...localeKeys(previous, localeId), ...localeKeys(next, localeId)])
        const found: TargetEvent[] = []
        for (const key of keys) {
            const event = targetEvent(previous, next, localeId, key, revision)
            if (event) found.push(event)
        }
        for (const event of found.sort(byKeyOrder)) events.push(event)
    }
    return events
}

export function createHistoryState({ merges = false } = {}): HistoryState {
    return {
        entries: new LayeredMap(),
        locales: new Set(),
        owner: {},
        changed: merges ? [] : undefined,
    }
}

// Both states need new owners so neither can change an entry the other still reads.
export function forkHistoryState(state: HistoryState): HistoryState {
    state.owner = {}
    return {
        entries: state.entries.fork(),
        locales: new Set(state.locales),
        owner: {},
        changed: state.changed ? [] : undefined,
    }
}

export function putEntry(state: HistoryState, entry: HistoryEntry) {
    const id = entryId(entry.locale, entry.key)
    entry.owner = state.owner
    state.entries.set(id, entry)
    state.locales.add(entry.locale)
    state.changed?.push(id)
    return entry
}

function entryFor(state: HistoryState, localeId: string, key: string): HistoryEntry {
    const id = entryId(localeId, key)
    const entry = state.entries.get(id)
    if (!entry) {
        return putEntry(state, {
            locale: localeId,
            key,
            checkpoint: null,
            lastProvenCheckpoint: null,
            pending: null,
            acceptedPairs: new Map(),
            gapIds: new Set(),
            owner: state.owner,
        })
    }
    if (entry.owner === state.owner) {
        state.changed?.push(id)
        return entry
    }
    return putEntry(state, {
        ...entry,
        acceptedPairs: new Map(entry.acceptedPairs),
        gapIds: new Set(entry.gapIds),
    })
}

export function checkpointOf(
    sourceText: string | undefined,
    targetText: string,
    revision: string
): Checkpoint {
    return {
        sourceText: normalize(sourceText),
        targetText: normalize(targetText),
        rawSourceText: sourceText,
        rawTargetText: targetText,
        revision,
    }
}

// A withdrawal clears the active checkpoint but never the pair index: a later source return
// still has to be able to ask whether this exact pair was ever accepted.
function recordAcceptance(
    entry: HistoryEntry,
    event: { sourceText: string | undefined; targetText: string; revision: string }
) {
    const checkpoint = checkpointOf(event.sourceText, event.targetText, event.revision)
    entry.checkpoint = checkpoint
    entry.lastProvenCheckpoint = checkpoint
    entry.gapIds.clear()
    entry.pending = null
    const id = pairKey(event.sourceText, event.targetText)
    if (!entry.acceptedPairs.has(id)) entry.acceptedPairs.set(id, checkpoint)
}

function acceptedPairCheckpoint(
    entry: HistoryEntry,
    sourceText: string | undefined,
    targetText: string | undefined
) {
    return entry.acceptedPairs.get(pairKey(sourceText, targetText))
}

function recordPending(
    entry: HistoryEntry,
    event: { revision: string; sourceText: string | undefined; targetText?: string },
    provenance: PendingProvenance
) {
    const lineageCheckpoint = entry.pending?.lineageCheckpoint ?? entry.checkpoint
    entry.pending = {
        provenance,
        revision: event.revision,
        sourceText: event.sourceText,
        targetText: event.targetText,
        lineageCheckpoint,
    }
}

// English moving away from what a translation was accepted against is what creates review
// debt. Recording it when the source changes, rather than when a marker is finally written,
// is what lets a later mechanical marker be recognized as materializing this debt instead of
// being mistaken for somebody asking for review.
function recordSourceTriggeredDebt(state: HistoryState, event: SourceEvent) {
    for (const localeId of state.locales) {
        const id = entryId(localeId, event.key)
        const known = state.entries.get(id)
        // A merge has to look at this key again even if its entry stays the same.
        if (known) state.changed?.push(id)
        if (event.kind === HISTORY_EVENT.SOURCE_REMOVED || !known?.checkpoint) continue
        if (sameText(known.checkpoint.sourceText, event.sourceText)) continue
        // A Keep for newer English doesn't undo this text's acceptance for the older wording.
        const returned =
            known.gapIds.size === 0 &&
            acceptedPairCheckpoint(known, event.sourceText, known.checkpoint.targetText)
        if (returned) {
            entryFor(state, localeId, event.key).checkpoint = returned
            continue
        }
        // Restored English that matches nothing accepted adds no debt of its own.
        if (known.pending || event.kind === HISTORY_EVENT.SOURCE_ADDED) continue
        recordPending(
            entryFor(state, localeId, event.key),
            {
                revision: event.revision,
                sourceText: event.sourceText,
                targetText: known.checkpoint.targetText,
            },
            PENDING_PROVENANCE.SOURCE_CHANGE
        )
    }
}

// The bot writes '? existing target' onto a translation whose English already moved. The
// payload is unchanged and no new decision was made, so this must not be read as a human
// review request: that would give the marker its own provenance and block the source-return
// clearing the entry is still entitled to.
function isMarkerMaterialization(
    entry: HistoryEntry,
    event: TargetEvent
): event is TargetEvent & { kind: 'explicit-review-requested' } {
    if (entry.gapIds.size > 0) return false
    if (event.kind !== HISTORY_EVENT.EXPLICIT_REVIEW_REQUESTED) return false
    if (!entry.checkpoint) return false
    if (sameText(entry.checkpoint.sourceText, event.sourceText)) return false
    return sameText(entry.checkpoint.targetText, event.targetText)
}

export function applyEvents(state: HistoryState, events: HistoryEvent[]): HistoryEvent[] {
    const applied: HistoryEvent[] = []
    for (const originalEvent of events) {
        if (originalEvent.locale === undefined) {
            recordSourceTriggeredDebt(state, originalEvent)
            applied.push(originalEvent)
            continue
        }
        let event = originalEvent
        const entry = entryFor(state, event.locale, event.key)

        // English may have changed and returned since, leaving a Review that no longer applies.
        if (
            event.previousKind === TARGET_VALUE_KIND.ACCEPTED &&
            sameText(entry.checkpoint?.sourceText, event.previousSourceText)
        ) {
            entry.pending = null
        }

        if (isMarkerMaterialization(entry, event)) {
            if (!entry.pending) recordPending(entry, event, PENDING_PROVENANCE.SOURCE_CHANGE)
            applied.push({ ...event, kind: HISTORY_EVENT.REVIEW_MARKER_MATERIALIZED })
            continue
        }

        const sourceReturnCheckpoint =
            event.kind === HISTORY_EVENT.KEEP &&
            entry.gapIds.size === 0 &&
            entry.pending?.provenance === PENDING_PROVENANCE.SOURCE_CHANGE
                ? acceptedPairCheckpoint(entry, event.sourceText, event.targetText)
                : undefined
        if (sourceReturnCheckpoint && event.kind === HISTORY_EVENT.KEEP) {
            event = { ...event, kind: HISTORY_EVENT.SOURCE_RETURN_CLEARED }
            entry.checkpoint = sourceReturnCheckpoint
            entry.pending = null
            applied.push(event)
            continue
        }

        if (ACCEPTING_EVENTS.has(event.kind)) {
            recordAcceptance(entry, { ...event, targetText: event.targetText! })
            applied.push(event)
            continue
        }
        if (PENDING_EVENTS.has(event.kind)) {
            if (event.kind === HISTORY_EVENT.SOURCE_TRIGGERED_PENDING) {
                // A merge can drop the marker of a request nobody has answered.
                const requested =
                    !event.canonicalChanged &&
                    entry.pending?.provenance === PENDING_PROVENANCE.EXPLICIT_REQUEST
                recordPending(
                    entry,
                    event,
                    requested
                        ? PENDING_PROVENANCE.EXPLICIT_REQUEST
                        : PENDING_PROVENANCE.SOURCE_CHANGE
                )
            } else if (event.kind === HISTORY_EVENT.EXPLICIT_REVIEW_REQUESTED) {
                recordPending(entry, event, PENDING_PROVENANCE.EXPLICIT_REQUEST)
            } else {
                recordPending(entry, event, PENDING_PROVENANCE.ORPHAN)
            }
            applied.push(event)
            continue
        }
        if (event.kind === HISTORY_EVENT.PENDING_EDIT) {
            // The marker keeps whatever asked for it. Only the canonical text moves, so a
            // later source return is judged against the text that is actually stored now.
            const provenance =
                entry.pending?.provenance ??
                (entry.checkpoint ? PENDING_PROVENANCE.MANUAL_EDIT : PENDING_PROVENANCE.ORPHAN)
            recordPending(entry, event, provenance)
            applied.push(event)
            continue
        }
        if (
            event.kind === HISTORY_EVENT.TRANSLATION_WITHDRAWN ||
            event.kind === HISTORY_EVENT.TARGET_REMOVED
        ) {
            entry.checkpoint = null
            entry.pending = null
            entry.gapIds.clear()
        }
        applied.push(event)
    }
    return applied
}

export function applyBaseline(state: HistoryState, snapshot: HistorySnapshot, revision: string) {
    for (const [localeId, locale] of snapshot.locales) {
        for (const [key, value] of locale.targets) {
            const sourceText = snapshot.source.get(key)
            if (value.kind === TARGET_VALUE_KIND.ACCEPTED && sourceText !== undefined) {
                recordAcceptance(entryFor(state, localeId, key), {
                    sourceText,
                    targetText: value.targetText,
                    revision,
                })
                continue
            }
            if (value.kind !== TARGET_VALUE_KIND.PENDING) continue
            recordPending(
                entryFor(state, localeId, key),
                { revision, sourceText, targetText: value.targetText },
                PENDING_PROVENANCE.BASELINE
            )
        }
    }
    return state
}

export function acceptedPairExists(
    entry: HistoryEntry | undefined,
    sourceText: string | undefined,
    targetText: string | undefined
) {
    if (!entry) return false
    return entry.acceptedPairs.has(pairKey(sourceText, targetText))
}

export function applyEvidenceGaps(
    state: HistoryState,
    previous: HistorySnapshot,
    next: HistorySnapshot
) {
    const gaps = [...previous.gaps, ...next.gaps]
    if (gaps.length === 0) return
    const known = new Map([...state.locales].map((localeId) => [localeId, [] as string[]]))
    for (const entry of state.entries.values()) known.get(entry.locale)!.push(entry.key)
    for (const gap of gaps) {
        const localeIds =
            gap.locale === 'en'
                ? new Set([...previous.locales.keys(), ...next.locales.keys(), ...known.keys()])
                : new Set([gap.locale])
        for (const localeId of localeIds) {
            const keys = new Set([
                ...previous.source.keys(),
                ...next.source.keys(),
                ...localeKeys(previous, localeId),
                ...localeKeys(next, localeId),
                ...(known.get(localeId) ?? []),
            ])
            for (const key of keys) {
                const entry = entryFor(state, localeId, key)
                entry.gapIds.add(gap.id)
                const value = targetAt(next, localeId, key)
                const targetUnavailable = next.gaps.some((item) => item.locale === localeId)
                if (
                    !targetUnavailable &&
                    (value.kind === TARGET_VALUE_KIND.ABSENT ||
                        value.kind === TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD)
                ) {
                    entry.checkpoint = null
                    entry.pending = null
                    entry.gapIds.clear()
                    continue
                }
            }
        }
    }
}
