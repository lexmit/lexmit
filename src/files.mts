import fs from 'node:fs'
import { basename, dirname, relative, resolve } from 'node:path'

export type LocaleBundle = { [key: string]: string | LocaleBundle }

// Assigning JSON key '__proto__' on a plain object calls its inherited setter. It ignores strings
// and sets the prototype to an object or null. It adds no own property for JSON.stringify to write.
export function setOwn<T>(target: Record<string, T>, key: string, value: T) {
    Object.defineProperty(target, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
    })
}

// A BOM is an error in current files, but older versions let one be committed.
export function withoutBom(text: string) {
    return text.replace(/^\uFEFF/u, '')
}

const DEFAULT_INDENT = '    '

// Output paths are relative to cwd and use forward slashes on every platform, as Git does.
export function displayPath(path: string) {
    return relative(process.cwd(), path).replaceAll('\\', '/')
}

export class LinkedFileError extends Error {
    constructor(path: string) {
        super(`${displayPath(path)} is a symbolic link, which lexmit does not follow`)
        this.name = 'LinkedFileError'
    }
}

// Uses lstat from root to find the first symlink prefix. Stops at the first missing segment.
export function linkedComponent(root: string, path: string) {
    const segments = path.split('/')
    for (let end = 1; end <= segments.length; end += 1) {
        const prefix = segments.slice(0, end).join('/')
        const stats = fs.lstatSync(resolve(root, prefix), { throwIfNoEntry: false })
        if (stats === undefined) return undefined
        if (stats.isSymbolicLink()) return prefix
    }
    return undefined
}

function refuseLink(path: string) {
    if (fs.lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
        throw new LinkedFileError(path)
    }
}

export function readUnlinkedFile(path: string) {
    refuseLink(path)
    return fs.readFileSync(path)
}

export function serializeLocale(locale: LocaleBundle, indent = DEFAULT_INDENT): string {
    return `${JSON.stringify(locale, null, indent)}\n`
}

export function detectIndent(text: string) {
    return /^\{\r?\n([ \t]+)"/u.exec(text)?.[1] ?? DEFAULT_INDENT
}

// A rewritten file keeps its own indentation, so a project's formatter and lexmit never undo
// each other's output. A language file that does not exist yet takes the English file's.
export function localeIndent(filePath: string) {
    refuseLink(filePath)
    const template = fs.existsSync(filePath) ? filePath : resolve(dirname(filePath), 'en.json')
    if (!fs.existsSync(template)) return DEFAULT_INDENT
    return detectIndent(readUnlinkedFile(template).toString('utf8'))
}

const ABANDONED_MS = 5_000

// The temporary file's name is fixed and creating it fails if it exists, so it also locks out other
// lexmit processes until the rename. A save takes milliseconds. A temporary file that stays for
// seconds was left by a process that died, and is removed.
function createTemporary(path: string, serialized: string) {
    let seen = ''
    let since = 0
    while (true) {
        try {
            fs.writeFileSync(path, serialized, { encoding: 'utf8', flag: 'wx' })
            return
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
        const stat = fs.lstatSync(path, { throwIfNoEntry: false })
        const found = `${stat?.ino} ${stat?.mtimeMs}`
        if (found !== seen) {
            seen = found
            since = performance.now()
        }
        if (performance.now() - since > ABANDONED_MS) fs.rmSync(path, { force: true })
        else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5)
    }
}

// fs is called through its module object so files.test.mts can replace single methods. Named
// imports bind at load time and would keep the real functions.
// beforeReplace runs after the temporary file is written and right before the rename. If it
// throws, the temporary file is removed and the target is left as it is.
export function writeSerializedFileAtomically(
    filePath: string,
    serialized: string,
    beforeReplace?: () => void
): boolean {
    // A linked parent directory can send the temporary write and rename outside the checkout.
    // Renaming over a linked file silently replaces the link with a regular file.
    // Refuse links at either path before writing the temporary file and again before renaming.
    refuseLink(dirname(filePath))
    refuseLink(filePath)
    if (fs.existsSync(filePath) && fs.readFileSync(filePath, 'utf8') === serialized) return false

    const temporaryPath = resolve(dirname(filePath), `.${basename(filePath)}.tmp`)
    createTemporary(temporaryPath, serialized)

    if (beforeReplace) {
        try {
            beforeReplace()
        } catch (error) {
            try {
                fs.unlinkSync(temporaryPath)
            } catch (cleanupError) {
                throw new AggregateError(
                    [error, cleanupError],
                    `Refused to replace '${filePath}' and failed to remove temporary file '${temporaryPath}'`,
                    // Keep the original replacement failure as the cause; both errors are in errors.
                    // eslint-disable-next-line preserve-caught-error
                    { cause: error }
                )
            }
            throw error
        }
    }
    try {
        refuseLink(dirname(filePath))
        refuseLink(filePath)
        fs.renameSync(temporaryPath, filePath)
    } catch (error) {
        try {
            fs.unlinkSync(temporaryPath)
        } catch (cleanupError) {
            throw new AggregateError(
                [error, cleanupError],
                `Failed to replace '${filePath}' and remove temporary file '${temporaryPath}'`,
                { cause: cleanupError }
            )
        }
        throw new Error(`Failed to replace locale file '${filePath}'`, { cause: error })
    }
    return true
}

export function writeLocaleAtomically(
    filePath: string,
    locale: LocaleBundle,
    beforeReplace?: () => void
): boolean {
    const serialized = serializeLocale(locale, localeIndent(filePath))
    return writeSerializedFileAtomically(filePath, serialized, beforeReplace)
}

// Call this before planning a write from the files, and the returned check in beforeReplace. It
// throws if one of them was edited, created or deleted in between.
export function unchangedFiles(paths: string[]) {
    const read = (path: string) => {
        try {
            return readUnlinkedFile(path)
        } catch {
            // Planning reads the same file and reports the problem.
            return undefined
        }
    }
    const before = new Map(paths.map((path) => [path, read(path)]))
    return (...checked: string[]) => {
        for (const path of checked) {
            const was = before.get(path)
            const now = read(path)
            if (was === now || (was && now?.equals(was))) continue
            throw new Error(`${displayPath(path)} changed before it could be saved.`)
        }
    }
}
