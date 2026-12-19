#!/bin/sh
# Exercise the public exports outside the checkout so local modules cannot mask missing files.
set -eu
consumer=$(mktemp -d)
trap 'rm -rf -- "$consumer"' EXIT
version=$(node -p "require('./package.json').version")
archive=$(npm pack --ignore-scripts --silent --pack-destination "$consumer")
cd "$consumer"
printf '%s\n' '{"private":true,"type":"module"}' > package.json
npm install --ignore-scripts --no-audit --no-fund "./$archive"

./node_modules/.bin/lexmit help > /dev/null
test "$(./node_modules/.bin/lexmit --version)" = "$version"

cat > consumer.mts <<'TS'
import {
    parseSourceValue,
    parseTargetValue,
    resolveTargetValue,
    type SourceValue,
    type TargetValue,
} from '@lexmit/lexmit/runtime'

const source: SourceValue = parseSourceValue('Play')
const target: TargetValue = parseTargetValue('! Play')
const text: string = resolveTargetValue(source, target)
if (text !== 'Play') throw new Error('Expected the English fallback')
TS
node consumer.mts

# Only PR CI needs the external compiler. Release validation runs the installed code above.
if [ "${1-}" = --types ]; then
    npm exec --yes --package=typescript@7.1.2 -- tsc --strict --noEmit --module nodenext consumer.mts
fi
