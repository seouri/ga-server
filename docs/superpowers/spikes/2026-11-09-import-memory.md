# Import memory: profile of today's importer (Apple Health, 2 GB)

Synthetic export from `tests/fixtures-gen/apple.ts`: 3,650 days, 5.7 M Records, 2.0 GB `export.xml`, 73,001 resources after aggregation.
Child `node src/cli.ts import <dir>` against a temp SQLite store served by the test process; macOS, Node 26.13 (Linux figure from `node:26.13.0-alpine`).
RSS sampled by `tests/memory.ts` (`ps -o rss=` every 200 ms); phases by a scratch copy of `importAppleHealth` logging `process.memoryUsage()` and the peak RSS within each phase.

## Peak per phase (3,650 days, uncapped)

| Phase | peak RSS in phase | RSS after | heapUsed after |
|---|---|---|---|
| start (modules loaded) | - | 66 MiB | 15 MiB |
| archive (`archiveFolder`) | 307 MiB | 307 MiB | 10 MiB (external 273, arrayBuffers 265) |
| read (`readExport` into Readings/Daily) | 580 MiB | 580 MiB | 320 MiB |
| build (`result()`, mapClinical, mapEcgs) | 826 MiB (1,153 on a second run with snapshots) | 826 MiB | 370 MiB |
| compare (`existing`, empty store) | 826 MiB | 535 MiB | 333 MiB |
| write (`importResources`, 73,001 resources) | about 934 MiB at its start, 129 MiB later | - | - |

Whole-run peak: 826 to 934 MiB (recon: about 950). The write phase is slow against the SQLite store (about 25 MB of db per 3 minutes; still running after 90 minutes, then killed), so a full 3,650-day run takes hours: `GA_BIG_IMPORT=1` is for a patient machine. The 60-day export (about 60 MB, 8 s) peaks at 392 MiB RSS, 365 days (218 MB, 7,301 resources, 112 s for two passes) at 284 MiB; a second import of the same 365 days finds all 7,300 unchanged (compare peak 238 MiB).

Heap caps on today's code (read phase, 3,650 days): `--max-old-space-size=128` out of memory after 117 s, 256 out of memory after 227 s (live 232 MiB and growing; the read phase alone needs about 320 MiB of heap). With the real harness, the 128 MiB run dies with exit -1 (OOM) at 408 MiB RSS, so the big test fails on the exit code, not on the RSS cap.

## Top retainers (heap snapshot, 3,650 days, after read and after build)

Self size by type: strings 272 MiB (269 after build) of 318 MiB; plain objects 23 MiB (33 after build); arrays 11 (14); `Array` objects 7 (9); hidden 4 (5); code 4.
So the retained heap is strings: 131,400 ISO date strings (6 MiB), and tens of thousands of sliced substrings of the XML chunks (the `e="2016-... -0500" ...` attribute runs of 60 KiB, `sourceName`/`device` text), i.e. record attribute values that keep their parent chunk alive, plus the Observation objects held in `Readings.out` and the per-day aggregates in `Daily`. At 365 days the live heap is 41 MiB (strings 36, of which about 12 are module source), so it grows with the export.
Outside the heap: the archive phase holds 265 MiB of ArrayBuffers (whole-file read before streaming), and build adds about 250 MiB of RSS over its heap (young generation and fragmentation).

## Baselines

