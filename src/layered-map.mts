// Branches share the layers they forked from. Each writes to its own layer.
export class LayeredMap<V> {
    #layers: ReadonlyMap<string, V>[]
    #own = new Map<string, V>()

    constructor(layers: ReadonlyMap<string, V>[] = []) {
        this.#layers = layers
    }

    get(key: string): V | undefined {
        const own = this.#own.get(key)
        if (own !== undefined) return own
        for (let index = this.#layers.length - 1; index >= 0; index -= 1) {
            const value = this.#layers[index]!.get(key)
            if (value !== undefined) return value
        }
        return undefined
    }

    set(key: string, value: V) {
        this.#own.set(key, value)
    }

    // Joining layers of similar size keeps their number logarithmic.
    fork() {
        if (this.#own.size > 0) {
            const layers = [...this.#layers]
            let top = this.#own
            while (layers.length > 0 && layers.at(-1)!.size <= top.size * 2) {
                const joined = new Map(layers.pop())
                for (const [key, value] of top) joined.set(key, value)
                top = joined
            }
            this.#layers = [...layers, top]
            this.#own = new Map()
        }
        return new LayeredMap<V>(this.#layers)
    }

    *values(): Generator<V> {
        const layers = [...this.#layers, this.#own]
        const seen = new Set<string>()
        for (const layer of layers.reverse()) {
            for (const [key, value] of layer) {
                if (seen.has(key)) continue
                seen.add(key)
                yield value
            }
        }
    }
}
