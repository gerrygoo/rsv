<script lang="ts">
  import { blobSource, describe, detectKind, mux, scan, RsvError, type ScanResult } from './lib/rsv.ts'
  import { pickTarget, hasSavePicker, clearOpfs } from './lib/save.ts'

  type Phase = 'idle' | 'scanning' | 'ready' | 'saving' | 'done' | 'error'

  let phase = $state<Phase>('idle')
  let file = $state<File | null>(null)
  let result = $state<ScanResult | null>(null)
  let progress = $state(0)
  let error = $state<string | null>(null)
  let dragging = $state(false)
  let elapsed = $state(0)
  let savedVia = $state<'picker' | 'opfs' | null>(null)
  let controller: AbortController | null = null

  const info = $derived(result ? describe(result) : null)
  const outName = $derived(file ? file.name.replace(/\.rsv$/i, '') + '.mov' : 'recovered.mov')
  const outBytes = $derived(
    result
      ? result.packages.reduce((n, p) => n + p.picLen, 0) +
          result.packages.length *
            (result.packages[0]?.audioLen ?? 0) *
            Math.min(2, result.channels) +
          (result.packages[0]?.audioLen ?? 0) *
            result.packages.length *
            result.channelHasSignal.slice(2).filter(Boolean).length
      : 0,
  )

  const fmtBytes = (b: number) => (b >= 1e9 ? (b / 1e9).toFixed(2) + ' GB' : (b / 1e6).toFixed(1) + ' MB')
  const fmtDur = (s: number) => {
    const m = Math.floor(s / 60)
    const r = s - m * 60
    return `${m}:${r.toFixed(2).padStart(5, '0')}`
  }

  async function load(f: File | null | undefined) {
    if (!f || phase === 'scanning' || phase === 'saving') return
    file = f
    result = null
    error = null
    progress = 0
    savedVia = null
    phase = 'scanning'
    controller = new AbortController()
    try {
      const src = blobSource(f)
      const kind = await detectKind(src)
      if (kind === 'mp4')
        throw new RsvError(
          'This is the MP4-style RSV written by a7 / FX3 / FX30 bodies. Only the MXF-style one (FX6, FX9, FR7, Burano) is supported for now.',
        )
      if (kind !== 'mxf') throw new RsvError("This doesn't look like a Sony RSV file.")
      result = await scan(src, (_, p) => (progress = p), controller.signal)
      phase = 'ready'
    } catch (e) {
      fail(e)
    }
  }

  async function save() {
    if (!file || !result) return
    error = null
    let target
    try {
      target = await pickTarget(outName, outBytes)
    } catch (e) {
      if ((e as DOMException).name === 'AbortError') return // dialog dismissed
      fail(e)
      return
    }
    phase = 'saving'
    progress = 0
    controller = new AbortController()
    const t0 = performance.now()
    try {
      await mux(blobSource(file), result, target.writable, {
        progress: (_, p) => (progress = p),
        signal: controller.signal,
      })
      await target.finish()
      savedVia = target.kind
      elapsed = (performance.now() - t0) / 1000
      phase = 'done'
    } catch (e) {
      await target.abort()
      if ((e as DOMException).name === 'AbortError') {
        phase = 'ready'
        return
      }
      fail(e)
    }
  }

  function fail(e: unknown) {
    console.error(e)
    error = e instanceof Error ? e.message : String(e)
    phase = 'error'
  }

  function reset() {
    controller?.abort()
    phase = 'idle'
    file = null
    result = null
    error = null
    clearOpfs()
  }

  function onDrop(e: DragEvent) {
    e.preventDefault()
    dragging = false
    load(e.dataTransfer?.files[0])
  }
</script>

