/**
 * Recover a Sony MXF-style .RSV (FX6 / FX9 / FR7 / Burano XAVC) into a MOV, entirely
 * client-side.
 *
 * The RSV is an MXF body with no header metadata and no footer: a bare run of
 * frame-wrapped KLV content packages, one per frame:
 *
 *   system item  06 0e 2b 34 .. 0d 01 03 01 | 04 xx xx xx
 *   picture      ..                         | 15 xx xx xx   one H.264/HEVC access unit, Annex B
 *   sound × N    ..                         | 16 xx xx xx   one mono PCM channel each, LE
 *   data         ..                         | 17 xx xx xx   Sony realtime metadata (ignored)
 *   fill         06 0e 2b 34 01 01 01 0x 03 01 02 10 ..
 *
 * Pass 1 (scan) walks the KLV headers to index every complete package; pass 2 (mux)
 * reads picture + sound per frame and hands them to Mediabunny's MOV muxer. Video is
 * copied bit-for-bit.
 */
import {
  EncodedAudioPacketSource,
  EncodedPacket,
  EncodedVideoPacketSource,
  MovOutputFormat,
  Output,
  StreamTarget,
  type AudioCodec,
  type StreamTargetChunk,
} from 'mediabunny'
import { parseAvcSlice, parseAvcSps, parseHevcSps, type AvcSlice, type VideoInfo } from './sps.ts'

/** Random-access byte source: a browser File/Blob, or an fs handle in Node. */
export interface ByteSource {
  readonly size: number
  read(offset: number, length: number): Promise<Uint8Array>
}

export function blobSource(blob: Blob): ByteSource {
  return {
    size: blob.size,
    async read(offset, length) {
      return new Uint8Array(await blob.slice(offset, offset + length).arrayBuffer())
    },
  }
}

export class RsvError extends Error {}

interface Package {
  pic: number // value offset
  picLen: number
  audio: number[] // value offset per channel, in channel order
  audioLen: number
  pts: number // display position in frames; packages are stored in coded order
  key: boolean
}

export interface ScanResult {
  packages: Package[]
  fpsNum: number
  fpsDen: number
  channels: number
  bytesPerSample: number
  channelHasSignal: boolean[]
  video: VideoInfo
  droppedPackages: number
  resyncs: number
  recoveredBytes: number
  fileBytes: number
}

export type Progress = (stage: 'scan' | 'mux', fraction: number) => void

const UL = [0x06, 0x0e, 0x2b, 0x34]
// SMPTE 326 content-package rate index → base fps
const RATE_INDEX: Record<number, number> = {
  1: 24, 2: 25, 3: 30, 4: 48, 5: 50, 6: 60, 7: 72, 8: 75, 9: 90, 10: 96, 11: 100, 12: 120,
}

const isUL = (b: Uint8Array, i: number) =>
  b[i] === UL[0] && b[i + 1] === UL[1] && b[i + 2] === UL[2] && b[i + 3] === UL[3]
const isGC = (b: Uint8Array, i: number) =>
  b[i + 8] === 0x0d && b[i + 9] === 0x01 && b[i + 10] === 0x03 && b[i + 11] === 0x01

export type RsvKind = 'mxf' | 'mp4' | 'unknown'

export async function detectKind(src: ByteSource): Promise<RsvKind> {
  const h = await src.read(0, 16)
  if (isUL(h, 0)) return 'mxf'
  const box = String.fromCharCode(...h.subarray(4, 8))
  if (['ftyp', 'mdat', 'wide', 'free', 'moov'].includes(box)) return 'mp4'
  return 'unknown'
}

/** Buffered reader: KLV headers are small and clustered, the picture values are skipped. */
class Window {
  buf: Uint8Array = new Uint8Array(0)
  base = 0
  src: ByteSource
  chunk: number
  constructor(src: ByteSource, chunk = 512 * 1024) {
    this.src = src
    this.chunk = chunk
  }
  async get(pos: number, n: number): Promise<Uint8Array> {
    if (pos < this.base || pos + n > this.base + this.buf.length) {
      const len = Math.min(Math.max(n, this.chunk), this.src.size - pos)
      this.buf = await this.src.read(pos, len)
      this.base = pos
    }
    return this.buf.subarray(pos - this.base, pos - this.base + n)
  }
}

