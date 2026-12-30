import { errorMessage, type CliIO } from './io.mts'
import type { LocaleBundle } from './files.mts'
import type { HistoryAnalysis, HistoryGit, HistoryOptions } from './history.mts'
import type { HistoryEvent, HistorySnapshot } from './history-events.mts'
import type { SyncPlan, SyncOperation } from './sync.mts'
import { serializeLocale } from './files.mts'
import { TARGET_VALUE_KIND, type TargetValue } from './runtime.mts'
import { HISTORY_EVENT } from './history-events.mts'
import { CONFIG_FILE, findRepositoryRoot, lexmitConfig, parseConfig } from './config.mts'
import { inspectSourceBundle, inspectTranslationBundle } from './current.mts'
import { SOURCE_LOCALE, validateLocaleId } from './inspection.mts'
import {
    analyzeAdoptingSnapshot,
    analyzeCommittedHistory,
    analyzeRepairableProspective,
    BASELINE_ORIGIN,
    EFFECTIVE_STATE,
    I18nHistoryStateError,
    stagedSnapshot,
    summarizeHistory,
    assertHistoryDecisionEvidence,
    formatHistoryBaseline,
    isLocalePath,
    workingTreeSnapshot,
} from './history.mts'
import { createGitAdapter } from './git.mts'
import {
    planI18nSync,
    validateAuthoritativePlan,
    validateCurrentInput,
    validatePlannedBundles,
} from './sync.mts'

type EnforcementOptions = {
    cwd?: string
    localeDir?: string
    baseline?: string
    snapshot?: HistorySnapshot
    git?: HistoryGit & Pick<ReturnType<typeof createGitAdapter>, 'stagedChangedPaths'>
}
type AnalysisOptions = EnforcementOptions & {
    adopting?: boolean
    config?: HistoryOptions['config']
    allowUnreadableHead?: boolean
}
type EnforcementResult = {
    pass: boolean
    skipped: boolean
    acceptedBySquash?: { locale: string; key: string }[]
    history?: Pick<HistoryAnalysis, 'baseline' | 'baselineOrigin'>
    operations: { locale: string; key: string; kind: string }[]
    allOperations: SyncOperation[]
    workflowSummary?: ReturnType<typeof summarizeWorkflow>
    unsynchronized?: { locale: string; key: string; kind: string }[]
}
type WorkflowItem = { locale?: string; key: string }

function snapshotBundles(snapshot: HistorySnapshot) {
    if (!snapshot.bundles) throw new Error('Verification needs a working-tree or staged snapshot')
    const locales = new Map<string, LocaleBundle>()
    for (const localeId of snapshot.locales.keys()) {
        locales.set(localeId, snapshot.bundles.get(localeId) as LocaleBundle)
    }
    return { sourceBundle: snapshot.bundles.get(SOURCE_LOCALE) as LocaleBundle, locales }
}

function comparePlan(plan: SyncPlan, current: { locales: Map<string, LocaleBundle> }) {
    const operations = plan.locales.flatMap((locale) => locale.operations)
    const differences: { locale: string; key: string; kind: string }[] = []
    for (const locale of plan.locales) {
        const expected = serializeLocale(locale.bundle)
        const actual = serializeLocale(current.locales.get(locale.id) ?? {})
        if (expected !== actual) {
            differences.push(
                ...(locale.operations.length > 0
                    ? locale.operations
                    : [{ locale: locale.id, key: '<locale>', kind: 'serialization-drift' }])
            )
        }
    }
    return { differences, operations }
}

const TARGET_EDIT_EVENTS = new Set<string>([
    HISTORY_EVENT.FIRST_TRANSLATION,
    HISTORY_EVENT.ACCEPTED_EDIT,
    HISTORY_EVENT.EDIT_FROM_PENDING,
    HISTORY_EVENT.PENDING_EDIT,
])

