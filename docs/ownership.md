# Translation ownership

lexmit reconstructs translation state from Git history. This page says who is allowed to
change what, and which check enforces which half of that.

## The three states

Every key, in every non-English locale, is in exactly one state. The state is derived from
history, not read off whichever marker the file currently holds.

| State    | Meaning                                                           | Stored form                                              |
| -------- | ----------------------------------------------------------------- | -------------------------------------------------------- |
| Accepted | Acceptance is proven for this target and current English          | the translation, unmarked                                |
| Review   | A target exists, but acceptance for current English is not proven | `? <translation>`, or still unmarked before the bot runs |
| Missing  | There is no usable target                                         | absent, or `! <English>`                                 |

When an English edit leaves an existing translation without acceptance for the new wording, the
translation is in Review as soon as the English commit lands. Developers can edit English on its
own and let the bot write the `? ` marker in a later commit.
`summarizeHistory` in `src/history.mts` exposes this as `effectiveState`, and it is the one
interpretation the validators, the synchronizer, the review command and the CLI summaries all
read.

Missing is not Review. An English scaffold is not an accepted translation. A translation that
happens to match some historical value is not evidence that anyone reviewed the current meaning.

## Who owns what

| Actor                | Owns                                                                            | Must not do                                                   |
| -------------------- | ------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Product contributor  | English source strings                                                          | Translate or backfill other locales as incidental work        |
| Language contributor | Translated text, and explicit Keep/Edit review decisions                        | Be required to regenerate status images to pass CI            |
| CI                   | Whether the tree is valid translation data                                      | Reject a tree only because derived output is stale            |
| Bot                  | `!` and `?` markers, contributor attribution, the README block, the status SVGs | Invent translations, change payloads, or accept a new meaning |

## Which check asks which question

Two different questions, deliberately separated. Conflating them would force a contributor to
commit the bot's future output.

| Question                                      | Command                        | Who runs it         |
| --------------------------------------------- | ------------------------------ | ------------------- |
| Is this valid translation data?               | `lexmit verify`                | CI, on every push   |
| Is the next commit's translation data valid?  | `lexmit verify --staged`       | the pre-commit hook |
| Structural validation plus effective coverage | `lexmit check`                 | CI and contributors |
| Would a squash accept something in Review?    | `lexmit verify --squash`       | CI on pull requests |
| Have the locale markers caught up?            | `lexmit verify --synchronized` | the bot only        |
| Have the README and SVGs caught up?           | `lexmit presentation --check`  | the bot only        |

The validity checks pass for a new English key with no translation, for changed English over an
unchanged translation, and for a scaffold quoting superseded English. They fail for a translation
whose `{placeholders}` disagree with English that has not changed, an unknown key holding real
translated text, invalid marker syntax, empty values, and unsafe Unicode.

`lexmit verify` fails when it cannot replay the required history. `lexmit check` can still pass
with an “Effective state unverified” message if the file checks pass and there are no findings
that require history to resolve. `lexmit fill` works in a shallow clone because it only updates
English scaffolds and locale structure.

### What `--staged` covers

`lexmit verify --staged` checks the next commit. It reads the locale files and `lexmit.config.json`
as staged, so unstaged edits don't affect the result. The hook blocks every commit unless the config
is staged or committed at the root of the Git repository. It also rejects a symlinked config or
locale file, and skips files marked with `git add -N` because Git won't commit them.

- **Amending.** Git doesn't tell the hook you're amending, so lexmit checks the commit as new.
  Run `lexmit verify` after `git commit --amend`. If you add a Keep to the commit that changed the
  English, the hook passes but the translation stays in Review.
- **Removing a language.** The hook blocks this to prevent accidental deletion of translations.
  To remove a language on purpose, use `git commit --no-verify`, which skips your other hooks too.
