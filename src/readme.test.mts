import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FIXTURE_LAYOUT } from './fixtures/layout.mts'
import { type TargetStatusSummary } from './summaries.mts'
import {
    renderTranslationStatusReadme,
    replaceTranslationTable,
    runReadmeCommand,
} from './readme.mts'

const names = { en: 'English', de: 'Deutsch', ru: 'Русский', uk: 'Українська' }
const contributors = {
    de: ['ZedTranslator', 'AlphaTranslator'],
    ru: ['RussianTranslator'],
    uk: ['UkrainianTranslator'],
}

const START = '<!-- TRANSLATION_STATUS_START -->'
const END = '<!-- TRANSLATION_STATUS_END -->'

function target(
    locale: string,
    accepted: number,
    pendingCompatible: number,
    pendingPlaceholderIncompatible: number,
    missing: number
): TargetStatusSummary {
    return {
        kind: 'target',
        locale,
        total: accepted + pendingCompatible + pendingPlaceholderIncompatible + missing,
        accepted,
        pendingCompatible,
        pendingPlaceholderIncompatible,
        missing,
    }
}

function render(targets = [target('uk', 4, 0, 0, 0)]) {
    return renderTranslationStatusReadme({
        summaries: {
            source: { kind: 'source', locale: 'en', total: 4 },
            targets,
        },
        names,
        contributors,
        layout: FIXTURE_LAYOUT,
    })
}

test('README renderer emits three columns, canonical order, links, and bar-first cells', () => {
    const output = render([
        target('uk', 4, 0, 0, 0),
        target('de', 1, 2, 0, 1),
        target('ru', 4, 0, 0, 0),
    ])
    const rows = output.split('\n').filter((line) => line.startsWith('| '))
    assert.equal(rows[0], '| Language | Translation | Contributors |')
    assert.equal(rows[1], '| --- | --- | --- |')
    assert.deepEqual(
        rows.slice(2).map((row) => row.match(/i18n\/(en|de|ru|uk)\.json/u)?.[1]),
        ['en', 'de', 'ru', 'uk']
    )
    for (const row of rows.slice(2)) {
        assert.equal((row.match(/\|/gu) ?? []).length, 4)
        assert.doesNotMatch(row, /\]\(<img/u)
        const translation = row.split('|')[2]!
        assert.match(translation.trim(), /^<img /u)
    }
    assert.match(output, /\[Deutsch \(de\)\]\(apps\/desktop\/src\/renderer\/src\/i18n\/de\.json\)/u)
    assert.doesNotMatch(output, /\\apps\\|github\.com\/.*\/edit/u)
})

test('English and target labels preserve Complete versus translated 100 percent semantics', () => {
    const output = render([target('de', 2, 1, 0, 1), target('ru', 3, 1, 0, 0)])
    assert.match(output, /en\.svg[^\n]*> Complete/u)
    assert.match(output, /de\.svg[^\n]*> 75%/u)
    assert.match(output, /ru\.svg[^\n]*> 100%/u)
    assert.doesNotMatch(output, /ru\.svg[^\n]*Complete/u)
    assert.doesNotMatch(output, /en\.svg[^\n]*%/u)
})

test('fallback wording, alt text, and zero-fallback omission share one summary', () => {
    const singular = render([target('de', 2, 1, 1, 0)])
    assert.match(singular, /1 uses English fallback/u)
    assert.equal((singular.match(/1 uses English fallback/gu) ?? []).length, 2)

    const plural = render([target('de', 2, 0, 2, 0)])
    assert.match(plural, /2 use English fallback/u)
    assert.equal((plural.match(/2 use English fallback/gu) ?? []).length, 2)

    const zero = render([target('de', 3, 1, 0, 0)])
    const zeroRow = zero.split('\n').find((line) => line.includes('de.svg'))
    assert.ok(zeroRow)
    assert.doesNotMatch(zeroRow, /English fallback|<sub>/u)
})

test('legend is rendered in memory with future Step 7 paths and compact labels', () => {
    const output = render()
    for (const state of ['accepted', 'review', 'missing']) {
        assert.match(output, new RegExp(`assets/i18n/status/legend/${state}\\.svg`, 'u'))
    }
    assert.match(output, /Accepted <img[^>]+review\.svg[^>]+> Review /u)
    assert.match(output, /missing\.svg[^>]+> Missing(?:<|\s|$)/u)
    assert.doesNotMatch(
        output,
        /Review needed|100% means every key|Complete means no known|Pending translations with incompatible|For English, Complete|[·—]/u
    )
    assert.match(output, /translation guide/u)
})

test('README output is deterministic, escaped, and preserves the translation-guide destination', () => {
    const escaped = renderTranslationStatusReadme({
        summaries: { source: { kind: 'source', locale: 'en', total: 1 }, targets: [] },
        names: { en: 'English & <source> "bundle"' },
        contributors: {},
        layout: FIXTURE_LAYOUT,
    })
    assert.equal(
        escaped,
        renderTranslationStatusReadme({
            summaries: { source: { kind: 'source', locale: 'en', total: 1 }, targets: [] },
            names: { en: 'English & <source> "bundle"' },
            contributors: {},
            layout: FIXTURE_LAYOUT,
        })
    )
    assert.match(escaped, /English &amp; &lt;source&gt; "bundle"/u)
    assert.match(escaped, /assets\/i18n\/status\/legend\/missing\.svg/u)
})