export function summarizeWorkflow({
    history,
    baseSnapshot,
    currentSnapshot,
}: {
    history: { prospectiveEvents?: Pick<HistoryEvent, 'kind' | 'locale' | 'key'>[] }
    baseSnapshot?: Pick<HistorySnapshot, 'locales'>
    currentSnapshot: Pick<HistorySnapshot, 'locales'>
}) {
    const summary: Record<
        | 'targetContentEdits'
        | 'keeps'
        | 'newlyPending'
        | 'scaffoldsAdded'
        | 'scaffoldsRefreshed'
        | 'scaffoldsRemoved'
        | 'sourceReturnClears',
        WorkflowItem[]
    > = {
        targetContentEdits: [],
        keeps: [],
        newlyPending: [],
        scaffoldsAdded: [],
        scaffoldsRefreshed: [],
        scaffoldsRemoved: [],
        sourceReturnClears: [],
    }
    for (const event of history.prospectiveEvents ?? []) {
        const item = { locale: event.locale, key: event.key }
        if (TARGET_EDIT_EVENTS.has(event.kind)) summary.targetContentEdits.push(item)
        if (event.kind === HISTORY_EVENT.KEEP) summary.keeps.push(item)
        if (
            event.kind === HISTORY_EVENT.SOURCE_TRIGGERED_PENDING ||
            event.kind === HISTORY_EVENT.EXPLICIT_REVIEW_REQUESTED
        ) {
            summary.newlyPending.push(item)
        }
        if (event.kind === HISTORY_EVENT.SCAFFOLD_CREATED) summary.scaffoldsAdded.push(item)
        if (event.kind === HISTORY_EVENT.SCAFFOLD_REFRESHED) summary.scaffoldsRefreshed.push(item)
        if (event.kind === HISTORY_EVENT.SOURCE_RETURN_CLEARED)
            summary.sourceReturnClears.push(item)
    }
    const baseLocales =
        baseSnapshot?.locales ?? new Map<string, { targets: Map<string, TargetValue> }>()
    for (const [localeId, baseLocale] of baseLocales) {
        const currentLocale = currentSnapshot.locales.get(localeId)
        for (const [key, value] of baseLocale.targets) {
            if (value.kind !== TARGET_VALUE_KIND.UNTRANSLATED_SCAFFOLD) continue
            if (!currentLocale?.targets.has(key))
                summary.scaffoldsRemoved.push({ locale: localeId, key })
        }
    }
    return summary
}

export function formatWorkflowSummary(summary: ReturnType<typeof summarizeWorkflow>) {
    const labels = [
        ['targetContentEdits', 'target-content edits'],
        ['keeps', 'accepted unchanged / Keeps'],
        ['newlyPending', 'newly Pending reviews'],
        ['scaffoldsAdded', 'scaffolds added'],
        ['scaffoldsRefreshed', 'scaffolds refreshed'],
        ['scaffoldsRemoved', 'scaffolds removed'],
        ['sourceReturnClears', 'source-return clears'],
    ] as const
    return labels
        .filter(([key]) => summary[key].length > 0)
        .map(([key, label]) => `${label}: ${summary[key].length}`)
        .join(', ')
}

export function summarizeEnforcementOperations(operations: { kind: string }[]) {
    const counts = new Map()
    for (const operation of operations)
        counts.set(operation.kind, (counts.get(operation.kind) ?? 0) + 1)
    return [...counts.entries()].map(([kind, count]) => `${kind}: ${count}`).join(', ')
}

