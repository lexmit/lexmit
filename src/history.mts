import { readdirSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'
import { parseTargetValue, TARGET_VALUE_KIND, type TargetValue } from './runtime.mts'
import { CONFIG_FILE, lexmitConfig, loadConfig } from './config.mts'
import { createGitAdapter, GitBlobDecodeError } from './git.mts'
import { errorMessage } from './io.mts'
import { readUnlinkedFile, withoutBom } from './files.mts'
import { findKeyConflict } from './json-keys.mts'
import {
    acceptedPairExists,
    analyzeTransition,
    entryId,
    applyBaseline,
    applyEvents,
    applyEvidenceGaps,
    createHistoryState,
    forkHistoryState,
    HISTORY_EVENT,
    normalize,
    PENDING_PROVENANCE,
    type HistorySnapshot,
    type HistoryState,
    type HistoryEvent,
    type EvidenceGap,
    type Checkpoint,
    type HistoryEntry,
    type TargetEvent,
} from './history-events.mts'

import { applyMerge, changedSinceSplit, type MergeSide, type Merging } from './history-merge.mts'

type Adapter = ReturnType<typeof createGitAdapter>
export type HistoryGit = Pick<
    Adapter,
    | 'resolveRevision'
    | 'isShallow'
    | 'isAncestor'
    | 'lastAddition'
    | 'hasLegacyGrafts'
    | 'mergeHeads'
    | 'isCutOff'
    | 'localeCommits'
    | 'lastLocaleCommit'
    | 'treeBlobs'
    | 'readBlobs'
    | 'indexBlobs'
> &
    Partial<Pick<Adapter, 'counters' | 'treesAtRevisions' | 'readBlobObservations'>>
export type HistoryOptions = {
    cwd?: string
    baseline?: string
    // Read the config from cwd by default. The staged check supplies the next commit's config.
    config?: { root: string; historyBaseline?: string }
    localeDir?: string
    revision?: string
    localeId?: string
    git?: HistoryGit
    history?: HistoryAnalysis
}
export type HistoryAnalysis = {
    baseline: string
    baselineOrigin?: BaselineOrigin
    revision: string
    revisions: string[]
    snapshot: HistorySnapshot
    state: HistoryState
    events: HistoryEvent[]
    committedEvents: HistoryEvent[]
    prospectiveEvents?: HistoryEvent[]
    prospective?: boolean
    gaps: EvidenceGap[]
    merging?: Merging
    stats: {
        revisions: number
        gitCalls: number | undefined
        blobLoads: number | undefined
        bundleParses: number
    }
}
type BundleObservation =
    { kind: 'parsed'; value: unknown } | { kind: 'invalid-json' | 'invalid-utf8'; cause: unknown }
export type EffectiveState = 'accepted' | 'review' | 'missing'
type SummaryBase = {
    locale: string
    key: string
    state: 'absent' | 'accepted' | 'pending' | 'scaffold'
    gapIds: string[]
    lastProvenCheckpoint: Checkpoint | null
    sourceText: string | undefined
    lineageCheckpoint: Checkpoint | null
    pendingProvenance: NonNullable<HistoryEntry['pending']>['provenance'] | null
    effectiveProvenance: NonNullable<HistoryEntry['pending']>['provenance'] | 'history-gap' | null
    hasAcceptedLineage: boolean
    sourceMatchesCheckpoint: boolean
    acceptedPairSeen: boolean
}
export type EffectiveEntry = SummaryBase &
    (
        | {
              effectiveState: 'accepted'
              checkpoint: Checkpoint & { sourceText: string }
              canonicalTarget: string
          }
        | { effectiveState: 'review'; checkpoint: Checkpoint | null; canonicalTarget: string }
        | { effectiveState: 'missing'; checkpoint: Checkpoint | null; canonicalTarget: undefined }
    )
export type LocaleHistorySummary = {
    id: string
    accepted: number
    pending: number
    effective: Record<EffectiveState, number>
    entries: Map<string, EffectiveEntry>
}
export type HistorySummary = {
    baseline: string
    revision: string
    locales: Map<string, LocaleHistorySummary>
    gaps: EvidenceGap[]
}

const SOURCE_LOCALE = 'en'
const BLOBS_PER_READ = 64
const UTF8_DECODER = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

export const HISTORY_UNAVAILABLE = Object.freeze({
    BASELINE_MISSING: 'baseline-missing',
    BASELINE_NOT_ANCESTOR: 'baseline-not-ancestor',
    HISTORY_INCOMPLETE: 'history-incomplete',
    LEGACY_GRAFTS: 'legacy-grafts',
    REVISION_MISSING: 'revision-missing',
    CONFIG_NOT_COMMITTED: 'config-not-committed',
} as const)

// A baseline is either named in the config or derived from the commit that added the config.
// The adopting commit is the one being staged with the config, before it has an id.
export const BASELINE_ORIGIN = Object.freeze({
    CONFIG: 'config',
    DERIVED: 'derived',
    ADOPTING: 'adopting',
} as const)
export type BaselineOrigin = (typeof BASELINE_ORIGIN)[keyof typeof BASELINE_ORIGIN]
export type ResolvedBaseline = { commit: string; origin: BaselineOrigin }

const DERIVED_BASELINE_HINT =
    `The baseline is the commit that added ${CONFIG_FILE}. ` +
    'Add the config in the same commit as the locale fixes, or set historyBaseline.'

export class I18nHistoryUnavailableError extends Error {
    reason: (typeof HISTORY_UNAVAILABLE)[keyof typeof HISTORY_UNAVAILABLE]
    baseline: string | undefined
    constructor(
        reason: (typeof HISTORY_UNAVAILABLE)[keyof typeof HISTORY_UNAVAILABLE],
        detail: string,
        baseline: string | undefined
    ) {
        // An uncommitted config is not a history problem, so fetching more history cannot help.
        const fetchAdvice =
            reason === HISTORY_UNAVAILABLE.CONFIG_NOT_COMMITTED
                ? ''
                : `Full i18n history${baseline ? ` through ${baseline}` : ''} is required.\n`
        super(
            `${detail}\n` +
                fetchAdvice +
                'This checkout was not modified.\n' +
                (fetchAdvice ? 'Fetch full history or rely on CI.\n' : '') +
                'Use lexmit fill <locale> for history-independent scaffolding.'
        )
        this.name = 'I18nHistoryUnavailableError'
        this.reason = reason
        this.baseline = baseline
    }
}

export class I18nHistoryDataError extends Error {
    constructor(message: string, options?: ErrorOptions) {
        super(message, options)
        this.name = 'I18nHistoryDataError'
    }
}

export class I18nHistoryStateError extends Error {
    revision: string | undefined
    locale: string | undefined
    key: string | undefined
    constructor(
        message: string,
        { revision, locale, key }: { revision?: string; locale?: string; key?: string } = {}
    ) {
        super(message)
        this.name = 'I18nHistoryStateError'
        this.revision = revision
        this.locale = locale
        this.key = key
    }
}

function localeIdFromPath(path: string) {
    return basename(path, '.json')
}

// Git paths use forward slashes. Like inspection, only look at names directly in localeDir.
export function isLocalePath(path: string, localeDir: string, localeId?: string) {
    if (!path.startsWith(`${localeDir}/`)) return false
    const file = path.slice(localeDir.length + 1)
    return (
        !file.includes('/') &&
        file.endsWith('.json') &&
        (localeId === undefined || file === `${SOURCE_LOCALE}.json` || file === `${localeId}.json`)
    )
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function malformedValueType(value: unknown) {
    if (value === null) return 'null'
    if (Array.isArray(value)) return 'array'
    return typeof value
}

function flattenForHistory(
    bundle: unknown,
    label: string,
    prefix = '',
    flat: Record<string, string> = Object.create(null) as Record<string, string>
): Record<string, string> {
    if (!isPlainObject(bundle)) {
        throw new I18nHistoryDataError(`${label} must contain a JSON object`)
    }

    for (const [key, value] of Object.entries(bundle)) {
        const path = prefix ? `${prefix}.${key}` : key
        if (typeof value === 'string') {
            flat[path] = value
            continue
        }
        if (isPlainObject(value)) {
            flattenForHistory(value, label, path, flat)
            continue
        }
        throw new I18nHistoryDataError(
            `${label} key '${path}' has unsupported ${malformedValueType(value)} content`
        )
    }
    return flat
}

function parseTargets(flat: Record<string, string>, label: string) {
    const targets = new Map<string, TargetValue>()
    for (const [key, raw] of Object.entries(flat)) {
        try {
            targets.set(key, parseTargetValue(raw))
        } catch (error) {
            throw new I18nHistoryDataError(
                `Malformed target ${label} key '${key}': ${errorMessage(error)}`,
                { cause: error }
            )
        }
    }
    return targets
}

function createBundleCache(counters: { bundleParses: number }) {
    const syntax = new Map<string, BundleObservation>()
    const flats = new Map<string, Record<string, string>>()
    const sources = new Map<string, Map<string, string>>()
    const targets = new Map<string, Map<string, TargetValue>>()
    return {
        parse(id: string, text: string | GitBlobDecodeError): BundleObservation {
            if (syntax.has(id)) return syntax.get(id)!
            if (text instanceof GitBlobDecodeError) {
                const result: BundleObservation = { kind: 'invalid-utf8', cause: text }
                syntax.set(id, result)
                return result
            }
            let result: BundleObservation
            try {
                result = { kind: 'parsed', value: JSON.parse(text) }
            } catch (error) {
                result = { kind: 'invalid-json', cause: error }
            }
            counters.bundleParses += 1
            syntax.set(id, result)
            return result
        },
        flat(id: string, bundle: unknown, label: string) {
            if (!flats.has(id)) flats.set(id, flattenForHistory(bundle, label))
            return flats.get(id)!
        },
        source(id: string, flat: Record<string, string>) {
            if (!sources.has(id)) sources.set(id, new Map(Object.entries(flat)))
            return sources.get(id)!
        },
        targets(id: string, flat: Record<string, string>, label: string) {
            if (!targets.has(id)) targets.set(id, parseTargets(flat, label))
            return targets.get(id)!
        },
        keepOnly(ids: ReadonlySet<string>) {
            for (const known of [syntax, flats, sources, targets]) {
                for (const id of known.keys()) if (!ids.has(id)) known.delete(id)
            }
        },
    }
}

// Only working-tree and index snapshots enable checkKeys. With it on, buildSnapshot throws on
// duplicate or colliding keys. History replay leaves it off so a commit with a key conflict
// still replays and a later commit can fix it.
function buildSnapshot(
    revision: string,
    blobPaths: Map<string, string>,
    contents: ReadonlyMap<string, string | GitBlobDecodeError>,
    cache: ReturnType<typeof createBundleCache>,
    { checkKeys = false, fromGit = true } = {}
): HistorySnapshot {
    const snapshot: HistorySnapshot = {
        revision,
        source: new Map(),
        locales: new Map(),
        gaps: [],
        ...(fromGit ? { blobs: new Map() } : {}),
        ...(checkKeys ? { bundles: new Map() } : {}),
    }
    let sourceSeen = false
    for (const [path, id] of blobPaths) {
        const localeId = localeIdFromPath(path)
        if (localeId === SOURCE_LOCALE) sourceSeen = true
        let text = contents.get(id)
        if (text === undefined) throw new Error('Missing blob ' + id + ' for ' + path)
        if (!checkKeys && typeof text === 'string') text = withoutBom(text)
        const parsed = cache.parse(id, text)
        if (parsed.kind !== 'parsed') {
            snapshot.gaps.push({
                id: revision + ':' + path + ':' + id,
                locale: localeId,
                revision,
                path,
                blob: id,
                kind: parsed.kind,
                message:
                    'Failed to parse ' +
                    localeId +
                    '.json@' +
                    revision +
                    ' during i18n history analysis',
                cause: parsed.cause,
            })
            continue
        }
        const conflict = checkKeys && typeof text === 'string' ? findKeyConflict(text) : undefined
        if (conflict) throw new I18nHistoryDataError(`${path}: ${conflict.message}`)
        snapshot.bundles?.set(localeId, parsed.value)
        snapshot.blobs?.set(localeId, id)
        const label = localeId + '.json@' + revision
        try {
            const flat = cache.flat(id, parsed.value, label)
            if (localeId === SOURCE_LOCALE) {
                snapshot.source = cache.source(id, flat)
                continue
            }
            snapshot.locales.set(localeId, { targets: cache.targets(id, flat, label) })
        } catch (error) {
            // Replay skips key checks so later commits can fix old duplicates.
            // JSON.parse keeps the last value for each key. On failure here, scan the raw JSON
            // and report any key conflict first, with the original error on the next line.
            if (checkKeys || !(error instanceof I18nHistoryDataError) || typeof text !== 'string') {
                throw error
            }
            const found = findKeyConflict(text)
            if (!found) throw error
            throw new I18nHistoryDataError(`${label}: ${found.message}\n${error.message}`, {
                cause: error,
            })
        }
    }
    if (!sourceSeen)
        snapshot.gaps.push({
            id: revision + ':en:missing',
            locale: 'en',
            revision,
            kind: 'missing-source',
            message: 'English source locale is missing at ' + revision,
        })
    return snapshot
}

function assertReadableSnapshot(snapshot: HistorySnapshot) {
    if (snapshot.gaps.length === 0) return snapshot
    const gap = snapshot.gaps[0]!
    if (gap.cause instanceof GitBlobDecodeError) throw gap.cause
    throw new I18nHistoryDataError(gap.message, { cause: gap.cause })
}

export function snapshotFromBundles(
    revision: string,
    bundles: Map<string, unknown> | Record<string, unknown>
): HistorySnapshot {
    const snapshot: HistorySnapshot = {
        revision,
        source: new Map(),
        locales: new Map(),
        gaps: [],
    }
    const entries = bundles instanceof Map ? bundles.entries() : Object.entries(bundles)
    for (const [localeId, bundle] of entries) {
        const label = `${localeId}.json@${revision}`
        const flat = flattenForHistory(bundle, label)
        if (localeId === SOURCE_LOCALE) {
            for (const [key, value] of Object.entries(flat)) snapshot.source.set(key, value)
            continue
        }
        snapshot.locales.set(localeId, { targets: parseTargets(flat, label) })
    }
    return snapshot
}

function assertSnapshotIntegrity(snapshot: HistorySnapshot) {
    for (const [localeId, locale] of snapshot.locales) {
        for (const [key, value] of locale.targets) {
            if (value.kind !== TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD) continue
            if (value.sourceText === snapshot.source.get(key)) continue
            throw new I18nHistoryStateError(
                `Scaffold '${localeId}' key '${key}' does not match current English at ${snapshot.revision}.`,
                { revision: snapshot.revision, locale: localeId, key }
            )
        }
    }
}

function assertHistoryAvailable(
    git: HistoryGit,
    baseline: string,
    revision: string,
    merging: string[] = []
) {
    const head = git.resolveRevision(revision)
    if (!head) {
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.REVISION_MISSING,
            `Revision ${revision} could not be resolved.`,
            baseline
        )
    }
    const commit = git.resolveRevision(baseline)
    if (!commit) {
        const shallow = git.isShallow()
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.BASELINE_MISSING,
            shallow
                ? `Baseline ${baseline} is absent from this shallow checkout.`
                : `Baseline ${baseline} is not present in this repository.`,
            baseline
        )
    }
    if (commit !== baseline) {
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.BASELINE_MISSING,
            `Baseline ${baseline} is a tag. Use its commit ${commit} instead.`,
            baseline
        )
    }
    if (git.hasLegacyGrafts()) {
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.LEGACY_GRAFTS,
            'Legacy Git grafts are active and cannot be used for authoritative i18n history.',
            baseline
        )
    }

    const shallow = git.isShallow()
    const descends = git.isAncestor(baseline, head)
    if (!descends && !shallow) {
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.BASELINE_NOT_ANCESTOR,
            `Baseline ${baseline} is not an ancestor of ${revision}.`,
            baseline
        )
    }
    if (shallow && (!descends || git.isCutOff(baseline, [head, ...merging]))) {
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.HISTORY_INCOMPLETE,
            `The history between baseline ${baseline} and ${revision} is incomplete.`,
            baseline
        )
    }
    return head
}