function ber(b: Uint8Array, i: number): [len: number, size: number] {
  const b0 = b[i]
  if (b0 < 0x80) return [b0, 1]
  const n = b0 & 0x7f
  if (n === 0 || n > 8) throw new Error('bad BER')
  let v = 0
  for (let k = 1; k <= n; k++) v = v * 256 + b[i + k]
  return [v, 1 + n]
}

async function resync(src: ByteSource, from: number): Promise<number | null> {
  const chunk = 8 << 20
  for (let pos = from; pos < src.size; pos += chunk) {
    const d = await src.read(pos, Math.min(chunk + 16, src.size - pos))
    for (let i = 0; i + 16 <= d.length; i++) {
      if (d[i] === 0x06 && isUL(d, i) && isGC(d, i) && (d[i + 12] === 0x04 || d[i + 12] === 0x14)) {
        return pos + i
      }
    }
  }
  return null
}

export async function scan(src: ByteSource, progress?: Progress, signal?: AbortSignal): Promise<ScanResult> {
  const size = src.size
  const win = new Window(src)
  const packages: Package[] = []
  const channelKeys: number[] = [] // key bytes 13..15 packed
  const channelHasSignal: boolean[] = []
  let fpsNum = 0
  let fpsDen = 1
  let dropped = 0
  let resyncs = 0
  let cur: { pic?: [number, number]; slice?: AvcSlice | null; audio: Map<number, [number, number]> } | null = null
  let video: VideoInfo | null = null
  // Long GOP is stored in coded order (I P B B ...): picture order count gives display order
  const pocs: number[] = []
  const idrs: number[] = []
  let pocOk = true
  let prevPocMsb = 0
  let prevPocLsb = 0

  const flush = () => {
    if (cur?.pic) {
      if (channelKeys.length && cur.audio.size !== channelKeys.length) {
        dropped++ // cut mid-package
      } else {
        const audio = channelKeys.map((_, i) => cur!.audio.get(i)![0])
        const audioLen = channelKeys.length ? cur.audio.get(0)![1] : 0
        if (cur.slice && video?.poc) {
          // H.264 8.2.1.1
          const s = cur.slice
          const max = 2 ** video.poc.log2MaxPocLsb
          if (s.idr) {
            prevPocMsb = prevPocLsb = 0
            idrs.push(packages.length)
          }
          let msb = prevPocMsb
          if (s.pocLsb < prevPocLsb && prevPocLsb - s.pocLsb >= max / 2) msb += max
          else if (s.pocLsb > prevPocLsb && s.pocLsb - prevPocLsb > max / 2) msb -= max
          pocs.push(msb + s.pocLsb)
          if (s.ref) [prevPocMsb, prevPocLsb] = [msb, s.pocLsb]
        } else pocOk = false
        packages.push({ pic: cur.pic[0], picLen: cur.pic[1], audio, audioLen, pts: packages.length, key: cur.slice?.intra ?? true })
      }
    }
    cur = null
  }

  let pos = 0
  let lastReport = 0
  while (pos + 17 <= size) {
    if (signal?.aborted) throw new DOMException('aborted', 'AbortError')
    const h = await win.get(pos, Math.min(25, size - pos))
    let L: number, n: number
    if (!isUL(h, 0)) {
      if (h.every((x) => x === 0)) break // preallocated tail, never written
      const next = await resync(src, pos + 1)
      resyncs++
      cur = null
      if (next === null) break
      pos = next
      continue
    }
    try {
      ;[L, n] = ber(h, 16)
    } catch {
      const next = await resync(src, pos + 1)
      resyncs++
      cur = null
      if (next === null) break
      pos = next
      continue
    }
    const vstart = pos + 16 + n
    if (vstart + L > size) break // element cut off by the end of the file
    if (isGC(h, 0)) {
      const item = h[12]
      if ((item === 0x04 || item === 0x14) && h[14] === 0x01 && h[15] === 0x00) {
        flush()
        cur = { audio: new Map() }
        if (!fpsNum && L >= 2) {
          const rb = (await win.get(vstart, 2))[1]
          const base = RATE_INDEX[(rb >> 1) & 0x0f]
          if (base) [fpsNum, fpsDen] = rb & 1 ? [base * 1000, 1001] : [base, 1]
        }
      } else if (item === 0x15 || item === 0x05) {
        if (!video) video = probeVideo(await src.read(vstart, L))
        if (cur) {
          cur.pic = [vstart, L]
          if (video.poc?.pocType === 0) {
            // the slice header follows AUD/SPS/PPS/SEI: usually in the first few KB
            cur.slice = parseAvcSlice(await win.get(vstart, Math.min(L, 4096)), video.poc)
            if (!cur.slice && L > 4096) cur.slice = parseAvcSlice(await src.read(vstart, Math.min(L, 1 << 20)), video.poc)
          }
        }
      } else if (item === 0x16 || item === 0x06) {
        const k = (h[13] << 16) | (h[14] << 8) | h[15]
        let ci = channelKeys.indexOf(k)
        if (ci < 0 && packages.length === 0) {
          channelKeys.push(k)
          channelHasSignal.push(false)
          ci = channelKeys.length - 1
        }
        if (ci >= 0 && cur) {
          cur.audio.set(ci, [vstart, L])
          if (!channelHasSignal[ci] && packages.length % 12 === 0) {
            const a = await win.get(vstart, L)
            if (a.some((x) => x !== 0)) channelHasSignal[ci] = true
          }
        }
      }
    }
    pos = vstart + L
    if (progress && packages.length - lastReport >= 24) {
      lastReport = packages.length
      progress('scan', pos / size)
    }
  }
  flush()

  if (!packages.length || !video) throw new RsvError('No video frames found. Is this an MXF-style Sony RSV?')
  if (video.poc?.pocType === 0 && pocOk) {
    // sort each IDR period by picture order count
    const starts = idrs[0] === 0 ? idrs : [0, ...idrs]
    for (let k = 0; k < starts.length; k++) {
      const end = starts[k + 1] ?? packages.length
      const idx = Array.from({ length: end - starts[k] }, (_, i) => starts[k] + i).sort((a, b) => pocs[a] - pocs[b])
      idx.forEach((f, rank) => (packages[f].pts = starts[k] + rank))
    }
  }
  if (!fpsNum) {
    if (!video.fpsNum) throw new RsvError('Could not determine the frame rate.')
    ;[fpsNum, fpsDen] = [video.fpsNum, video.fpsDen]
  }
  let bytesPerSample = 3
  if (channelKeys.length) {
    const spf = (48000 * fpsDen) / fpsNum
    const len = packages[0].audioLen
    bytesPerSample = [3, 2, 4].find((b) => Math.abs(len / b - spf) <= 3) ?? 3
  }
  progress?.('scan', 1)
  return {
    packages,
    fpsNum,
    fpsDen,
    channels: channelKeys.length,
    bytesPerSample,
    channelHasSignal,
    video,
    droppedPackages: dropped,
    resyncs,
    recoveredBytes: pos,
    fileBytes: size,
  }
}