- **Fixing a broken commit.** If lexmit can't read a locale file in the last commit, the hook rejects
  the old translations when you put them back, because history no longer proves they were accepted.
  If you haven't pushed that commit, fix the file and run `git commit --amend --no-verify`, then
  `lexmit verify`. Otherwise, see [Recovering from a broken commit](#recovering-from-a-broken-commit).

## Acceptance has to exist in Git

`lexmit review` lists entries that are effectively Review, including those whose `?` the bot has
yet to write. Keep and Edit compare the proposed unmarked value with the committed value, or with
both sides during a merge. Either action needs a change that Git can record, such as removing a
committed `? ` marker or changing the translated text.

If the translation text is unchanged, removing an uncommitted marker leaves an empty diff. To keep
that translation after an English change, run `lexmit sync <locale>` to sync just that language.
Commit the marker, then review the translation again. If lexmit asks for an explicit marker because
of a gap in history, add and commit the `? ` marker yourself. To use new text, choose Edit and
commit the result.

A Review whose placeholders no longer match English can still be reviewed. Only Keep is
unavailable there, because keeping text the runtime already replaces with English would accept a
translation nobody can see.

### A Keep on a branch

A Keep counts for the English on the branch where you made it. With a merge commit, lexmit reads
both sides, whichever parent Git lists first. If the merge keeps that translation but takes newer
English from the base branch, the key is in Review unless the pair was already accepted. An earlier
acceptance doesn't count while either side still has a `? ` marker from a review somebody asked for,
unless the other side has the same translation accepted for the merged English. The request also
counts if an earlier merge dropped its marker.

A squash merge leaves one commit. If it removes the `? ` marker, lexmit sees a Keep for the newer
English. If the translation was already unmarked and stays the same, the Keep disappears. A rebase
can replay the Keep on top of the newer English and accept the translation for wording you never
saw. To avoid this, merge the base branch into the feature branch first. For a key now in Review,
run `lexmit sync <locale>` and commit the `? ` marker. Choose Keep or Edit in `lexmit review` and
commit your decision before merging the feature branch.

`lexmit verify --squash` finds these translations in a pull request. It needs the merge commit that
GitHub checks out for `pull_request` events. It also fails if `lexmit verify` would fail on the base
branch after the squash, for example because a `? ` marker has no accepted translation before it. If
the pull request adds `lexmit.config.json` without `historyBaseline`, its squash commit becomes the
baseline. The check still replays every commit after the config. If one of them broke a locale file,
combine the pull request into one commit first.

During a merge, `lexmit sync`, `lexmit review` and `lexmit verify` read both sides even before
you commit.

If a branch split off before the baseline or a locale error stops replay on a side branch, lexmit
uses only the files at that branch's tip. If only that branch has the unmarked translation, lexmit
counts it as accepted for the English at the tip. The same replay error on the first-parent line
stops the whole replay.

## Why history replay tolerates stale scaffolds

After English changes, scaffolds can still quote the old wording until the bot runs. Replay reads
every merge and every commit that changes locale files after the baseline. That's why
`analyzeCommittedHistory` allows stale scaffolds. On the first-parent line, malformed markers and
a `? ` marker without accepted lineage still stop replay. A missing baseline or one outside the
branch's history also stops replay. Unless you set `historyBaseline`, lexmit uses the most recent
commit that added `lexmit.config.json`, on whichever side of a merge it was made.

Translating tolerates stale scaffolds too. `lexmit missing`, `lexmit translate`, and serve's
`translate.list` show the current English when a scaffold quotes superseded English. They ignore
valid scaffolds for keys deleted from English. Malformed markers and unsafe Unicode can still block
the locale. Saving a translation replaces that key's scaffold and removes scaffolds on deleted keys.
Other stale scaffolds stay in place for `lexmit sync` or the bot. A deleted key with translated text
still blocks translating because saving would delete that text.

When English changes the placeholders for a key with an unmarked translation, `lexmit check` can
pass if Git history shows the translation was accepted for older English and now needs Review.
`lexmit missing`, `lexmit translate`, and `translate.list` validate without replaying history. They
refuse the locale because the unmarked translation's placeholders differ from the current English.
Run `lexmit sync <locale>` to write the `? ` marker, then translate the missing keys. The marked
translation stays in Review. The bot also writes the marker on its next successful run if the
English is committed on the configured branch.

## Unreadable historical evidence

Intermediate JSON or UTF-8 corruption is recorded as a scoped evidence gap. Readable English
and other locales still replay. A corrupt source affects every dependent target, while a
corrupt target affects only that locale. Baseline, latest and candidate revisions must be
readable within the command's scope.

A gap never creates acceptance or an automatic review-marker request. Acceptance proven
before the gap still stands. A present target with unproven acceptance is Review,
with incomplete evidence reported separately. History-dependent validation and marker planning
fail before writing when a usable target still depends on that evidence. Absence and scaffolds
remain Missing.

Malformed historical files are never repaired in code. A `null` value or a malformed marker on the
first-parent line makes every replay that includes it fail, even after a fix. On a side branch, it
means only the files at that branch's tip count.

An observable Edit against readable English or removal of a committed explicit review marker can
prove fresh acceptance. Identical text on both sides of the gap, or English returning to an
earlier wording, does not close it on its own. Review can offer an Edit, but keeping already
committed plain text records no decision. An explicit review marker must be committed before
Keep can remove it.

`lexmit check <locale>` applies the same semantic rules as the default check to English and
the selected locale. Unrelated corrupt locales do not block it. `lexmit status` counts stored
markers without replaying history. It looks up the baseline separately and still prints coverage
if the lookup fails.

### Recovering from a broken commit

If `lexmit verify` still fails after you fix the files, move `historyBaseline` past the broken
commit. A baseline accepts every unmarked translation and can't contain `? ` markers, so find the
Reviews first. Commit the fixed files, with `--no-verify` if the hook rejects them. Check out the last
commit where `lexmit verify` passed and run `lexmit review <locale>` for each language. It goes through
every Review, marked or not, and shows the English it was accepted for. Skip each one, then return to
your branch.

If nothing is in Review, set `historyBaseline` to the full ID of the commit with the fixed files.

Otherwise, use a seed commit:

1. Start from the fixed files. For each key in Review, put back the English and the translation that
   were last accepted, without the `? ` marker. Leave the key out of languages that accepted a newer
   English text. Commit this seed with `git commit --no-verify`.
2. Restore the fixed files, with a `? ` marker on every Review. Set `historyBaseline` to the full ID
   of the seed commit, then commit.

If languages accepted different English for the same key, make one seed per English text, oldest
first. Each later seed changes the English to the next text and adds the languages that accepted it.
Set `historyBaseline` to the first seed.

`lexmit verify` fails until the last step. If you squash pull requests, use one per commit.
If the check is required, someone must bypass it to merge the seeds. Squash and rebase merges
can change commit IDs, so read the first seed's ID from the main branch.

### Moving the locale folder

The old baseline has no files in the new folder, so a move needs a new baseline too. Follow the steps
above, but write the seed to the new folder and leave the old one in place. In step 2, also change
`localeDir` and delete the old folder. If nothing is in Review, the seed is a copy of the current files.

### Renaming a key in Review

A renamed key can't start with a `? ` marker. First commit the new key with the last accepted
English and translation, unmarked. Leave it out of languages that accepted newer English.
If languages accepted different English, make one commit per English text, oldest first.
In the final commit, restore the current English and the markers. Add the key to the languages
you left out. You don't need a new baseline, but every commit must reach the main branch.
If you squash pull requests, use one per commit.

## What the writer checks before it commits

A push made with `GITHUB_TOKEN` does not trigger push workflows. A push made with `push-key` can
trigger workflows whose filters match. The reusable `.github/workflows/translation-status.yml`
runs its own checks before the push. See [GitHub's workflow trigger rules](https://docs.github.com/en/actions/how-tos/write-workflows/choose-when-workflows-run/trigger-a-workflow#triggering-a-workflow-from-a-workflow).

1. the source commit is valid on its own, before anything is written
2. synchronize markers, regenerate contributors, README and SVGs
3. strict marker and presentation freshness against the regenerated tree
4. rerun marker synchronization and presentation generation, then compare the results
5. `lexmit guard` proves only allowed paths changed and no translated text was
   created, rewritten or deleted
6. stage the owned paths by name, commit, and push without force

After a rejected push, the bot fetches the branch again and regenerates its changes. It makes up
to three attempts and uses normal pushes throughout.

## Runtime is unaffected

`resolveTargetValue`, exported from `@lexmit/lexmit/runtime`, is the whole runtime rule:

- absent or `! ` target: render current English
- Accepted or `? ` target whose placeholders match English: render the target, without the marker
- either, with placeholders that do not match: render current English

Review does not mean "display English". An app that bundles its locales at build time has no Git
on the user's machine, so nothing in this document reaches the running app: a build made before
the bot synchronizes renders exactly what a build made after it renders.