const derivedBaselines = new Map<string, string>()

// The cache is keyed by revision name, so a long-running process clears it before each
// request. A rebase or a new commit can move what HEAD names.
export function clearDerivedBaselines() {
    derivedBaselines.clear()
}

// The baseline is where the project adopted lexmit. A commit id written into the config does
// not survive squash or rebase merges, which replace the adopting commit, but the commit that
// added the config is found again after any merge strategy. An explicit id still wins.
// Derivation is cached per process, like the config itself.
export function resolveHistoryBaseline({
    cwd,
    git,
    revision = 'HEAD',
    config = cwd === undefined ? lexmitConfig() : loadConfig(cwd),
}: {
    cwd?: string
    config?: HistoryOptions['config']
    git?: Pick<HistoryGit, 'isShallow' | 'resolveRevision' | 'lastAddition'>
    revision?: string
} = {}): ResolvedBaseline {
    if (config.historyBaseline !== undefined) {
        return { commit: config.historyBaseline, origin: BASELINE_ORIGIN.CONFIG }
    }
    const key = config.root + '\0' + revision
    const cached = derivedBaselines.get(key)
    if (cached) return { commit: cached, origin: BASELINE_ORIGIN.DERIVED }

    const adapter = git ?? createGitAdapter({ cwd })
    // In a shallow clone the oldest fetched commit appears to add every file, so the lookup
    // would silently return the wrong commit.
    if (adapter.isShallow()) {
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.HISTORY_INCOMPLETE,
            'Deriving the baseline needs full history. Fetch with fetch-depth 0, or set historyBaseline.',
            undefined
        )
    }
    const head = adapter.resolveRevision(revision)
    if (!head && revision !== 'HEAD') {
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.REVISION_MISSING,
            `Revision ${revision} could not be resolved.`,
            undefined
        )
    }
    // Git pathspecs are relative to the working directory, which may sit below the config.
    const path = relative(cwd ?? process.cwd(), join(config.root, CONFIG_FILE))
        .split(sep)
        .join('/')
    const commit = head && adapter.lastAddition(path, head)
    if (!commit) {
        throw new I18nHistoryUnavailableError(
            HISTORY_UNAVAILABLE.CONFIG_NOT_COMMITTED,
            `${CONFIG_FILE} is not committed yet, so there is no history to check. ` +
                'Commit it with valid locale files, or set historyBaseline.',
            undefined
        )
    }
    derivedBaselines.set(key, commit)
    return { commit, origin: BASELINE_ORIGIN.DERIVED }
}

