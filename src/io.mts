import { createInterface } from 'node:readline/promises'

export type CliOutput = { write(text: string): unknown; isTTY?: boolean; columns?: number }
export type CliIO = { stdout?: CliOutput; stderr?: CliOutput; env?: NodeJS.ProcessEnv }
export type Ask = ((question: string) => Promise<string>) & { piped?: boolean }

// Piped lines are matched to prompts by order alone. Once a prompt is repeated or left out, every
// later line would answer the wrong one.
export function keepPipedOrder(ask: Ask, reason: string) {
    if (ask.piped) throw new Error(`${reason} Piped answers after this one were not used.`)
}

// Includes the typed answers, which would otherwise be lost with the session.
export function unsavedAnswer(error: unknown, command: string, answers: Record<string, string>) {
    const lines = Object.entries(answers).map(([key, text]) => `  ${key}: ${text}`)
    const unsaved = lines.length > 0 ? `\nNot saved:\n${lines.join('\n')}` : ''
    return new Error(`${errorMessage(error)}${unsaved}\nRun ${command} again.`, { cause: error })
}

export function errorMessage(error: unknown) {
    return error instanceof Error ? error.message : String(error)
}

const INPUT_ENDED =
    'Input ended before the session finished. Progress already written remains saved.'

// question() drops lines that arrive between prompts, so piped lines are read through one iterator.
async function withPipedAnswers<T>(
    stdin: NodeJS.ReadableStream,
    stdout: CliOutput,
    run: (ask: Ask) => Promise<T>
) {
    const input = createInterface({ input: stdin, crlfDelay: Infinity })
    const lines = input[Symbol.asyncIterator]()
    const ask: Ask = async (question) => {
        stdout.write(question)
        const line = await lines.next()
        if (!line.done) return line.value
        stdout.write('\r\n')
        throw new Error(INPUT_ENDED)
    }
    ask.piped = true
    try {
        return await run(ask)
    } finally {
        input.close()
    }
}

// readline leaves a pending question unsettled when its input ends, so Node exits with code 13 and
// Bun waits forever. A terminal's input ends on Ctrl+D when the output is redirected. Aborting on
// the stream's end turns that into an error. Ctrl+C keeps readline's own rejection.
export async function withPrompt<T>(
    stdin: NodeJS.ReadableStream & { isTTY?: boolean },
    stdout: CliOutput,
    run: (ask: Ask) => Promise<T>
) {
    if (!stdin.isTTY) return withPipedAnswers(stdin, stdout, run)
    const input = createInterface({ input: stdin, output: stdout as NodeJS.WritableStream })
    const ended = new AbortController()
    const abort = () => ended.abort()
    stdin.once('end', abort)
    try {
        return await run(async (question) => {
            try {
                return await input.question(question, { signal: ended.signal })
            } catch (error) {
                if (!ended.signal.aborted) throw error
                throw new Error(INPUT_ENDED, { cause: error })
            }
        })
    } finally {
        stdin.removeListener('end', abort)
        input.close()
    }
}