// Both gates need the same reconstruction: committed history, the candidate tree read as one
// further transition, and the synchronization plan that tree implies. They differ only in what
// they conclude from it, so the analysis is built once here and judged twice below.
function analyzeSnapshot({
    cwd = lexmitConfig().root,
    localeDir = lexmitConfig().localeDir,
    baseline,
    config,
    snapshot,
    git,
    adopting = false,
    allowUnreadableHead,
}: AnalysisOptions = {}) {
    const adapter = git ?? createGitAdapter({ cwd })
    const history = adopting
        ? undefined
        : analyzeCommittedHistory({
              cwd,
              localeDir,
              baseline,
              config,
              git: adapter,
              allowUnreadableHead,
          })
    const currentSnapshot = snapshot ?? workingTreeSnapshot(cwd, localeDir)
    const committed = history ?? analyzeAdoptingSnapshot(currentSnapshot)
    if (currentSnapshot.source.size === 0) {
        throw new Error('Staged/current English source locale is missing')
    }
    // Renaming pt-br.json or pt_BR.json to pt-BR.json repairs the filename. The language is not lost.
    const foldId = (localeId: string) => localeId.replaceAll('_', '-').toLowerCase()
    const currentIds = new Set([SOURCE_LOCALE, ...currentSnapshot.locales.keys()].map(foldId))
    const committedIds = [
        ...committed.snapshot.locales.keys(),
        ...committed.snapshot.gaps.map((gap) => gap.locale),
    ]
    const missingLocales = committedIds.filter((localeId) => !currentIds.has(foldId(localeId)))
    if (missingLocales.length > 0) {
        throw new Error(`Staged/current target locale is missing: ${missingLocales.join(', ')}`)
    }
    const prospective = analyzeRepairableProspective(committed, currentSnapshot)
    assertHistoryDecisionEvidence(prospective)
    const { sourceBundle, locales } = snapshotBundles(currentSnapshot)

    // Plan validation distinguishes translation errors from derived marker debt. Deferring a
    // placeholder mismatch requires proven source-change provenance.
    const plan = planI18nSync({ history: prospective, sourceBundle })
    validatePlannedBundles(plan)

    // The plan replaces scaffolds and leaves out obsolete ones, so check the files themselves as
    // sync does. Otherwise a tree could pass here and stop the bot.
    const source = inspectSourceBundle(sourceBundle, SOURCE_LOCALE)
    const inspected = [...locales].map(([id, bundle]) => {
        validateLocaleId(id)
        return inspectTranslationBundle(id, bundle, source.strings, source.keys)
    })
    validateCurrentInput({ locales: inspected }, prospective)

    return {
        history: prospective,
        plan,
        comparison: comparePlan(plan, { locales }),
        workflowSummary: summarizeWorkflow({
            history: prospective,
            baseSnapshot: committed.snapshot,
            currentSnapshot,
        }),
    }
}

// Is this tree valid translation data? A source-only change is, and so is a translation whose
// English moved before the bot wrote its marker. Reaching this return means the plan validated.
export function checkI18nSemantics(options: EnforcementOptions = {}) {
    return semanticResult(analyzeSnapshot(options))
}

function semanticResult(analysis: ReturnType<typeof analyzeSnapshot>) {
    return {
        pass: true,
        skipped: false as const,
        history: analysis.history,
        plan: analysis.plan,
        operations: [],
        allOperations: analysis.comparison.operations,
        unsynchronized: analysis.comparison.differences,
        workflowSummary: analysis.workflowSummary,
    }
}

// lexmit init checks the working tree the way verify --staged checks the adopting commit,
// before any config exists. It throws on the first problem, like the staged check.
export function checkAdoptingTree({ cwd, localeDir }: { cwd: string; localeDir: string }) {
    const snapshot = workingTreeSnapshot(cwd, localeDir)
    return semanticResult(analyzeSnapshot({ cwd, localeDir, snapshot, adopting: true }))
}

// Has the bot caught up? Only the writer's own post-generation check and an explicit local
// run ask this. It must never gate a contributor's commit.
export function checkI18nSnapshot(options: EnforcementOptions = {}) {
    const analysis = analyzeSnapshot(options)
    return {
        pass: analysis.comparison.differences.length === 0,
        skipped: false,
        history: analysis.history,
        plan: analysis.plan,
        operations: analysis.comparison.differences,
        allOperations: analysis.comparison.operations,
        workflowSummary: analysis.workflowSummary,
    }
}

