/** Minimal H.264 / HEVC SPS parsing: just enough for frame size, codec string and timing. */

export interface VideoInfo {
  codec: 'avc' | 'hevc'
  codecString: string
  profile: string
  width: number
  height: number
  chroma: string
  bitDepth: number
  fullRange: boolean | null
  fpsNum: number // from VUI timing, 0 if absent
  fpsDen: number
  /** H.264 long GOP: what the slice headers need for picture order count. null if intra-only. */
  poc: AvcPocParams | null
}

export interface AvcPocParams {
  log2MaxFrameNum: number
  pocType: number
  log2MaxPocLsb: number
  frameMbsOnly: boolean
  separateColourPlane: boolean
}

class Bits {
  private p = 0
  private b: Uint8Array
  constructor(b: Uint8Array) {
    this.b = b
  }
  u(n: number): number {
    let v = 0
    for (let i = 0; i < n; i++) {
      const byte = this.b[this.p >> 3] ?? 0
      v = v * 2 + ((byte >> (7 - (this.p & 7))) & 1)
      this.p++
    }
    return v
  }
  ue(): number {
    let z = 0
    while (this.u(1) === 0 && z < 32) z++
    return 2 ** z - 1 + this.u(z)
  }
  se(): number {
    const k = this.ue()
    return k & 1 ? (k + 1) / 2 : -k / 2
  }
  skip(n: number) {
    this.p += n
  }
}

function unescape(nal: Uint8Array): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 3 && nal[i - 1] === 0 && nal[i - 2] === 0) continue
    out.push(nal[i])
  }
  return Uint8Array.from(out)
}

const hex2 = (n: number) => n.toString(16).padStart(2, '0').toUpperCase()
const CHROMA = ['4:0:0', '4:2:0', '4:2:2', '4:4:4']
const AVC_PROFILES: Record<number, string> = {
  66: 'Baseline', 77: 'Main', 88: 'Extended', 100: 'High', 110: 'High 10', 122: 'High 4:2:2', 244: 'High 4:4:4',
}

function readVuiTiming(r: Bits, avc: boolean): { fullRange: boolean | null; num: number; den: number } {
  let fullRange: boolean | null = null
  if (r.u(1)) {
    // aspect_ratio_info_present
    if (r.u(8) === 255) r.skip(32)
  }
  if (r.u(1)) r.skip(1) // overscan
  if (r.u(1)) {
    // video_signal_type_present
    r.skip(3)
    fullRange = r.u(1) === 1
    if (r.u(1)) r.skip(24)
  }
  if (r.u(1)) {
    r.ue()
    r.ue()
  }
  if (!avc) return { fullRange, num: 0, den: 0 } // HEVC VUI has more fields before timing; not needed
  if (r.u(1)) {
    const tick = r.u(32)
    const scale = r.u(32)
    // H.264 time_scale counts fields: fps = time_scale / (2 * num_units_in_tick)
    if (tick && scale) return { fullRange, num: scale, den: 2 * tick }
  }
  return { fullRange, num: 0, den: 0 }
}

export function parseAvcSps(nal: Uint8Array): VideoInfo {
  const b = unescape(nal)
  const r = new Bits(b.subarray(1))
  const profileIdc = r.u(8)
  const constraints = r.u(8)
  const level = r.u(8)
  r.ue()
  let chroma = 1
  let bitDepth = 8
  let separateColourPlane = false
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].includes(profileIdc)) {
    chroma = r.ue()
    if (chroma === 3) separateColourPlane = r.u(1) === 1
    bitDepth = r.ue() + 8
    r.ue()
    r.skip(1)
    if (r.u(1)) {
      for (let i = 0; i < (chroma !== 3 ? 8 : 12); i++) {
        if (r.u(1)) {
          const size = i < 6 ? 16 : 64
          let last = 8
          let next = 8
          for (let j = 0; j < size; j++) {
            if (next !== 0) next = (last + r.se() + 256) % 256
            last = next === 0 ? last : next
          }
        }
      }
    }
  }
  const log2MaxFrameNum = r.ue() + 4
  const pocType = r.ue()
  let log2MaxPocLsb = 0
  if (pocType === 0) log2MaxPocLsb = r.ue() + 4
  else if (pocType === 1) {
    r.skip(1)
    r.se()
    r.se()
    const n = r.ue()
    for (let i = 0; i < n; i++) r.se()
  }
  r.ue()
  r.skip(1)
  const wMbs = r.ue() + 1
  const hMap = r.ue() + 1
  const frameMbsOnly = r.u(1)
  if (!frameMbsOnly) r.skip(1)
  r.skip(1)
  let [cl, cr, ct, cb] = [0, 0, 0, 0]
  if (r.u(1)) [cl, cr, ct, cb] = [r.ue(), r.ue(), r.ue(), r.ue()]
  const subW = chroma === 1 || chroma === 2 ? 2 : 1
  const subH = chroma === 1 ? 2 : 1
  const cropX = chroma === 0 ? 1 : subW
  const cropY = (chroma === 0 ? 1 : subH) * (2 - frameMbsOnly)
  const width = wMbs * 16 - cropX * (cl + cr)
  const height = hMap * 16 * (2 - frameMbsOnly) - cropY * (ct + cb)
  let vui = { fullRange: null as boolean | null, num: 0, den: 0 }
  if (r.u(1)) vui = readVuiTiming(r, true)
  const g = vui.num && vui.den ? gcd(vui.num, vui.den) : 1
  // the Intra profiles (constraint_set3 on High 10/4:2:2/4:4:4, and CAVLC 4:4:4) never reorder
  const intraOnly = profileIdc === 44 || ([110, 122, 244].includes(profileIdc) && (constraints & 0x10) !== 0)
  return {
    codec: 'avc',
    codecString: `avc1.${hex2(profileIdc)}${hex2(constraints)}${hex2(level)}`,
    profile: `${AVC_PROFILES[profileIdc] ?? `profile ${profileIdc}`}${profileIdc === 122 && constraints & 0x10 ? ' Intra' : ''}`,
    width,
    height,
    chroma: CHROMA[chroma],
    bitDepth,
    fullRange: vui.fullRange,
    fpsNum: vui.num / g,
    fpsDen: vui.den / g,
    poc: intraOnly
      ? null
      : { log2MaxFrameNum, pocType, log2MaxPocLsb, frameMbsOnly: frameMbsOnly === 1, separateColourPlane },
  }
}

