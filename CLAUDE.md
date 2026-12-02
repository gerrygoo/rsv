# CLAUDE.md

## Project

Client-side Sony RSV recovery tool at `rsv.ggo.blue` (GitHub Pages, like `gb` and
`tiles`). No backend: the file never leaves the browser. Core in `src/lib/rsv.ts`
(KLV scan + Mediabunny MOV mux) and `src/lib/sps.ts`; UI in `src/App.svelte`;
`scripts/cli.ts` runs the same library under Node for testing on real 10 GB clips.

## Workflow

Solo developer repo. Push directly to `main`. Do not create pull requests unless
explicitly asked.

## Testing

Real RSVs are 10+ GB, so test the library with `npm run cli` and validate with ffprobe /
`ffmpeg -f framemd5` against the raw essence. Output MOVs differ run to run only in the
mvhd/tkhd/mdhd timestamps.
