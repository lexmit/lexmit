import assert from 'node:assert/strict'
import test from 'node:test'
import { LayeredMap } from './layered-map.mts'

test('forks share what came before and keep their own changes apart', () => {
    const main = new LayeredMap<number>()
    const expected = new Map<string, number>()
    const forks: { fork: LayeredMap<number>; expected: Map<string, number> }[] = []
    for (let round = 0; round < 40; round += 1) {
        for (let index = 0; index <= round % 5; index += 1) {
            main.set(`k${(round * 7 + index) % 23}`, round)
            expected.set(`k${(round * 7 + index) % 23}`, round)
        }
        const fork = main.fork()
        fork.set(`k${round % 23}`, -round)
        forks.push({ fork, expected: new Map(expected).set(`k${round % 23}`, -round) })
    }
    for (const { fork, expected: wanted } of [...forks, { fork: main, expected }]) {
        for (const [key, value] of wanted) assert.equal(fork.get(key), value)
        assert.deepEqual([...fork.values()].sort(), [...wanted.values()].sort())
    }
})