export interface AvcSlice {
  idr: boolean
  intra: boolean // I slice: a random access point (open GOP)
  ref: boolean // nal_ref_idc != 0
  pocLsb: number
}

/** Header of the first slice in an Annex B access unit, up to pic_order_cnt_lsb. */
export function parseAvcSlice(au: Uint8Array, p: AvcPocParams): AvcSlice | null {
  for (let i = 0; i + 3 < au.length; i++) {
    if (au[i] !== 0 || au[i + 1] !== 0 || au[i + 2] !== 1) continue
    const type = au[i + 3] & 0x1f
    if (type !== 1 && type !== 5) continue
    const r = new Bits(unescape(au.subarray(i + 4, i + 4 + 64)))
    r.ue() // first_mb_in_slice
    const sliceType = r.ue() % 5
    r.ue() // pic_parameter_set_id
    if (p.separateColourPlane) r.skip(2)
    r.skip(p.log2MaxFrameNum)
    if (!p.frameMbsOnly && r.u(1)) r.skip(1) // field_pic_flag, bottom_field_flag
    if (type === 5) r.ue() // idr_pic_id
    return { idr: type === 5, intra: sliceType === 2, ref: ((au[i + 3] >> 5) & 3) !== 0, pocLsb: p.pocType === 0 ? r.u(p.log2MaxPocLsb) : 0 }
  }
  return null
}

export function parseHevcSps(nal: Uint8Array): VideoInfo {
  const b = unescape(nal)
  const r = new Bits(b.subarray(2))
  r.skip(4)
  const maxSub = r.u(3)
  r.skip(1)
  // profile_tier_level
  const profileSpace = r.u(2)
  const tier = r.u(1)
  const profileIdc = r.u(5)
  const compat = r.u(32)
  const constraintBytes: number[] = []
  for (let i = 0; i < 6; i++) constraintBytes.push(r.u(8))
  const level = r.u(8)
  const subProfile: boolean[] = []
  const subLevel: boolean[] = []
  for (let i = 0; i < maxSub; i++) {
    subProfile.push(r.u(1) === 1)
    subLevel.push(r.u(1) === 1)
  }
  if (maxSub > 0) for (let i = maxSub; i < 8; i++) r.skip(2)
  for (let i = 0; i < maxSub; i++) {
    if (subProfile[i]) r.skip(88)
    if (subLevel[i]) r.skip(8)
  }
  r.ue()
  const chroma = r.ue()
  if (chroma === 3) r.skip(1)
  let width = r.ue()
  let height = r.ue()
  if (r.u(1)) {
    const [l, rr, t, bb] = [r.ue(), r.ue(), r.ue(), r.ue()]
    const subW = chroma === 1 || chroma === 2 ? 2 : 1
    const subH = chroma === 1 ? 2 : 1
    width -= subW * (l + rr)
    height -= subH * (t + bb)
  }
  const bitDepth = r.ue() + 8
  // codec string per ISO 14496-15 E.3
  let rev = 0
  for (let i = 0; i < 32; i++) rev = (rev << 1) | ((compat >>> i) & 1)
  let cons = constraintBytes.map((x) => x.toString(16).toUpperCase())
  while (cons.length > 1 && cons[cons.length - 1] === '0') cons.pop()
  const space = ['', 'A', 'B', 'C'][profileSpace]
  const codecString = `hvc1.${space}${profileIdc}.${(rev >>> 0).toString(16).toUpperCase()}.${tier ? 'H' : 'L'}${level}.${cons.join('.')}`
  const names: Record<number, string> = { 1: 'Main', 2: 'Main 10', 3: 'Main Still', 4: 'RExt' }
  return {
    codec: 'hevc',
    codecString,
    profile: names[profileIdc] ?? `profile ${profileIdc}`,
    width,
    height,
    chroma: CHROMA[chroma],
    bitDepth,
    fullRange: null,
    fpsNum: 0,
    fpsDen: 1,
    poc: null,
  }
}

function gcd(a: number, b: number): number {
  return b ? gcd(b, a % b) : a
}