// One line naming the commit history starts from, so nobody has to guess which one was used.
// A caller that passed a baseline in already knows it, so nothing is printed.
export function formatHistoryBaseline(commit: string, origin: BaselineOrigin | undefined) {
    if (origin === undefined) return undefined
    if (origin === BASELINE_ORIGIN.ADOPTING) return `Baseline this commit (adds ${CONFIG_FILE})`
    const source = origin === BASELINE_ORIGIN.CONFIG ? 'historyBaseline' : `added ${CONFIG_FILE}`
    return `Baseline ${commit.slice(0, 7)} (${source})`
}

export type BaselineReport = ResolvedBaseline | { error: string }

// Commands that work without history still name the baseline, or say why it is unknown.
export function reportHistoryBaseline(
    options: Parameters<typeof resolveHistoryBaseline>[0]
): BaselineReport {
    try {
        return resolveHistoryBaseline(options)
    } catch (error) {
        return { error: errorMessage(error).split('\n')[0]! }
    }
}

export function describeHistoryBaseline(options: Parameters<typeof resolveHistoryBaseline>[0]) {
    const baseline = reportHistoryBaseline(options)
    if ('error' in baseline) return `Baseline unavailable: ${baseline.error}`
    return formatHistoryBaseline(baseline.commit, baseline.origin)!
}

