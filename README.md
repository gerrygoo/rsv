# rsv

Recover interrupted Sony recordings (`.RSV`) into a playable MOV, in the browser.
Nothing is uploaded. Live at https://rsv.ggo.blue.

## What it handles

The MXF-style RSV left by Sony's XAVC cinema bodies (FX6, FX9, FR7, Burano) when a take is
cut by power loss or a pulled card. That file is an MXF body with no header metadata and
no index: a bare run of frame-wrapped KLV content packages (system item, one H.264/HEVC
access unit, one PCM element per audio channel, Sony realtime metadata, fill).

`src/lib/rsv.ts` walks those packages (pass 1), then streams the original picture and
sound into a QuickTime MOV with [Mediabunny](https://mediabunny.dev) (pass 2). Video is
copied bit-for-bit; no re-encode. A 10.5 GB 4K XAVC-I clip takes ~20 s.

Track layout: CH1+CH2 as one stereo track, plus any other channel that carries signal as
its own mono track.

Not handled: the MP4-style RSV from a7 / FX3 / FX30 bodies (an MP4 missing its `moov`),
and X-OCN RAW.

## Output

- Chrome / Edge: the File System Access save dialog; the MOV streams straight to disk.
- Firefox / Safari: built in the Origin Private File System, then downloaded. Needs the
  output size free (twice, briefly).

## Develop

```bash
nvm use
npm install
npm run dev
npm run cli -- CLIP.RSV [OUT.mov]   # same library under Node, for big-file testing
```

Pushing to `main` deploys to GitHub Pages (`.github/workflows/deploy.yml`).
