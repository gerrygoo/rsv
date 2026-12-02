// Node harness for the same library the web app uses: npm run cli -- IN.RSV [OUT.mov]
import { open } from 'node:fs/promises'
import { scan, mux, detectKind, describe, type ByteSource } from '../src/lib/rsv.ts'

const [inPath, outArg] = process.argv.slice(2)
if (!inPath) {
  console.error('usage: npm run cli -- IN.RSV [OUT.mov]')
  process.exit(2)
}
const outPath = outArg ?? inPath.replace(/\.rsv$/i, '') + '_recovered.mov'
const fh = await open(inPath, 'r')
const { size } = await fh.stat()
const src: ByteSource = {
  size,
  async read(offset, length) {
    const buf = new Uint8Array(length)
    const { bytesRead } = await fh.read(buf, 0, length, offset)
    return buf.subarray(0, bytesRead)
  },
}
const kind = await detectKind(src)
if (kind !== 'mxf') throw new Error(`not an MXF-style RSV (${kind})`)
const progress = (stage: string, f: number) => process.stderr.write(`\r${stage} ${(f * 100).toFixed(1)}%   `)
let t = performance.now()
const s = await scan(src, progress)
console.error(`\nscan ${((performance.now() - t) / 1000).toFixed(1)}s`)
console.log(JSON.stringify(describe(s), null, 2))
const out = await open(outPath, 'w')
const writable = new WritableStream<{ type: 'write'; data: Uint8Array; position: number }>({
  async write(chunk) {
    await out.write(chunk.data, 0, chunk.data.length, chunk.position)
  },
  async close() {
    await out.close()
  },
})
t = performance.now()
await mux(src, s, writable, { progress })
console.error(`\nmux ${((performance.now() - t) / 1000).toFixed(1)}s -> ${outPath}`)