function resolveOptionBaseline(
    options: HistoryOptions,
    git: HistoryGit
): { commit: string; origin: BaselineOrigin | undefined } {
    if (options.baseline !== undefined) return { commit: options.baseline, origin: undefined }
    const { cwd, revision, config } = options
    return resolveHistoryBaseline({ cwd, git, revision, config })
}

function isLocaleError(error: unknown) {
    return (
        error instanceof I18nHistoryDataError ||
        error instanceof I18nHistoryStateError ||
        error instanceof GitBlobDecodeError
    )
}

// Invalid locale files at a derived baseline mean the config was committed before the fixes.
// The validation error alone does not say why that commit was the one checked.
function explainBaselineErrors(origin: BaselineOrigin | undefined) {
    return function atBaseline<T>(step: () => T): T {
        if (origin !== BASELINE_ORIGIN.DERIVED) return step()
        try {
            return step()
        } catch (error) {
            if (isLocaleError(error)) {
                error.message += `\n${DERIVED_BASELINE_HINT}`
            }
            throw error
        }
    }
}

export function describeHistoryAvailability(options: HistoryOptions = {}) {
    const git = options.git ?? createGitAdapter({ cwd: options.cwd })
    let baseline: string | undefined
    try {
        baseline = resolveOptionBaseline(options, git).commit
        const head = assertHistoryAvailable(git, baseline, options.revision ?? 'HEAD')
        return { available: true, baseline, revision: head }
    } catch (error) {
        if (!(error instanceof I18nHistoryUnavailableError)) throw error
        return { available: false, baseline, reason: error.reason, message: error.message }
    }
}

