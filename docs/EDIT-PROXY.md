# Source-clock edit proxy

This is a disposable editor preview, not a final export. Originals, cached words,
creator edits, downloads and completed renders are never modified or removed.
No transcription, semantic model, face analysis or paid provider is called.

## Contract

- `capabilities.editProxy: 1` requires configured worker bearer authentication.
- `POST /api/edit-proxies` accepts only `clipFilename` and optional boolean `retry`.
- `GET /api/edit-proxies/:jobId` reads status without preparing or downloading.
- `GET /api/edit-proxies/:jobId/preview.mp4` requires bearer authentication and
  supports HTTP byte ranges. No credential is accepted in the URL.
- A job's `jobId` identifies a source filename and filesystem version. Its
  `proxy.id` identifies validated content. These are intentionally different.
- Ready metadata includes version, width, height, 30fps, duration, original source
  duration and byte size. Filenames are worker-internal and must be stripped by
  the creator-authenticated application bridge.

## Encoding and budget

H.264 Main, YUV420p, at most 540px wide and 1920px tall, never upscaled. Fixed 30fps,
GOP 15, minimum key interval 15, scene-cut insertion disabled, no B frames,
faststart. Audio remains source-aligned AAC. A short audio-only tail gets the
same frozen final image as native playback. Source-to-proxy duration error
greater than 120ms is rejected.

One encoder thread, one active preparation, at most 16 waiting and 128 in-memory
jobs. New work waits while final renders, downloads, face analysis, thumbnails,
live previews or audio samples are busy. Sprite/proxy encoders cannot overlap.
`/api/runtime/queues` includes `editProxies`, including open streaming leases.

Source-content SHA256 cache, four-hour inactivity expiry, 512MiB total, 128MiB per
file. Cache roots may not overlap original media. Cleanup removes only owned
digest folders and stale owned partials; pinned responses cannot be removed.
Preparation timeouts and unavailable/full caches fail explicitly: use Original
or retry. Expired derived files are regenerated on a new explicit POST.

## Verification and rollout

Tests encode real synthetic CFR/VFR sources, compare source-clock decoded pixels
and an audio pulse, inspect actual 0.5s keyframes/no B frames/faststart, prove
content reuse and original preservation, validate auth/ranges, source-version
fences, bounded queues, leases, timeout cleanup, and assembled-worker restart.

This worker change alone does not switch the application's preview decoder or
claim an iPhone latency improvement. The app must advertise a Proxy/Original
choice, preserve its source clock across changes, default to Proxy on phones,
and continue to export from the original. Browser and published-iPhone gates
remain separate.