// Check the next commit. Read the config from the index too, so nothing in the working tree
// can affect the result.
export function checkStagedI18n(options: EnforcementOptions = {}) {
    const cwd = options.cwd ?? findRepositoryRoot(process.cwd(), '.git')
    const git = options.git ?? createGitAdapter({ cwd })
    const staged = git.stagedChangedPaths()
    const configStaged = staged.includes(CONFIG_FILE)
    const id = git.indexBlobs(CONFIG_FILE, (path) => path === CONFIG_FILE).get(CONFIG_FILE)
    // A caller that names both the folder and the baseline needs no config.
    if (!id && (configStaged || !options.localeDir || !options.baseline)) {
        throw new Error(`${CONFIG_FILE} must be staged or committed at the Git repository root`)
    }
    const stagedConfig = id ? parseConfig(git.readBlobs([id]).get(id)!) : undefined
    const localeDir = options.localeDir ?? stagedConfig!.localeDir
    const config = { root: cwd, historyBaseline: stagedConfig?.historyBaseline }
    if (!configStaged && !staged.some((path) => isLocalePath(path, localeDir))) {
        return { pass: true, skipped: true as const, operations: [], allOperations: [] }
    }
    // The commit that adopts lexmit has no committed baseline yet. Check only the staged files,
    // which will become the baseline, so the commit can pass its own hook.
    const adopting =
        configStaged &&
        !(options.baseline ?? config.historyBaseline) &&
        !(git.resolveRevision('HEAD') && git.treeBlobs('HEAD', CONFIG_FILE).size > 0)
    const snapshot = stagedSnapshot(git, localeDir)
    return semanticResult(
        analyzeSnapshot({
            ...options,
            cwd,
            localeDir,
            config,
            git,
            snapshot,
            adopting,
            allowUnreadableHead: true,
        })
    )
}

// GitHub checks out a pull request as a merge into its base branch. A squash commits the same
// files but drops the branch's history, so a key in Review after the merge can become Accepted.
export function checkSquash(options: EnforcementOptions = {}) {
    const result = checkI18nSemantics(options)
    const merged = summarizeHistory(validateAuthoritativePlan(result.history, result.plan))
    const squashed = summarizeHistory(replaySquash(result.history, options))
    const acceptedBySquash = [...merged.locales].flatMap(([locale, { entries }]) =>
        [...entries]
            .filter(
                ([key, entry]) =>
                    entry.effectiveState === EFFECTIVE_STATE.REVIEW &&
                    squashed.locales.get(locale)?.entries.get(key)?.effectiveState ===
                        EFFECTIVE_STATE.ACCEPTED
            )
            .map(([key]) => ({ locale, key }))
    )
    return { ...result, pass: acceptedBySquash.length === 0, acceptedBySquash }
}

// The base branch after the squash and the next sync, which can clear a `? ` marker.
function replaySquash(
    { baseline, baselineOrigin, snapshot }: HistoryAnalysis,
    options: EnforcementOptions
) {
    const cwd = options.cwd ?? lexmitConfig().root
    const localeDir = options.localeDir ?? lexmitConfig().localeDir
    const git = options.git ?? createGitAdapter({ cwd })
    const base = git.resolveRevision('HEAD^1')
    if (!base || !git.resolveRevision('HEAD^2')) {
        throw new Error('--squash needs the merge commit GitHub creates for a pull request.')
    }
    // If the pull request adds the config, its squash commit becomes the baseline.
    const adopting =
        baselineOrigin === BASELINE_ORIGIN.DERIVED && git.treeBlobs(base, CONFIG_FILE).size === 0
    if (!adopting && !git.isAncestor(baseline, base)) {
        throw new Error(
            'historyBaseline must name a commit on the base branch. ' +
                'A squash drops the commits of this pull request.'
        )
    }
    try {
        const history = adopting
            ? analyzeAdoptingSnapshot(snapshot)
            : analyzeRepairableProspective(
                  analyzeCommittedHistory({
                      cwd,
                      localeDir,
                      baseline,
                      git,
                      revision: base,
                      allowUnreadableHead: true,
                  }),
                  snapshot
              )
        const { sourceBundle } = snapshotBundles(snapshot)
        return validateAuthoritativePlan(history, planI18nSync({ history, sourceBundle }))
    } catch (error) {
        const problem = `After a squash merge, verify or sync would fail on the base branch. ${errorMessage(error)}`
        const advice =
            error instanceof I18nHistoryStateError && error.locale
                ? `\nReview it with lexmit review ${error.locale} and commit before you squash.`
                : ''
        throw new Error(problem + advice, { cause: error })
    }
}