- Bare `node`: 11 MiB RSS (macOS), 53 MiB (alpine Linux).
- Child with `src/import.ts`, `src/apple/import.ts` and `src/config.ts` loaded: 72 MiB RSS, 17 MiB heap (macOS); 107 MiB RSS (HWM 109), 20 MiB heap (alpine Linux Node 26.13).
- Gateway (`ga-server-ga-gateway-1`, `docker stats --no-stream`, read-only): idle 99 to 107 MiB over several samples. Busy: not measured (that needs load on the owner's running gateway, which this task must not touch).

## Constants

The 512 MB server budget is 190 MiB for gateway plus child. With the gateway at about 104 MiB idle the child gets 86 MiB, but an empty child with the importer loaded is already 107 MiB on Linux (72 MiB on macOS). The 190 MiB split cannot hold even for an empty child on the target OS, before any data. Controller to rule: options are cutting the child baseline (lazy-load the importer modules; the TypeScript stripping loader and `@medplum/*` are most of it), a leaner gateway, or a bigger budget.
Set meanwhile to the budget target: `IMPORT_CHILD_HEAP_MB = 64`, `IMPORT_CHILD_RSS_MB = 86` in `src/limits.ts`. Today's importer fails both by a wide margin.

## After Task 3 (batched importer, heap cap 64 MB, real temp SQLite store)

The 3,650-day export is written in 146 batches of 500. Each 60-minute run was cut off by its time limit; a `skipThrough 101` run reads the whole file and writes batches 102–145, which covers the end-of-read state and the daily, sleep and tail batches.

| Run | Linux VmHWM (node:26.13.0-alpine) | macOS peak RSS (ps) | Peak heapUsed (sampled) |
|---|---|---|---|
| From batch 0, 60 min (batches written: 77 Linux, 83 macOS) | 206 MiB | 235 MiB (archive phase) | 41–43 MiB |
| Whole read + batches 102–145 | 257 MiB (tail writes; 185 at end of read) | 218 MiB | 41 MiB (34 at end of read) |

- The 64 MB heap cap holds for the whole read, with no out-of-memory error. The live heap is about 15–20 MiB while reading readings and about 33 MiB at the end of the read, which is 10 years of daily state plus the reading-key set.
- RSS sits far above `IMPORT_CHILD_RSS_MB = 86`. Two things cause it:
  - the empty-child baseline is 107 MiB;
  - V8's young generation and code space sit outside `--max-old-space-size` (heapTotal up to 93 MiB).
- The constants are unchanged; Task 5's worker-thread measurement decides them.
- Time: the engine's per-Observation `code`+`date` content-match search takes 81% of request time and slows from about 1.4 to about 75 ms per call as the store grows. Batch time goes from 13 s to 88 s, so a full 2 GB import still takes hours.

### Retained heap per year (fix round 1)

The synthetic export now writes sleep as watchOS 9+ does: one in-bed span and 35 stage segments a night (Core, Deep, Core, REM, Awake), about 1,570 Records a day. Below is the heap that the read keeps alive across the whole export (the `Readings` key set plus all `Daily` state). It is measured as heapUsed with both objects held minus heapUsed after they are released, each after a full GC, with heap cap 64 and America/New_York.

| Export | Before (sleep intervals with four strings each) | After (instants, shared offset/source/stage strings) |
|---|---|---|
| 365 days (10,220 asleep and 365 in-bed intervals, 5,110 reading keys) | 4.7 MiB | 2.6 MiB |
| 1,095 days | 14.7 MiB (4.9 MiB/yr) | 7.6 MiB (2.5 MiB/yr) |

At this rate, 10 years keep about 25 MiB live on top of the working set of a batch (15–20 MiB measured). The 2 GB runs above used the earlier four-segment sleep shape; they were not repeated for this change.

## Task 5: the import in a worker thread inside the gateway

Setup: a gateway stand-in loads `src/gateway/server.ts` and runs one `import_file` job (`startJob`, unzip, archive, batched import) in a worker with `resourceLimits` {old 64 MB, young as below}. Export: the 365-day synthetic export from `tests/fixtures-gen/apple.ts` (218 MB `export.xml`, 7 MB zip, 7,300 resources). Environment: `node:26.13.0-alpine`, store in a second container.
- The cgroup peak is from `docker stats` sampled about every second, as in the recon; idle it reads 104 MiB, like the real gateway.
- RssAnon and VmHWM are from `/proc/self/status`. VmHWM includes about 70 MiB of file-backed pages (the node binary and ICU), so it is not the container's figure.

| young MB | batch | cgroup peak (docker stats) | VmHWM | peak RssAnon | RssAnon before batch 0 | time |
|---|---|---|---|---|---|---|
| idle (no job) | - | 104 MiB | 169 | 99 | - | - |
| default | 900 | 247 | 353 | - | - | 187 s |
| 16 | 500 | 191 | 282 | - | - | 123 s |
| **8** | **500** | **174 / 175 (two runs)** | 249 / 272 | 170 | 153 | 119-158 s |
| 8 | 250 | 180 | 255 | 170 | 151 | 117 s |
| 16 | 250 | 196 | 273 | 187 | 163 | 117 s |

- Chosen: `IMPORT_WORKER_HEAP_MB = 64` and `IMPORT_WORKER_YOUNG_MB = 8`, with the Apple batch size kept at 500.
  - Whole gateway at its peak: 175 MiB, within 190.
  - The import's increment over the idle gateway: about 71 MiB, within `IMPORT_WORKER_RSS_MB = 86`.
- The young generation is what the cap was missing. V8's default young generation (semi-spaces) sits outside `maxOldGenerationSizeMb` and cost about 70 MiB here.
- Smaller batches did not help: 250 gave the same or more, because the per-batch working set is small next to the fixed costs.
- The peak by phase:
  - Most of the peak comes before the first batch is written: 153 of 170 MiB RssAnon, during the unzip, the streamed archive upload and the read.
  - Part of that is off-heap (zlib and tar buffers, streams), which `resourceLimits` does not cap.
  - The batches add about 17 MiB on top.
- The worker's own baseline is small next to a child process: the worker's isolate and modules sit inside the figures above, with no second node binary or second set of `@medplum/*` code.
- Not measured here: the 3,650-day (2 GB) export through the worker. The read's retained daily state grows about 2.5 MiB a year (see above), so expect about 20 MiB more at 10 years. Task 7's whole-server run is the gate (Ruling 7).
- Too-small caps: with `maxOldGenerationSizeMb: 2`, V8 aborts the whole process while creating the worker's isolate. That is a fatal error, not `ERR_WORKER_OUT_OF_MEMORY`. With 8 MB the worker runs out of memory cleanly while loading modules, and the gateway lives on (tested).

## Task 6: Epic EHI and C-CDA through the worker

Setup as in Task 5: the gateway stand-in (now `tests/import-memory-host.ts`) runs one `import_file` job on a zipped upload in a worker with
`resourceLimits` {old 64, young 8}, store in a second container, `node:26.13.0-alpine`. Exports: `tests/fixtures-gen/ehi.ts`, every
fixture table's rows times the factor (new ids, dates a day earlier per copy), each copy with a 60 KB RTF note (distinct text per copy),
a 30 KB plain-text note and a 15 KB RTF message. The zip is small (synthetic text compresses well); the unzipped bytes are below.

| Export | Importer | status | records | time | idle anon | peak anon (increment) | docker stats peak |
|---|---|---|---|---|---|---|---|
| factor 900, 102 MB (45 MB tables, 56 MB Rich Text; 2,700 notes, 1,800 messages) | before Task 6 (80207ab, one batch) | failed: out of memory, 3 attempts | - | 9 s | 96 | 226 | 201 |
| same | batched, 4 MB document batches | done | 27,904 created | 206 s | 97-102 | 183, 201, 203 | 192, 200, 182 |
| same | + 1 MB document batches | done | 27,904 | ~180 s | 98-99 | 192, 184 | 188, 192 |
| same | + reused read buffer, sparse rows (committed) | done | 27,904 | 181 s | 100 | 185 (85) | 183 |
| same, distinct notes (every Rich Text file stored) | committed | done | 28,803 | 184-198 s | 98-101 | 194 (96), 180 (79) | 187, 192 |
| factor 4500, 512 MB (224 MB tables, 281 MB Rich Text; 13,500 notes, 9,000 messages) | committed | done, 0 invalid | 139,504 created | 1,306 s | 99 | 221 (122) | 258 |

- The peak is always before the first batch is committed: after the archive upload, while the concept-learning pre-pass reads every
  record table and the first batch is linked. From there on the batches stay below it (notes and messages included).
- It grows with the export: anon 180-194 at 102 MB, 221 at 512 MB. Worker heap (V8 used, macOS) at the same point: 32 MB at 102 MB,
  43 MB at 512 MB; without the pre-pass 31 MB, but the records batches then reach 43-44 MB at 512 MB anyway (38 at 102 MB). The heap
  stays under the 64 MB cap (no out-of-memory at 512 MB); what grows is how far V8 lets it grow before collecting, plus the per-key
  indexes (O(visits, orders, doses, answer sets)) of the mapper in progress.
- Against the targets (Ruling 7): 102 MB is at the line (docker stats 183-192 vs 190; increment 79-96 vs 86); 512 MB is over
  (258 / 122). Task 7's whole-server run is the gate.
- Per document batch: 4 MB of JSON per batch put the notes phase at 55 MB used heap; 1 MB keeps it at about 33.
- One note: a single 5 MB RTF note imports (its text attachment is then rejected by the store as invalid, as before Task 6); a 10 MB
  one runs the worker out of memory (the RTF is read whole and converted to text and base64).

C-CDA (one document converted whole by the vendored converter, which builds the full tree): the largest fixture (`ccda-epic-style.xml`,
40 KB) imports. Synthetic Health Summaries (the fixture's entries repeated with new ids; dense entries only, so a narrative-heavy
document may fall at another size): 2.5 MB and 3.7 MB import (Linux 3.7 MB: anon 188, docker 192, 123 s); 4.9 MB, 6.1 MB and 49 MB
run the worker out of memory (Linux 4.9 MB confirmed). Converting 6 MB retains about 32 MB (18 MB tree, 14 MB bundle).

## Task 7: the whole server under 512 MB

Setup: the repo's `compose.yaml` run as a separate project (`ga-t7`) with `--profile sqlite`, only `ga-store`, `ga-sync` and
`ga-gateway` (`--no-deps`), a throwaway `.ga` (SQLite store) and its own ports; `GA_PUBLIC_URL` set so `/mcp` is on. Everything
went through the gateway's HTTP surface as a chat app does: OAuth (the owner signed in with an owner cookie signed by the
throwaway gateway's `cookie.key`, as the gateway tests do, which skips the passkey), `upload_link`, the upload page,
`import_file`, `import_status` every minute and `health_summary` every 5 minutes. Memory: `docker stats` about every 2 s (summed
per sample) and each container's cgroup `memory.stat` (anon, file, kernel) and `memory.peak` every 10 s; `docker events` for
oom/die/start. Exports: the 3,650-day synthetic Apple export (5.73 M Records, 2.2 GB `export.xml`, 71 MB zip) and the factor-4500
synthetic EHI export (512 MB, 12.8 MB zip), both regenerated with today's generators. TZ America/New_York. Docker Desktop on macOS
(Linux VM, cgroup v2), `node:26.13.0-alpine`.

### Uncapped run (for the split)

Peaks of anon + kernel (what a cap cannot reclaim; `docker stats` and `memory.peak` also count page cache, which the unzip and
archive fill with gigabytes and a cap reclaims):

| Container | Apple 2 GB: peak | Apple: steady (batches) | EHI 512 MB: peak |
|---|---|---|---|
| ga-store | 196 (boot only) | 130-143 | 232 |
| ga-sync | 108 (boot only) | 77 | 107 |
| ga-gateway | 241 (unzip, archive, read) | 173-191 | 511 (see `health_summary` below) |
| max simultaneous sum (anon) | 432 | | 778 |

The per-container peaks add to 545 for Apple: they don't coincide (boot vs. import), but a per-container cap has to hold each one.
Boot probes (store and sync alone, empty store, capped): the store is OOM-killed in a loop at 150, boots at 180 once and with two
restarts at 200, and cleanly at 220 (peak 211); sync is OOM-killed at 60-80, runs at 90 pinned at the cap, and at 100 peaks 96-97.

**Split** (fixed before any capped run): store 220, sync 100 (their reliable boot), gateway the remainder, 192; `memswap_limit`
equal to `mem_limit` (no swap). Predicted: the gateway's uncapped 241 is over 192, so it might be OOM-killed in the read phase.

### Apple Health 2 GB, capped, one gateway restart: fails at batch 102 of 146

Uploaded, started with `import_file`, `docker restart` of the gateway after batch 10. Timeline:
- The restart: the gateway logged "resuming 1 import", `import_status` showed the job running (attempts 1), batches went on
  from 11. The first read fit (about 158 anon, not 233: under the cap V8 keeps less); the re-read after a restart ends near 173.
- Batches ran at 166 + 7 (anon + kernel) in the gateway, 120-168 in the store, 77-82 in sync. `docker stats` summed per sample:
  max 388 MiB over 6,514 samples (with per-container caps the sum cannot pass 512; what decides is the kills).
- The gateway was OOM-killed five times, store and sync never:
  1. 12:23, right after batch 91 was committed, building batch 92 (in under 10 s from 173). Restarted, resumed, re-read, and
     batch 92 onwards were committed.
  2. 14:38, right after batch 101 was committed, building batch 102, the first batch after the readings (the read's end state,
     10 years of daily data, plus that batch).
  3-5. 14:45, 14:52, 14:59: each resumed attempt re-read the export, climbed to 173 by the end of the read and was killed
     building batch 102 again. After the third attempt in a row without progress the job ended **failed** with the plain message
     ("GA stopped during each of the last 3 attempts, most likely out of memory: ..."), root kept, gateway answering.
- Kills 2-5 are deterministic (same point, four attempts); kill 1 did not recur on the redo of batch 92 (a marginal transient;
  the 10 s `docker exec` sampler runs inside the capped cgroup). No kill overlapped the parallel EHI runs. The restarts after
  kills 2-5 loaded the plain-message change (committed mid-run); it touches only the failure message.
- Integrity of what was written: 51,000 Observations in the store = the summed report's created = 102 x 500 (every uncapped
  batch was 500); no duplicate identifiers; `pending` cleared; no records from batch 102 on. The uncapped run of the same export:
  done, 73,000 created, 0 invalid, no duplicate identifiers, 5,309 s.