type LoadedSnapshot = { snapshot: HistorySnapshot } | { error: Error }

// Yield each revision's snapshot or error in order. Cache only the current batch of blobs.
function* loadSnapshots(
    git: HistoryGit,
    revisions: string[],
    localeDir: string,
    cache: ReturnType<typeof createBundleCache>,
    localeId?: string
): Generator<LoadedSnapshot> {
    const trees = git.treesAtRevisions
        ? [...git.treesAtRevisions(revisions, localeDir)]
        : revisions.map((revision): [string, Map<string, string>] => [
              revision,
              git.treeBlobs(revision, localeDir),
          ])
    let contents = new Map<string, string | GitBlobDecodeError>()
    for (let start = 0, end = 0; start < trees.length; start = end) {
        const wanted = new Set<string>()
        while (end < trees.length && wanted.size < BLOBS_PER_READ) {
            const [, paths] = trees[end++]!
            for (const [path, id] of paths) {
                if (isLocalePath(path, localeDir, localeId)) wanted.add(id)
                else paths.delete(path)
            }
        }
        const missing = [...wanted].filter((id) => !contents.has(id))
        const read = git.readBlobObservations?.(missing) ?? git.readBlobs(missing)
        contents = new Map([...contents, ...read].filter(([id]) => wanted.has(id)))
        cache.keepOnly(wanted)
        for (const [revision, paths] of trees.slice(start, end)) {
            let loaded: LoadedSnapshot
            try {
                loaded = { snapshot: buildSnapshot(revision, paths, contents, cache) }
            } catch (error) {
                if (!isLocaleError(error)) throw error
                loaded = { error }
            }
            yield loaded
        }
    }
}

const pendingKeysOf = new WeakMap<Map<string, TargetValue>, string[]>()

function pendingKeys(targets: Map<string, TargetValue>) {
    let keys = pendingKeysOf.get(targets)
    if (!keys) {
        keys = [...targets].flatMap(([key, value]) =>
            value.kind === TARGET_VALUE_KIND.PENDING ? [key] : []
        )
        pendingKeysOf.set(targets, keys)
    }
    return keys
}

function assertPendingLineage(snapshot: HistorySnapshot, state: HistoryState) {
    for (const [localeId, locale] of snapshot.locales) {
        for (const key of pendingKeys(locale.targets)) {
            const entry = state.entries.get(entryId(localeId, key))
            if (entry?.pending?.lineageCheckpoint || (entry && entry.gapIds.size > 0)) continue
            throw new I18nHistoryStateError(
                `Pending '${localeId}' key '${key}' has no accepted lineage at ${snapshot.revision}.`,
                { revision: snapshot.revision, locale: localeId, key }
            )
        }
    }
}

// Drop the state and snapshot after the last reader. A merge in progress still needs its tips.
type ReplayedCommit = {
    parents: number[]
    changed: string[]
    events: HistoryEvent[]
    gaps: EvidenceGap[]
    readers: number
    snapshot?: HistorySnapshot
    state?: HistoryState
    error?: Error
}

type ReplayOptions = {
    baseline: string
    // The revision to replay, followed by the other heads of a merge in progress.
    heads: string[]
    localeDir: string
    localeId: string | undefined
    allowUnreadableHead: boolean
    atBaseline: <T>(step: () => T) => T
}