function probeVideo(au: Uint8Array): VideoInfo {
  // first NAL type tells AVC from HEVC
  for (let i = 0; i + 4 < au.length && i < 4096; i++) {
    if (au[i] === 0 && au[i + 1] === 0 && au[i + 2] === 1) {
      const avcType = au[i + 3] & 0x1f
      const hevcType = (au[i + 3] >> 1) & 0x3f
      const sps = (codec: 'avc' | 'hevc') => {
        const t = codec === 'avc' ? 7 : 33
        for (let j = i; j + 4 < au.length; j++) {
          if (au[j] === 0 && au[j + 1] === 0 && au[j + 2] === 1) {
            const ty = codec === 'avc' ? au[j + 3] & 0x1f : (au[j + 3] >> 1) & 0x3f
            if (ty === t) {
              let end = j + 3
              while (end + 2 < au.length && !(au[end] === 0 && au[end + 1] === 0 && (au[end + 2] === 1 || au[end + 2] === 0))) end++
              return au.subarray(j + 3, end)
            }
          }
        }
        return null
      }
      if ([9, 7, 6, 5, 1].includes(avcType)) {
        const s = sps('avc')
        if (s) return parseAvcSps(s)
      }
      if ([35, 32, 33, 34, 39, 19, 20, 21].includes(hevcType)) {
        const s = sps('hevc')
        if (s) return parseHevcSps(s)
      }
      break
    }
  }
  throw new RsvError('Picture essence is not H.264/HEVC (X-OCN / RAW is not supported).')
}