function formatSquashFailure(entries: { locale: string; key: string }[]) {
    return [
        'These translations need review, but a squash merge would accept them:',
        ...entries.map(({ locale, key }) => `  ${locale} ${key}`),
        '',
        'Merge the base branch into this one, run lexmit sync and commit, then review them with:',
        ...[...new Set(entries.map(({ locale }) => locale))].map(
            (locale) => `  lexmit review ${locale}`
        ),
    ].join('\n')
}

export function formatEnforcementFailure(result: {
    operations: { locale: string; key: string; kind: string }[]
}) {
    const lines = ['Derived i18n markers are not synchronized.', '']
    if (result.operations.length > 0) {
        lines.push('Planned operations:')
        for (const operation of result.operations) {
            lines.push(`  ${operation.locale} ${operation.key} (${operation.kind})`)
        }
        lines.push('')
    }
    lines.push('Run:', '  lexmit sync', '', 'Then stage the updated locale files.')
    return lines.join('\n')
}

const MODES = new Set(['--staged', '--synchronized', '--squash'])

export function runI18nEnforcement(
    args: string[],
    {
        stdout = process.stdout,
        stderr = process.stderr,
        ...options
    }: CliIO & EnforcementOptions = {}
) {
    if (args.length > 1 || (args.length === 1 && !MODES.has(args[0]!))) {
        stderr.write('Usage: lexmit verify [--staged|--synchronized|--squash]\n')
        return 2
    }
    const synchronized = args[0] === '--synchronized'
    const label = synchronized ? 'Synchronization check' : 'Semantic check'
    try {
        const result: EnforcementResult = synchronized
            ? checkI18nSnapshot(options)
            : args[0] === '--staged'
              ? checkStagedI18n(options)
              : args[0] === '--squash'
                ? checkSquash(options)
                : checkI18nSemantics(options)
        if (result.skipped) {
            stdout.write(`${label} skipped (no staged locale/source files).\n`)
            return 0
        }
        const baseline =
            result.history &&
            formatHistoryBaseline(result.history.baseline, result.history.baselineOrigin)
        if (baseline) stdout.write(`${baseline}\n`)
        if (!result.pass) {
            const failure = result.acceptedBySquash
                ? formatSquashFailure(result.acceptedBySquash)
                : formatEnforcementFailure(result)
            stderr.write(`${failure}\n`)
            return 1
        }
        const details = [
            result.allOperations.length ? summarizeEnforcementOperations(result.allOperations) : '',
            result.workflowSummary ? formatWorkflowSummary(result.workflowSummary) : '',
        ].filter(Boolean)
        stdout.write(`${label} passed${details.length ? ` (${details.join('; ')})` : ''}.\n`)
        // Marker work the bot still owes is reported, never charged to this tree.
        if (result.unsynchronized && result.unsynchronized.length > 0) {
            stdout.write(
                `${result.unsynchronized.length} derived marker update(s) pending. The translation status workflow writes them.\n`
            )
        }
        return 0
    } catch (error) {
        stderr.write(`${['lexmit verify', ...args].join(' ')}: ${errorMessage(error)}\n`)
        return 1
    }
}