// Replay locale changes and merges after the baseline, parents first. Each side needs its own
// state or swapping the parents could change which translations count as accepted.
function replayHistory(
    git: HistoryGit,
    cache: ReturnType<typeof createBundleCache>,
    { baseline, heads, localeDir, localeId, allowUnreadableHead, atBaseline }: ReplayOptions
) {
    const listed = git.localeCommits(baseline, heads, localeDir)
    const revisions = [baseline, ...listed.map(({ id }) => id)]
    const positions = new Map(revisions.map((id, position) => [id, position]))
    const tips = heads.map((head) => {
        if (positions.has(head)) return positions.get(head)
        // With one head, every listed commit is in its history, so the last one is the newest.
        if (heads.length === 1) return listed.length
        const last = git.lastLocaleCommit(baseline, head, localeDir)
        if (last) return positions.get(last)
        return git.isAncestor(baseline, head) ? 0 : undefined
    })

    const commits = [[], ...listed.map(({ parents }) => parents)].map(
        (parents): ReplayedCommit => ({
            parents: parents.flatMap((id) => positions.get(id) ?? []),
            changed: [],
            events: [],
            gaps: [],
            readers: 0,
        })
    )
    for (const { parents } of commits) for (const parent of parents) commits[parent]!.readers += 1
    for (const tip of tips) if (tip !== undefined) commits[tip]!.readers += 1

    // A replay error on the first-parent line stops the whole replay.
    const mainLine = new Set<number>()
    for (let at = tips[0]; at !== undefined; at = commits[at]!.parents[0]) mainLine.add(at)

    // A branch that split off before the baseline has no state. Its tip can still supply text.
    const outside = new Map<string, HistorySnapshot | undefined>()
    for (const { parents } of listed) {
        for (const id of parents) if (!positions.has(id)) outside.set(id, undefined)
    }
    heads.forEach((head, index) => tips[index] === undefined && outside.set(head, undefined))

    const loaded = loadSnapshots(
        git,
        [baseline, ...outside.keys(), ...listed.map(({ id }) => id)],
        localeDir,
        cache,
        localeId
    )
    const first = commits[0]!
    atBaseline(() => {
        const result = loaded.next().value as LoadedSnapshot
        if ('error' in result) throw result.error
        const snapshot = assertReadableSnapshot(result.snapshot)
        const merges = heads.length > 1 || listed.some(({ parents }) => parents.length > 1)
        const state = applyBaseline(createHistoryState({ merges }), snapshot, baseline)
        assertPendingLineage(snapshot, state)
        Object.assign(first, { snapshot, state, changed: state.changed ?? [] })
    })
    for (const id of outside.keys()) {
        const result = loaded.next().value as LoadedSnapshot
        if ('snapshot' in result) outside.set(id, result.snapshot)
    }

    function side(position: number | undefined, id: string): MergeSide | undefined {
        const commit = position === undefined ? undefined : commits[position]!
        const snapshot = commit ? commit.snapshot : outside.get(id)
        return snapshot && { snapshot, state: commit?.state }
    }

    for (const [index, { parents }] of listed.entries()) {
        const commit = commits[index + 1]!
        const parent = commits[commit.parents[0]!]!
        const result = loaded.next().value as LoadedSnapshot
        try {
            if ('error' in result) throw result.error
            const next = result.snapshot
            commit.snapshot = next
            if (parent.error) throw parent.error
            if (index + 1 === tips[0] && !allowUnreadableHead) assertReadableSnapshot(next)
            const state = parent.readers === 1 ? parent.state! : forkHistoryState(parent.state!)
            if (state.changed) state.changed = []
            if (parents.length === 1) {
                applyEvidenceGaps(state, parent.snapshot!, next)
                const events = analyzeTransition(parent.snapshot!, next, next.revision)
                commit.events = applyEvents(state, events)
            } else {
                const others = parents.filter((other) => positions.get(other) !== commit.parents[0])
                const joined = others.flatMap((other) => {
                    const position = positions.get(other)
                    const found = side(position, other)
                    return found ? [{ ...found, position: found.state && position }] : []
                })
                commit.events = applyMerge(
                    state,
                    [{ snapshot: parent.snapshot!, state }, ...joined],
                    next,
                    changedSinceSplit(commits, [
                        commit.parents[0],
                        ...joined.map(({ position }) => position),
                    ])
                )
            }
            commit.gaps = next.gaps
            commit.state = state
            commit.changed = state.changed ?? []
            assertPendingLineage(next, state)
        } catch (error) {
            if (mainLine.has(index + 1) || !isLocaleError(error)) throw error
            commit.error = error
            commit.state = undefined
        }
        for (const position of commit.parents) {
            const read = commits[position]!
            read.readers -= 1
            if (read.readers === 0) read.snapshot = read.state = undefined
        }
        if (!mainLine.has(index + 1)) commit.events = commit.gaps = []
    }

    const line = [...mainLine].reverse().map((position) => commits[position]!)
    const head = commits[tips[0]!]!
    const joined = heads.flatMap((id, index) => {
        // Git lists a shared parent only once. Do the same for heads with the same locale tip.
        if (tips[index] !== undefined && tips.indexOf(tips[index]) < index) return []
        const found = side(tips[index], id)
        return found ? [{ ...found, position: found.state && tips[index] }] : []
    })
    const merging = joined.length > 1 && {
        sides: joined,
        changed: changedSinceSplit(
            commits,
            joined.map(({ position }) => position)
        ),
    }
    return {
        revisions,
        snapshot: head.snapshot!,
        state: head.state!,
        events: line.flatMap(({ events }) => events),
        gaps: line.flatMap(({ gaps }) => gaps),
        ...(merging ? { merging } : {}),
    }
}

// The staged check sets allowUnreadableHead so it can check repairs even when a locale file in the
// last commit is unreadable.
export function analyzeCommittedHistory(
    options: HistoryOptions & { allowUnreadableHead?: boolean } = {}
): HistoryAnalysis {
    const localeDir = options.localeDir ?? lexmitConfig().localeDir
    const git = options.git ?? createGitAdapter({ cwd: options.cwd })
    const { commit: baseline, origin } = resolveOptionBaseline(options, git)
    const merging = options.revision === undefined ? git.mergeHeads() : []
    const head = assertHistoryAvailable(git, baseline, options.revision ?? 'HEAD', merging)

    const counters = { bundleParses: 0 }
    // Historical scaffolds can quote superseded English between a source commit and bot repair.
    const replayed = replayHistory(git, createBundleCache(counters), {
        baseline,
        heads: [head, ...merging],
        localeDir,
        localeId: options.localeId,
        allowUnreadableHead: options.allowUnreadableHead ?? false,
        atBaseline: explainBaselineErrors(origin),
    })

    return {
        baseline,
        ...(origin === undefined ? {} : { baselineOrigin: origin }),
        revision: head,
        revisions: replayed.revisions,
        snapshot: { ...replayed.snapshot, revision: head },
        gaps: replayed.gaps,
        state: replayed.state,
        events: replayed.events,
        committedEvents: replayed.events,
        ...(replayed.merging ? { merging: replayed.merging } : {}),
        stats: {
            revisions: replayed.revisions.length,
            gitCalls: git.counters?.gitCalls,
            blobLoads: git.counters?.blobLoads,
            bundleParses: counters.bundleParses,
        },
    }
}