- `health_summary` answered all 65 calls (5-minute interval, through every restart), from 141 ms to 65 s.
- Slow under the caps: the store's page cache is squeezed to about 96 MB (36 M file refaults) against a database of several
  hundred MB, so batches went from about 1.5 min uncapped to 8-17 min, and the run took 5.5 h to batch 101. Follow-up, not fixed
  here (Ruling 16): store write and search speed with a small page cache.

So the 2 GB Apple import does not fit a 192 MiB gateway: its steady batches leave about 19 MiB of headroom and the transition
to the daily batches needs more. With the store and sync booting as they do today, 192 is what the gateway gets of 512 (store 211 at boot, sync about 97, both falling to 130-168 and 77-82 later).

### Epic EHI, 512 MB (factor 4500), capped: fails

Run as an `import_file` job under the same caps, with `health_summary` held back during the job (it is measured separately,
below). The gateway was OOM-killed by the kernel three times, about 40 s into each attempt: in the concept-learning pre-pass,
before the first batch (anon about 155 at the last 10 s sample before each kill, against 192). Each kill takes the whole gateway
down (Docker restarts it at once); on the third restart `resumeJobs` marks the job failed (attempts are counted before each
start, so a kill counts), with no records written but the archive. No loop: the job stays failed and the gateway keeps
answering. That run said only "stopped 3 times in a row"; a failure with no recorded error (every attempt ended with GA itself)
now gives the plain message, and a second run with the same caps ended with it: "GA stopped during each of the last 3 attempts,
most likely out of memory: too large to import within this server's memory; import it with `ga import` on a computer with more
memory" (the worker's own out-of-memory error gives the same advice with its heap limit). Store and sync were not killed; one
`health_summary` after each job answered (127-144 ms). Uncapped, the same job is done in 1,406 s, 144,003 created, 0 invalid, no
duplicate identifiers (Task 6's 139,504 is the same export without distinct Rich Text: the difference is factor - 1). So Ruling 13's
question is answered: the pre-pass peak (Task 6: 258 in `docker stats`) does not fit a 192 MiB gateway even with the store idle.

`health_summary` on that record (uncapped run): each call took the gateway from about 147 to 391, then 420-440, then about 480
MiB anon, and V8 kept it. Its labs, problems, medications and immunizations are read whole; factor 4500 makes 13,500 problems,
far more than a real record, but the growth is with the record and unbounded. On the Apple record (vitals only) the calls left
the gateway flat. Node sizes its default heap from the container's cap (262 MiB under a 200 MiB cap, above the cap), so a big
`health_summary` under the cap would be a container kill too.

### Summary and follow-ups

The binding gate (Ruling 15: per-container caps summing to 512, no OOM kill) fails for both exports with this split: store 220,
sync 100, gateway 192. What holds: no duplicate or lost records across five kills and a restart; a job that cannot progress ends
failed with a plain message instead of looping; the store, sync and the read tools stay up. Follow-ups for the controller (not
changed here, Ruling 16):
- Boot cost of store (211) and sync (about 97) leaves the gateway 192; both fall to well under that once running.
- The gateway's headroom at the end of a 10-year Apple read (173 of 192) and EHI's concept-learning pre-pass.
- `health_summary` memory grows with the record (EHI: up to about 480 MiB in the gateway); Node's default heap limit under a cap
  is above the cap, so such a call is a container kill, not a JS error.
- Store speed with a small page cache (above).

## Round 2, step 1: store startup with trimmed definitions (2026-12-11)

gannet 0.4.0 loads trimmed copies of the base StructureDefinitions (7.4 MB instead of 35 MB; same `@medplum/core` type schemas,
checked by gannet's `test/trim-definitions.test.ts`). Method: `node:26.13.0-alpine`, one container per run, `serveStore` with GA's
options (`GA_STORE_TYPES`, `metaCompartment`, 2 GB Binary limit, `--max-old-space-size=192`, as compose starts `ga-store`), empty
temp store, figures read once `/healthz` answers 200; two runs each.

| gannet | container `memory.peak` | VmHWM | VmRSS after start | RssAnon after start |
|---|---|---|---|---|
| 0.3.0 (registry) | 250, 252 MiB | 268-271 | 172-176 | 105-109 |
| 0.4.0 build | 99, 102 MiB | 148-151 | 147-150 | 80-84 |

- The startup peak the 512 MB split had to reserve for the store falls by about 150 MiB by the container's own count (`memory.peak`,
  the figure the Task 7 boot probes used), about 120 MiB by VmHWM (which also counts about 70 MiB of the node binary's file pages).
- Not measured here: the store's peak with the owner-sized record under GA's heavy reads (about 240 in Task 7's notes) and the boot
  of a store with data (reindex or new SQL indexes on open). The next step re-runs the whole-server split with this in place.

## Round 2, step 2: the whole server under 512 MB with gannet 0.4.0 (2026-12-11)

Same setup as Task 7: the repo's `compose.yaml` as a separate project (`ga-t8`, a copy of main at b189c42 with its own `.env`,
ports and empty `.ga`), only `ga-store`, `ga-sync` and `ga-gateway` (`--no-deps`), `GA_PUBLIC_URL` set, everything through the
gateway as a chat app (OAuth with a signed owner cookie, `upload_link`, the upload page, `import_file`, `import_status` every minute,
`health_summary` every 5 minutes). The 3,650-day synthetic Apple export regenerated (5.73 M Records, 2.2 GB `export.xml`, 71 MB
zip). TZ America/New_York. Memory read every 10 s from a helper container outside the capped cgroups (anon, kernel, file,
`memory.peak` from the VM's cgroup files), so the sampler is not charged to what it measures (Task 7's `docker exec` sampler was).

Uncapped run (for the split): done in 21 min (Task 7: 88 min; gannet 0.3.0's indexes), 73,000 created, 0 invalid. Peaks of
anon + kernel:

| Container | Task 7 (gannet 0.1) | now (0.4.0) |
|---|---|---|
| ga-store | 196 (boot) | 134 (batches); boot with the full record: `memory.peak` 105 |
| ga-sync | 108 | 111 |
| ga-gateway | 241 | 190 |

Boot probes under the caps (four boots each, store with the 73,000-record database): store `memory.peak` 69-73, sync pinned at its
100 cap as in Task 7, no OOM kill.

**Split**: store 150 (its 134 batch peak plus margin), sync 100 (as Task 7), gateway the remainder, 262; `memswap_limit` equal.

**Apple Health 2 GB, capped, one gateway restart after batch 10: passes.** Done in 20 min, 146 of 146 batches, 73,000 created,
0 invalid; the store holds 73,000 Observations, none tagged possible-duplicate. The restart: "resuming 1 import", `attempts` 1,
then on from batch 11. No OOM kill in any container (`memory.events` `oom_kill 0`, `docker events`: only the planned restart).
Peaks of anon + kernel under the caps: store 128 of 150, sync 81 of 100, gateway 184 of 262; largest simultaneous sum 387.
`health_summary` answered every call, 0.5 to 2 s. No slowdown under the caps (Task 7: 5.5 h to batch 101).

**Epic EHI 512 MB (factor 4500), same split: passes.** Uncapped first (anon + kernel; `health_summary` held back during the job,
then three calls): the gateway peaked at 244 in the first 90 s (unzip, archive and the concept-learning pre-pass), 183 in the
batches and 215 under `health_summary` (Task 7: 258 and up to about 480); the store 193 in the batches and 241 under
`health_summary`; done in 19 min, 144,003 created, 0 invalid. Capped (store 150, sync 100, gateway 262, `health_summary` every 5
minutes during the job and three times after): done in 19 min, 819 of 819 batches, 144,003 created, 0 invalid, no restart and
no OOM kill (`oom_kill 0` in each container); the store holds 49,502 Observations, 18,002 DocumentReferences, 13,500 Conditions,
none tagged possible-duplicate. Peaks under the caps: store 139 of 150, sync 82 of 100, gateway 193 of 262. `health_summary`
answered every call, 1.7 to 6.2 s. The store's uncapped 241 is garbage V8 had not collected: under its cap it stays at 139.

Margins: the store's 11 MiB under its cap is the smallest (gateway 69, sync 18). `health_summary` reads the lists, labs and
maintenance page by page, so its memory grows with the size of a page and the number of distinct rows, not with the record; a
record much larger than factor 4500 (13,500 problems) was not tried.