test('Step 6 command rendering does not write README.md', () => {
    const directory = mkdtempSync(join(tmpdir(), 'lexmit-readme-step6-'))
    const readmePath = join(directory, 'README.md')
    const original = '<!-- TRANSLATION_STATUS_START -->\nstale\n<!-- TRANSLATION_STATUS_END -->\n'
    writeFileSync(readmePath, original)
    writeFileSync(join(directory, 'en.json'), JSON.stringify({ key: 'English' }))
    writeFileSync(join(directory, 'de.json'), JSON.stringify({ key: 'Deutsch' }))
    const contributorsPath = join(directory, 'contributors.fixture')
    writeFileSync(contributorsPath, JSON.stringify({ de: ['FixtureUser'] }))
    try {
        const stdout = {
            value: '',
            write(chunk: string) {
                this.value += chunk
            },
        }
        assert.equal(
            runReadmeCommand([], {
                readmePath,
                i18nDir: directory,
                contributorsPath,
                layout: FIXTURE_LAYOUT,
                stdout,
            }),
            0
        )
        assert.equal(readFileSync(readmePath, 'utf8'), original)
        assert.match(stdout.value, /README\.md is unchanged/u)
    } finally {
        rmSync(directory, { recursive: true, force: true })
    }
})

test('replacement is idempotent and keeps all text outside the markers', () => {
    const before = 'before sentinel\n'
    // This guide sentence belongs to the project even though it also appears in the table.
    const after = [
        '',
        '',
        'To improve an existing language or add a new one, follow the',
        '[translation guide](docs/contributing/translating.md). More advice.',
        'after sentinel',
    ].join('\n')
    const readme = `${before}${START}\nold generated content\n${END}${after}`
    const first = replaceTranslationTable(readme, render())
    assert.equal(replaceTranslationTable(first, render()), first)
    assert.ok(first.startsWith(`${before}${START}\n`))
    assert.ok(first.endsWith(`\n${END}${after}`))
    assert.doesNotMatch(first, /old generated content/u)
})

test('a README that mentions a marker outside the pair is refused, not guessed', () => {
    for (const readme of [
        `\`\`\`md\n${START}\n\`\`\`\nprose\n${START}\n${END}\n`,
        `Use \`${START}\`. prose\n${START}\n${END}\n`,
        `${START}\nold\nprose \`${END}\`\n`,
        `${START}\nold\n${END} <!-- stop -->\nprose\n${END}\n`,
        `${START}\nprose\u2028${END}\n`,
        'prose\n',
    ]) {
        assert.throws(() => replaceTranslationTable(readme, 'table'), /TRANSLATION_STATUS/u, readme)
    }
})

test('dynamic alt values are escaped through the production image serializer', () => {
    const output = renderTranslationStatusReadme({
        summaries: {
            source: { kind: 'source', locale: 'en', total: 2 },
            targets: [target('de', 1, 0, 1, 0)],
        },
        names: { en: 'English', de: 'A&B <Test> "Quoted"' },
        contributors: {},
        layout: FIXTURE_LAYOUT,
    })
    const image = output.match(/<img src="assets\/i18n\/status\/de\.svg"[^>]+>/u)?.[0]
    assert.ok(image)
    assert.match(
        image,
        /alt="A&amp;B &lt;Test&gt; &quot;Quoted&quot; \(de\): 1 accepted, 1 review, 0 missing; 100%\. 1 uses English fallback\."/u
    )
    assert.doesNotMatch(image, /<Test>|alt="[^"]*"[^"]*"/u)
    assert.match(image, /1 uses English fallback/u)
})

test('pure renderer follows supplied summaries without filesystem status recalculation', () => {
    const output = renderTranslationStatusReadme({
        summaries: {
            source: { kind: 'source', locale: 'en', total: 7 },
            targets: [target('synthetic', 5, 1, 0, 1)],
        },
        names: { en: 'English', synthetic: 'Synthetic [Locale] (\u005c)' },
        contributors: { synthetic: ['FixtureUser'] },
        layout: FIXTURE_LAYOUT,
    })
    assert.match(output, /English source: 7 valid strings/u)
    assert.match(output, /synthetic\.svg[^\n]*> 85\.7%/u)
    assert.ok(output.includes('Synthetic \\[Locale\\] \\(\\\\\\) (synthetic)'))
})

test('table pipes and Markdown-special locale names remain one safe table cell', () => {
    const output = renderTranslationStatusReadme({
        summaries: {
            source: { kind: 'source', locale: 'en', total: 1 },
            targets: [target('de', 1, 0, 0, 0)],
        },
        names: { en: 'English', de: 'A | B [x] (y) \\' },
        contributors: { de: ['FixtureUser'] },
        layout: FIXTURE_LAYOUT,
    })
    const row = output.split('\n').find((line) => line.includes('de.svg'))
    assert.ok(row)
    const rowWithoutImage = row.replace(/<img [^>]+>/u, '')
    assert.equal((rowWithoutImage.match(/(?<!\\)\|/gu) ?? []).length, 4)
    assert.ok(row.includes('A \\| B \\[x\\] \\(y\\) \\\\ (de)'))
})

test('without a translation guide the table has no guide paragraph', () => {
    const { translationGuide: _, ...layout } = FIXTURE_LAYOUT
    const rendered = renderTranslationStatusReadme({
        summaries: { source: { kind: 'source', locale: 'en', total: 1 }, targets: [] },
        names: { en: 'English' },
        contributors: {},
        layout,
    })
    assert.doesNotMatch(rendered, /translation guide/u)
    assert.match(rendered, /<\/div>$/u)

    const readme = '# x\n\n<!-- TRANSLATION_STATUS_START -->\n<!-- TRANSLATION_STATUS_END -->\n'
    const once = replaceTranslationTable(readme, rendered)
    assert.equal(replaceTranslationTable(once, rendered), once)
})