// The adopting commit adds the config, so once committed it is the derived baseline itself.
// Its snapshot is analyzed as a baseline with nothing before it, which leaves no review debt.
export function analyzeAdoptingSnapshot(snapshot: HistorySnapshot): HistoryAnalysis {
    assertReadableSnapshot(snapshot)
    const state = applyBaseline(createHistoryState(), snapshot, snapshot.revision)
    assertPendingLineage(snapshot, state)
    return {
        baseline: snapshot.revision,
        baselineOrigin: BASELINE_ORIGIN.ADOPTING,
        revision: snapshot.revision,
        revisions: [snapshot.revision],
        snapshot,
        gaps: snapshot.gaps,
        state,
        events: [],
        committedEvents: [],
        stats: { revisions: 1, gitCalls: undefined, blobLoads: undefined, bundleParses: 0 },
    }
}

export function workingTreeSnapshot(
    cwd: string,
    localeDir = lexmitConfig().localeDir,
    localeId?: string
) {
    const directory = join(cwd, localeDir)
    const counters = { bundleParses: 0 }
    const cache = createBundleCache(counters)
    const blobPaths = new Map<string, string>()
    const contents = new Map<string, string>()
    for (const file of readdirSync(directory)) {
        const path = `${localeDir}/${file}`
        if (!isLocalePath(path, localeDir, localeId)) continue
        blobPaths.set(path, path)
        const bytes = readUnlinkedFile(join(directory, file))
        try {
            contents.set(path, UTF8_DECODER.decode(bytes))
        } catch (error) {
            throw new I18nHistoryDataError('Invalid UTF-8 locale file at ' + path, { cause: error })
        }
    }
    return assertReadableSnapshot(
        buildSnapshot('working-tree', blobPaths, contents, cache, {
            checkKeys: true,
            fromGit: false,
        })
    )
}

export function stagedSnapshot(
    git: HistoryGit,
    localeDir = lexmitConfig().localeDir,
    localeId?: string
) {
    const localeEntries = git.indexBlobs(localeDir, (path) =>
        isLocalePath(path, localeDir, localeId)
    )
    const counters = { bundleParses: 0 }
    const cache = createBundleCache(counters)
    const contents = git.readBlobs([...new Set(localeEntries.values())])
    return assertReadableSnapshot(
        buildSnapshot('staged', localeEntries, contents, cache, { checkKeys: true })
    )
}

// Committed history through HEAD plus one candidate tree, evaluated as a single further
// transition. Sync and pre-commit both need this so an uncommitted Keep is read as a Keep
// instead of being overwritten with the marker it just removed.
function reduceProspective(
    history: HistoryAnalysis,
    snapshot: HistorySnapshot,
    validateScaffolds: boolean
): HistoryAnalysis {
    if (validateScaffolds) assertSnapshotIntegrity(snapshot)
    const state = forkHistoryState(history.state)
    let prospectiveEvents: HistoryEvent[]
    if (history.merging) {
        const { sides, changed } = history.merging
        prospectiveEvents = applyMerge(state, sides, snapshot, changed)
    } else {
        applyEvidenceGaps(state, history.snapshot, snapshot)
        const transition = analyzeTransition(history.snapshot, snapshot, snapshot.revision)
        prospectiveEvents = applyEvents(state, transition)
    }
    assertPendingLineage(snapshot, state)
    const committedEvents = history.committedEvents ?? history.events
    return {
        ...history,
        snapshot,
        state,
        events: [...committedEvents, ...prospectiveEvents],
        committedEvents,
        prospectiveEvents,
        prospective: true,
    }
}

export function analyzeProspective(history: HistoryAnalysis, snapshot: HistorySnapshot) {
    return reduceProspective(history, snapshot, true)
}

// Sync accepts stale and obsolete scaffolds as repair input. Marker syntax and Pending
// lineage remain strict, and the completed plan is reanalyzed with full validation.
export function analyzeRepairableProspective(history: HistoryAnalysis, snapshot: HistorySnapshot) {
    return reduceProspective(history, snapshot, false)
}

export function analyzeWorkingTree(options: HistoryOptions = {}) {
    const history = options.history ?? analyzeCommittedHistory(options)
    return analyzeProspective(
        history,
        workingTreeSnapshot(options.cwd ?? process.cwd(), options.localeDir, options.localeId)
    )
}

export function analyzeStaged(options: HistoryOptions = {}) {
    const git = options.git ?? createGitAdapter({ cwd: options.cwd })
    const history = options.history ?? analyzeCommittedHistory({ ...options, git })
    return analyzeProspective(history, stagedSnapshot(git, options.localeDir, options.localeId))
}

function entryState(value: TargetValue | undefined): SummaryBase['state'] {
    if (!value) return 'absent'
    if (value.kind === TARGET_VALUE_KIND.ACCEPTED) return 'accepted'
    if (value.kind === TARGET_VALUE_KIND.PENDING) return 'pending'
    if (value.kind === TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD) return 'scaffold'
    return 'absent'
}

// The three states the translation workflow actually has. They are derived from Git
// evidence, not from whichever marker happens to be stored: a translation whose English
// moved needs Review whether or not the bot has written its '? ' yet, and an English
// scaffold is Missing whether or not it still quotes the current English.
export const EFFECTIVE_STATE = Object.freeze({
    ACCEPTED: 'accepted',
    REVIEW: 'review',
    MISSING: 'missing',
})

function effectiveStateOf(
    storedState: SummaryBase['state'],
    sourceMatchesCheckpoint: boolean
): EffectiveState {
    if (storedState === 'pending') return EFFECTIVE_STATE.REVIEW
    if (storedState !== 'accepted') return EFFECTIVE_STATE.MISSING
    return sourceMatchesCheckpoint ? EFFECTIVE_STATE.ACCEPTED : EFFECTIVE_STATE.REVIEW
}