<main>
  <header>
    <h1>rsv</h1>
    <p class="tag">Recover interrupted Sony recordings. Runs in your browser; nothing is uploaded.</p>
  </header>

  {#if phase === 'idle' || phase === 'error' || !file}
    <label
      class="drop"
      class:dragging
      ondragover={(e) => {
        e.preventDefault()
        dragging = true
      }}
      ondragleave={() => (dragging = false)}
      ondrop={onDrop}
    >
      <input type="file" accept=".rsv,.RSV" onchange={(e) => load((e.target as HTMLInputElement).files?.[0])} />
      <span class="big">Drop a .RSV here</span>
      <span class="sub">or click to browse. FX6, FX9, FR7, Burano (XAVC MXF)</span>
    </label>
  {/if}

  {#if error}
    <p class="error">{error}</p>
  {/if}

  {#if file && phase !== 'idle' && phase !== 'error'}
    <section class="card">
      <div class="row head">
        <span class="name">{file.name}</span>
        <span class="muted">{fmtBytes(file.size)}</span>
      </div>

      {#if phase === 'scanning'}
        <div class="status">Reading frames… {(progress * 100).toFixed(0)}%</div>
        <div class="bar"><i style="width:{progress * 100}%"></i></div>
      {/if}

      {#if info && result}
        <dl>
          <dt>Duration</dt>
          <dd>{fmtDur(info.durationSec)} · {info.frames.toLocaleString()} frames · {info.fps} fps</dd>
          <dt>Video</dt>
          <dd>
            {info.video.codec === 'avc' ? 'H.264' : 'HEVC'} {info.video.profile} · {info.video.width}×{info.video.height} ·
            {info.video.chroma} {info.video.bitDepth}-bit
          </dd>
          <dt>Audio</dt>
          <dd>
            {#if info.audioChannels === 0}
              none
            {:else}
              {info.audioChannels} ch · {info.audioBits}-bit PCM ·
              {#if info.channelsWithSignal.length}
                signal on CH{info.channelsWithSignal.join(', CH')}
              {:else}
                <span class="warn">silent in the source</span>
              {/if}
            {/if}
          </dd>
          {#if info.droppedPackages || info.resyncs}
            <dt>Damage</dt>
            <dd>{info.droppedPackages} incomplete frame(s) dropped · {info.resyncs} resync(s)</dd>
          {/if}
          <dt>Output</dt>
          <dd>{outName} · ~{fmtBytes(outBytes)} · lossless copy, no re-encode</dd>
        </dl>

        {#if phase === 'ready'}
          <div class="actions">
            <button class="primary" onclick={save}>Save MOV</button>
            <button onclick={reset}>Pick another</button>
          </div>
          {#if !hasSavePicker()}
            <p class="note">
              This browser can't write straight to a file, so the MOV is built in its private storage first, then
              downloaded. That needs ~{fmtBytes(outBytes)} free twice over. Chrome or Edge avoid that.
            </p>
          {/if}
        {:else if phase === 'saving'}
          <div class="status">Writing MOV… {(progress * 100).toFixed(1)}%</div>
          <div class="bar"><i style="width:{progress * 100}%"></i></div>
          <div class="actions"><button onclick={() => controller?.abort()}>Cancel</button></div>
        {:else if phase === 'done'}
          <p class="ok">
            Done in {elapsed.toFixed(0)} s. {savedVia === 'opfs'
              ? 'Your download should have started.'
              : `Saved as ${outName}.`}
          </p>
          <p class="note">
            The picture is untouched, so S-Log footage still looks flat until you grade it or apply a LUT.
          </p>
          <div class="actions"><button onclick={reset}>Recover another</button></div>
        {/if}
      {/if}
    </section>
  {/if}

  <footer>
    <details>
      <summary>How it works</summary>
      <p>
        When a Sony cinema camera loses power mid-take, the card keeps the clip as a <code>.RSV</code>: the MXF frames
        were written, but the header and index that make it a playable file never were. This page walks those frames,
        then rewraps the original video and audio into a QuickTime MOV without re-encoding anything. Your file never
        leaves your computer.
      </p>
      <p>
        The MP4-style RSV from a7 / FX3 / FX30 bodies is a different format and isn't handled yet.
      </p>
    </details>
  </footer>
</main>

<style>
  main {
    width: min(640px, 100%);
    padding: 48px 16px;
    display: flex;
    flex-direction: column;
    gap: 20px;
  }
  header h1 {
    font-size: 1.6rem;
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .tag {
    color: #888;
    margin-top: 4px;
    font-size: 0.95rem;
  }
  .drop {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 8px;
    height: 220px;
    border: 2px dashed #444;
    border-radius: 12px;
    cursor: pointer;
    text-align: center;
    padding: 24px;
    transition: border-color 0.2s, background 0.2s;
  }
  .drop:hover,
  .drop.dragging {
    border-color: #888;
    background: rgba(255, 255, 255, 0.04);
  }
  .drop input {
    display: none;
  }
  .big {
    font-size: 1.05rem;
    color: #ccc;
  }
  .sub {
    font-size: 0.8rem;
    color: #666;
  }
  .card {
    border: 1px solid #262626;
    border-radius: 12px;
    padding: 18px;
    display: flex;
    flex-direction: column;
    gap: 14px;
    background: #151515;
  }
  .row {
    display: flex;
    justify-content: space-between;
    gap: 12px;
    flex-wrap: wrap;
  }
  .name {
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  .muted,
  dt {
    color: #777;
  }
  dl {
    display: grid;
    grid-template-columns: max-content 1fr;
    gap: 6px 16px;
    font-size: 0.9rem;
  }
  dd {
    color: #ccc;
  }
  .status {
    font-size: 0.85rem;
    color: #aaa;
  }
  .bar {
    height: 6px;
    background: #262626;
    border-radius: 3px;
    overflow: hidden;
  }
  .bar i {
    display: block;
    height: 100%;
    background: #8a8aff;
    transition: width 0.2s;
  }
  .actions {
    display: flex;
    gap: 10px;
  }
  button {
    font: inherit;
    font-size: 0.9rem;
    padding: 7px 14px;
    border-radius: 6px;
    border: 1px solid #333;
    background: none;
    color: #ccc;
    cursor: pointer;
  }
  button:hover {
    border-color: #555;
  }
  button.primary {
    background: #e0e0e0;
    color: #111;
    border-color: #e0e0e0;
    font-weight: 600;
  }
  .note {
    font-size: 0.8rem;
    color: #777;
  }
  .ok {
    color: #9bd69b;
  }
  .warn {
    color: #d6b46b;
  }
  .error {
    color: #e08a8a;
    font-size: 0.9rem;
  }
  footer {
    font-size: 0.85rem;
    color: #777;
  }
  footer summary {
    cursor: pointer;
    color: #999;
  }
  footer p {
    margin-top: 8px;
    line-height: 1.5;
  }
  code {
    color: #aaa;
  }
  @media (max-width: 480px) {
    dl {
      grid-template-columns: 1fr;
    }
    dt {
      margin-top: 6px;
    }
  }
</style>
