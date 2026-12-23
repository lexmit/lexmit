import type { TranslationContributors } from './readme.mts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { parseTargetValue } from './runtime.mts'
import { lexmitConfig } from './config.mts'
import { inspectLocales, SOURCE_LOCALE } from './inspection.mts'
import { withoutBom } from './files.mts'
import { gitEnv, gitExecutable } from './git.mts'

type GitHubCommit = {
    sha: string
    parents: { sha: string }[]
    author: { type: string; login: string } | null
}
type FetchCommits = (localeId: string, page: number) => Promise<unknown>
type ReadLocale = (revision: string, localeId: string) => string | undefined

const PER_PAGE = 100

export function gitLocaleReader(root: string, localeDir: string): ReadLocale {
    return (revision, localeId) => {
        const path = `${localeDir}/${localeId}.json`
        let listed
        try {
            const args = ['ls-tree', '-r', '--name-only', revision, '--', path]
            listed = execFileSync(gitExecutable(), args, {
                cwd: root,
                encoding: 'utf8',
                env: gitEnv(),
            })
        } catch (error) {
            throw new Error(`Could not inspect Git revision '${revision}'`, { cause: error })
        }
        if (listed.trim().length === 0) return undefined
        return execFileSync(gitExecutable(), ['show', `${revision}:${path}`], {
            cwd: root,
            encoding: 'utf8',
            env: gitEnv(),
            maxBuffer: Infinity,
        })
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// History can hold values that no current file may, from before the project adopted lexmit or from
// a mistake repaired later in the same pull request. They are not translations, so they are skipped
// and the strings around them are still compared.
function historicalStrings(
    value: Record<string, unknown>,
    prefix = '',
    strings = new Map<string, string>()
) {
    for (const [key, child] of Object.entries(value)) {
        const path = prefix ? `${prefix}.${key}` : key
        if (typeof child === 'string' && child.trim().length > 0) strings.set(path, child)
        else if (isPlainObject(child)) historicalStrings(child, path, strings)
    }
    return strings
}

function translatedText(storedValue: string) {
    let parsed
    try {
        parsed = parseTargetValue(storedValue)
    } catch {
        return undefined
    }
    if (!('targetText' in parsed) || parsed.targetText.trim().length === 0) return undefined
    return parsed.targetText.normalize('NFC')
}

function canonicalTargetContent(value: Record<string, unknown>) {
    const entries = new Map<string, string>()
    for (const [key, storedValue] of historicalStrings(value)) {
        const text = translatedText(storedValue)
        if (text !== undefined) entries.set(key, text)
    }
    return entries
}

function canonicalSourceContent(value: Record<string, unknown>) {
    const entries = new Map<string, string>()
    for (const [key, text] of historicalStrings(value)) entries.set(key, text.normalize('NFC'))
    return entries
}

// A locale file that does not parse as JSON reached main once, and history cannot be rewritten to
// remove it. Such a revision is uncomparable rather than fatal, so the caller counts it as a change.
function parseHistoricalJson(source: string) {
    try {
        const value: unknown = JSON.parse(withoutBom(source))
        return isPlainObject(value) ? value : undefined
    } catch {
        return undefined
    }
}

// The source is English at the compared revision. When it is given, a value copied from English
// earns no credit. English that is missing or never parsed cannot be compared, so it filters nothing.
export function localeJsonChanged(previous: string | undefined, current: string, source?: string) {
    const previousBundle = previous === undefined ? {} : parseHistoricalJson(previous)
    const currentBundle = parseHistoricalJson(current)
    if (previousBundle === undefined || currentBundle === undefined) return true
    const sourceBundle = source === undefined ? undefined : parseHistoricalJson(source)

    const previousContent = canonicalTargetContent(previousBundle)
    const english = sourceBundle && canonicalSourceContent(sourceBundle)
    for (const [key, value] of canonicalTargetContent(currentBundle)) {
        if (previousContent.get(key) === value) continue
        // A value copied from English, such as a brand name or a language's own name, took no
        // translation work. A key English does not have is an orphan, which is not translation
        // either.
        if (english === undefined) return true
        const englishValue = english.get(key)
        if (englishValue !== undefined && englishValue !== value) return true
    }
    return false
}

// The config is read on the first comparison, not when the comparer is made, so a caller that
// fails before comparing anything does not need a config file.
export function localeCommitComparer({ readLocale }: { readLocale?: ReadLocale } = {}) {
    let read = readLocale
    return (localeId: string, commit: GitHubCommit) => {
        read ??= gitLocaleReader(lexmitConfig().root, lexmitConfig().localeDir)
        const current = read(commit.sha, localeId)
        if (current === undefined) return false
        const parent = commit.parents[0]?.sha
        const previous = parent ? read(parent, localeId) : undefined
        return localeJsonChanged(previous, current, read(commit.sha, SOURCE_LOCALE))
    }
}

export async function collectTranslationContributors(
    localeIds: string[],
    fetchCommits: FetchCommits,
    changesLocaleJson: (
        localeId: string,
        commit: GitHubCommit
    ) => boolean | Promise<boolean> = localeCommitComparer()
) {
    const contributors: TranslationContributors = {}
    const creators: Record<string, string> = {}

    for (const localeId of localeIds) {
        const usernames = new Set<string>()
        let oldest: GitHubCommit | undefined
        for (let page = 1; ; page += 1) {
            const data = await fetchCommits(localeId, page)
            if (!Array.isArray(data)) {
                throw new Error(`GitHub returned invalid commit data for locale '${localeId}'`)
            }

            const commits = data as GitHubCommit[]
            for (const commit of commits) {
                if (typeof commit?.sha !== 'string' || !Array.isArray(commit.parents)) {
                    throw new Error(`GitHub returned an invalid commit for locale '${localeId}'`)
                }
                if (commit.parents.length > 1) continue
                if (commit.author?.type !== 'User') continue
                if (typeof commit.author.login !== 'string') {
                    throw new Error('GitHub returned a user without a login')
                }
                const username = commit.author.login
                if (await changesLocaleJson(localeId, commit)) usernames.add(username)
            }

            // GitHub returns newest first, including full pages followed by an empty page.
            if (commits.length > 0) oldest = commits.at(-1)
            if (commits.length < PER_PAGE) break
        }

        if (oldest?.author?.type === 'User') creators[localeId] = oldest.author.login
        if (usernames.size > 0) contributors[localeId] = [...usernames].sort()
    }

    return { contributors, creators }
}

export async function fetchGitHubCommits(
    repository: string,
    token: string,
    revision: string,
    localeDir: string,
    localeId: string,
    page: number
): Promise<unknown> {
    const url = new URL(`https://api.github.com/repos/${repository}/commits`)
    url.searchParams.set('sha', revision)
    url.searchParams.set('path', `${localeDir}/${localeId}.json`)
    url.searchParams.set('per_page', String(PER_PAGE))
    url.searchParams.set('page', String(page))

    const response = await fetch(url, {
        headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'X-GitHub-Api-Version': '2022-11-28',
        },
    })
    if (!response.ok) {
        throw new Error(`GitHub commit request failed with status ${response.status}`)
    }
    return response.json()
}

// A squash merge names the merging maintainer as author, which history cannot tell apart from
// translation. Creating a locale is the one act that is unambiguously the translator's.
// GitHub logins are case-insensitive, and a login typed into the config may not match the case
// the API returns.
export function applyMaintainerAttribution(
    contributors: TranslationContributors,
    maintainers: Set<string>,
    creators: Record<string, string>
) {
    const folded = new Set([...maintainers].map((login) => login.toLowerCase()))
    const filtered: TranslationContributors = {}
    for (const [localeId, usernames] of Object.entries(contributors)) {
        const kept = usernames.filter(
            (username) =>
                !folded.has(username.toLowerCase()) ||
                creators[localeId]?.toLowerCase() === username.toLowerCase()
        )
        if (kept.length > 0) filtered[localeId] = kept
    }
    return filtered
}

// GitHub does not say which accounts belong to the same person, so a maintainer's second account
// looks like any other translator. The project lists such accounts in the config instead.
export function maintainerLogins(admins: Iterable<string>, configured: readonly string[]) {
    return new Set([...admins, ...configured])
}

// Trusted translators hold push access and org membership, so admin is the only boundary that
// does not strip their credit. Listing collaborators needs only Metadata read.
async function fetchMaintainers(repository: string, token: string) {
    const maintainers = new Set<string>()
    for (let page = 1; ; page += 1) {
        const url = new URL(`https://api.github.com/repos/${repository}/collaborators`)
        url.searchParams.set('permission', 'admin')
        url.searchParams.set('per_page', String(PER_PAGE))
        url.searchParams.set('page', String(page))

        const response = await fetch(url, {
            headers: {
                Accept: 'application/vnd.github+json',
                Authorization: `Bearer ${token}`,
                'X-GitHub-Api-Version': '2022-11-28',
            },
        })
        if (!response.ok) {
            throw new Error(
                `GitHub collaborator request failed with status ${response.status}. ` +
                    'Without the maintainer list every maintainer would be credited as a translator.'
            )
        }
        const collaborators: unknown = await response.json()
        if (!Array.isArray(collaborators)) {
            throw new Error('GitHub returned invalid collaborator data')
        }
        for (const collaborator of collaborators as unknown[]) {
            if (!isPlainObject(collaborator) || typeof collaborator.login !== 'string') {
                throw new Error('GitHub returned a collaborator without a login')
            }
            maintainers.add(collaborator.login)
        }
        if (collaborators.length < PER_PAGE) return maintainers
    }
}

export async function updateTranslationContributors() {
    const repository = process.env.GITHUB_REPOSITORY
    const token = process.env.GITHUB_TOKEN
    if (!repository || !token) {
        throw new Error('GITHUB_REPOSITORY and GITHUB_TOKEN are required')
    }

    const inspection = inspectLocales()
    if (inspection.errors.length > 0) {
        throw new Error(
            `Cannot update translation contributors with invalid locales:\n${inspection.errors.join('\n')}`
        )
    }

    const { root, localeDir } = lexmitConfig()
    const revision = execFileSync(gitExecutable(), ['rev-parse', '--verify', 'HEAD^{commit}'], {
        cwd: root,
        encoding: 'utf8',
        env: gitEnv(),
    }).trim()
    const localeIds = inspection.locales.map((locale) => locale.id)
    const { contributors, creators } = await collectTranslationContributors(
        localeIds,
        (localeId, page) =>
            fetchGitHubCommits(repository, token, revision, localeDir, localeId, page)
    )
    const maintainers = maintainerLogins(
        await fetchMaintainers(repository, token),
        lexmitConfig().maintainers
    )
    const credited = applyMaintainerAttribution(contributors, maintainers, creators)
    writeTranslationContributors(
        resolve(lexmitConfig().root, lexmitConfig().contributorsFile),
        credited
    )
    process.stdout.write('Updated translator credits.\n')
}

// The configured path may name a folder nothing has created yet, such as on the first run.
export function writeTranslationContributors(path: string, credited: TranslationContributors) {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, `${JSON.stringify(credited, null, 4)}\n`)
}