// Consumers share the same acceptance evidence so review and sync cannot disagree about
// the checkpoint, pending provenance or whether the current pair was accepted.
export function summarizeHistory(history: HistoryAnalysis): HistorySummary {
    const { snapshot, state } = history
    const locales = new Map<string, LocaleHistorySummary>()
    for (const [localeId, locale] of snapshot.locales) {
        const entries = new Map<string, EffectiveEntry>()
        let accepted = 0
        let pending = 0
        const effective = { accepted: 0, review: 0, missing: 0 }
        // Build entries for all English and locale keys so English keys absent from the locale
        // count as Missing. The effective counts cover only keys still in English.
        // Sync removes any scaffolds left on keys English has deleted.
        const keys = new Set([...snapshot.source.keys(), ...locale.targets.keys()])
        for (const key of keys) {
            const value = locale.targets.get(key)
            const entry = state.entries.get(entryId(localeId, key))
            const sourceText = snapshot.source.get(key)
            const canonicalTarget =
                value?.kind === TARGET_VALUE_KIND.ACCEPTED ||
                value?.kind === TARGET_VALUE_KIND.PENDING
                    ? value.targetText
                    : undefined
            const status = entryState(value)
            if (status === 'accepted') accepted += 1
            if (status === 'pending') pending += 1

            const sourceMatchesCheckpoint = Boolean(
                entry?.checkpoint &&
                entry.gapIds.size === 0 &&
                sameSource(entry.checkpoint.sourceText, sourceText) &&
                canonicalTarget !== undefined &&
                normalize(entry.checkpoint.targetText) === normalize(canonicalTarget)
            )
            const effectiveState = effectiveStateOf(status, sourceMatchesCheckpoint)
            if (sourceText !== undefined) effective[effectiveState] += 1

            const result: SummaryBase & {
                effectiveState: EffectiveState
                canonicalTarget: string | undefined
                checkpoint: Checkpoint | null
            } = {
                locale: localeId,
                key,
                state: status,
                effectiveState,
                effectiveProvenance:
                    effectiveState === EFFECTIVE_STATE.REVIEW
                        ? entry && entry.gapIds.size > 0
                            ? 'history-gap'
                            : (entry?.pending?.provenance ?? PENDING_PROVENANCE.SOURCE_CHANGE)
                        : null,
                sourceText,
                canonicalTarget,
                gapIds: [...(entry?.gapIds ?? [])],
                lastProvenCheckpoint: entry?.lastProvenCheckpoint ?? null,
                checkpoint: entry?.checkpoint ?? null,
                lineageCheckpoint: entry?.pending?.lineageCheckpoint ?? null,
                pendingProvenance: entry?.pending?.provenance ?? null,
                hasAcceptedLineage:
                    status === 'pending'
                        ? Boolean(entry?.pending?.lineageCheckpoint)
                        : Boolean(entry?.checkpoint),
                sourceMatchesCheckpoint,
                acceptedPairSeen: acceptedPairExists(entry, sourceText, canonicalTarget),
            }
            if (effectiveState === EFFECTIVE_STATE.ACCEPTED) {
                entries.set(key, {
                    ...result,
                    effectiveState,
                    canonicalTarget: canonicalTarget!,
                    checkpoint: entry!.checkpoint! as Checkpoint & { sourceText: string },
                })
            } else if (effectiveState === EFFECTIVE_STATE.REVIEW) {
                entries.set(key, { ...result, effectiveState, canonicalTarget: canonicalTarget! })
            } else {
                entries.set(key, { ...result, effectiveState, canonicalTarget: undefined })
            }
        }
        locales.set(localeId, { id: localeId, accepted, pending, effective, entries })
    }
    return {
        baseline: history.baseline,
        revision: history.revision,
        locales,
        gaps: history.gaps,
    }
}

function sameSource(left: string | undefined, right: string | undefined) {
    if (left === undefined || right === undefined) return false
    return normalize(left) === normalize(right)
}

export function explicitReviewRequests(history: HistoryAnalysis) {
    return history.events.filter(
        (event): event is TargetEvent & { kind: typeof HISTORY_EVENT.EXPLICIT_REVIEW_REQUESTED } =>
            event.kind === HISTORY_EVENT.EXPLICIT_REVIEW_REQUESTED
    )
}

export function canDeferPlaceholderMismatch(entry: EffectiveEntry | undefined) {
    return entry?.effectiveState === EFFECTIVE_STATE.REVIEW && entry.gapIds.length === 0
}

// An evidence gap cannot authorize marker writes or excuse translation validation failures.
export function assertHistoryDecisionEvidence(history: HistoryAnalysis) {
    for (const locale of summarizeHistory(history).locales.values()) {
        for (const entry of locale.entries.values()) {
            if (entry.gapIds.length === 0 || entry.canonicalTarget === undefined) continue
            const gaps = history.gaps.filter((gap) => entry.gapIds.includes(gap.id))
            throw new I18nHistoryDataError(
                "Insufficient historical evidence for '" +
                    entry.locale +
                    "' key '" +
                    entry.key +
                    "'. History-dependent decisions are blocked. " +
                    gaps
                        .map((gap) => gap.locale + '.json@' + gap.revision + ': ' + gap.kind)
                        .join(', ')
            )
        }
    }
}