export interface MuxOptions {
  progress?: Progress
  signal?: AbortSignal
}

/**
 * Track layout: track 1 = CH1+CH2 as stereo (what players play); every other channel
 * that carries signal follows as its own mono track, like the camera's own layout.
 */
export async function mux(src: ByteSource, s: ScanResult, writable: WritableStream<StreamTargetChunk>, opt: MuxOptions = {}) {
  const output = new Output({
    format: new MovOutputFormat({ fastStart: false }),
    target: new StreamTarget(writable, { chunked: true, chunkSize: 16 << 20 }),
  })
  const fps = s.fpsNum / s.fpsDen
  const vsrc = new EncodedVideoPacketSource(s.video.codec)
  output.addVideoTrack(vsrc, { frameRate: fps })

  const pcm: AudioCodec = (({ 2: 'pcm-s16', 3: 'pcm-s24', 4: 'pcm-s32' }) as const)[s.bytesPerSample as 2 | 3 | 4]
  const groups: number[][] = []
  if (s.channels >= 2) groups.push([0, 1])
  else if (s.channels === 1) groups.push([0])
  for (let c = 2; c < s.channels; c++) if (s.channelHasSignal[c]) groups.push([c])
  const asrcs = groups.map((g) => {
    const a = new EncodedAudioPacketSource(pcm)
    output.addAudioTrack(a, { name: g.length === 2 ? 'CH1/CH2' : `CH${g[0] + 1}` })
    return a
  })
  await output.start()

  const bps = s.bytesPerSample
  const total = s.packages.length
  const dur = 1 / fps
  let samplesSoFar = 0
  for (let f = 0; f < total; f++) {
    if (opt.signal?.aborted) {
      await output.cancel()
      throw new DOMException('aborted', 'AbortError')
    }
    const p = s.packages[f]
    // picture and its sound elements sit next to each other: one read
    const end = p.audio.length ? Math.max(...p.audio) + p.audioLen : p.pic + p.picLen
    const blob = await src.read(p.pic, end - p.pic)
    const pic = blob.subarray(0, p.picLen)
    const ts = (p.pts * s.fpsDen) / s.fpsNum
    await vsrc.add(
      new EncodedPacket(pic, p.key || f === 0 ? 'key' : 'delta', ts, dur),
      f === 0
        ? {
            decoderConfig: {
              codec: s.video.codecString,
              codedWidth: s.video.width,
              codedHeight: s.video.height,
            },
          }
        : undefined,
    )
    if (groups.length) {
      const nSamples = Math.floor(p.audioLen / bps)
      const ats = samplesSoFar / 48000
      const adur = nSamples / 48000
      for (let gi = 0; gi < groups.length; gi++) {
        const g = groups[gi]
        const out = new Uint8Array(nSamples * bps * g.length)
        for (let ci = 0; ci < g.length; ci++) {
          const a = blob.subarray(p.audio[g[ci]] - p.pic, p.audio[g[ci]] - p.pic + nSamples * bps)
          const stride = bps * g.length
          for (let i = 0, o = ci * bps; i < a.length; i += bps, o += stride) {
            for (let b = 0; b < bps; b++) out[o + b] = a[i + b]
          }
        }
        await asrcs[gi].add(
          new EncodedPacket(out, 'key', ats, adur),
          f === 0 ? { decoderConfig: { codec: pcm, numberOfChannels: g.length, sampleRate: 48000 } } : undefined,
        )
      }
      samplesSoFar += nSamples
    }
    if (opt.progress && f % 12 === 0) opt.progress('mux', f / total)
  }
  await output.finalize()
  opt.progress?.('mux', 1)
}

export function describe(s: ScanResult) {
  const fps = s.fpsNum / s.fpsDen
  return {
    frames: s.packages.length,
    fps: s.fpsDen === 1 ? `${s.fpsNum}` : (fps).toFixed(3),
    durationSec: s.packages.length / fps,
    video: s.video,
    audioChannels: s.channels,
    audioBits: s.bytesPerSample * 8,
    channelsWithSignal: s.channelHasSignal.flatMap((v, i) => (v ? [i + 1] : [])),
    droppedPackages: s.droppedPackages,
    resyncs: s.resyncs,
  }
}
