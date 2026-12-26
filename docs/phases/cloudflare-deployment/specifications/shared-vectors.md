# Shared vectors (#146)

Index revisions share Vectorize vectors. A full rebuild uploads only embedding
inputs that have no usable vector, and vectors that nothing uses are deleted by
the scheduled job without a retention period. The local SQLite edition, the
embedding model, and search candidate counts are unchanged.

## Data

| Table            | Content                                                             |
| ---------------- | ------------------------------------------------------------------- |
| `shared_vectors` | One row per stored vector: ID, embedding input key, state, due time |
| `vector_members` | The embedding input key of each chunk of a revision                 |
| `vector_sweep`   | Progress of the search for unused vectors                           |

`embedding_generations.vector_layout` is 1 for revision-based vectors and 2 for
shared vectors. A revision never mixes the two layouts.

- The namespace hashes the vault and the model generation, not the revision.
- The embedding input key hashes the complete embedding descriptor and text.
  Chunks with the same key share one vector, in one revision or in several.
- The vector ID hashes the namespace, the input key and a random incarnation.
  D1 stores the ID before the first upload, so a repeated upload uses the same
  ID. An ID is never used again after its deletion has started.
- Metadata contains the vector ID and the model generation. The vector ID is
  stored in the `chunkId` property because deployed indexes already have a
  metadata index on that property. No text, path or tag is sent.

A vector has one of these states:

| State      | Meaning                                                      |
| ---------- | ------------------------------------------------------------ |
| `pending`  | It must be uploaded, or its upload is not confirmed yet      |
| `ready`    | A query has returned it                                      |
| `retired`  | Nothing uses it. Its deletion has not been requested         |
| `deleting` | Its deletion was requested. Its absence is not confirmed yet |

`pending` and `ready` vectors are live. A unique index allows one live vector
per input key.

## Search

A query returns vector IDs from the shared namespace. D1 maps each live ID to
the chunks of the active revision with the same input key, and then applies the
existing source, exclusion and filter checks. IDs that D1 does not map are
discarded, so a vector of an unpublished or replaced revision returns no text.
One match can return several chunks. The result limit applies to chunks.

## Full build

1. Read the chunks in pages. Record the input key of each chunk, and add a
   `pending` vector for each key without a live vector. Confirm with Vectorize
   that each `ready` vector still exists; a missing one becomes `pending`.
2. Embed and upload `pending` vectors that were not submitted, four at a time.
3. Confirm submitted vectors, at most 16 at a time. Read each vector by ID and
   query with its own values and ID. Submit it again if it is still absent
   after ten minutes.

The build publishes after all its vectors are `ready`. Provider failures keep
the behavior in [semantic retrieval](semantic-retrieval.md).

## Incremental publication

The publication transaction updates the input keys of changed chunks and adds
missing `pending` vectors. A chunk whose new text already has a `ready` vector
is searchable immediately. A scheduled run repeats step 2 up to eight
times (32 uploads), and then step 3 up to eight times (128 confirmations). It
starts no batch after its 20-second deadline. Step 2 stops at the first failure,
which does not prevent step 3. Step 3 stops when no vector of a batch is visible
yet. Manual job advancement runs each step once. After a failure,
affected vectors are retried one at a time after one minute, so one invalid
input cannot block the others.

## Deletion

Each scheduled run performs these bounded steps:

1. Confirm the absence of up to 100 `deleting` vectors and remove their rows.
   Request deletion again for vectors that still exist.
2. Request deletion of up to 100 `retired` vectors.
3. Examine up to 500 live vectors after a publication or a finished job, and
   retire those that the active revision does not use.

A step handles a vector at the earliest in the run after the previous step. The
delay lets an upload that is already in progress finish before the deletion.
Members of expired revisions do not keep vectors alive. These steps do not use
`INDEX_CLEANUP_DAILY_WRITE_BUDGET`, so they continue while D1 cleanup is behind
or paused.

Deletion pauses while a synchronization job is active. The transaction that
retires vectors checks this condition and the members of the active revision
again. Deletion also pauses when semantic search is disabled, or when the active
revision has no ready generation of shared vectors. The last rule keeps vectors
that the next successful build can reuse.

A text that returns after its vector was retired gets a new vector with a new
ID. The pending deletion cannot affect it.

## Missing vectors

An index restored with D1 Time Travel can refer to deleted vectors. Each
scheduled run checks one of 1,024 ranges of `ready` vector IDs, selected by the
clock. A complete pass takes about 17 hours and writes nothing when all vectors
exist. A missing vector becomes `pending`, and catch-up creates it again with
the same ID. Until then, search reports `SEMANTIC_UPDATING`. A full rebuild
checks all vectors that it uses.

Vectors created after the restore point have no row in the restored database.
Search ignores them, but this process cannot find or delete them. To reclaim
their storage, create a new Vectorize index, bind it, and run a full rebuild.

## Embedding cache

Shared vectors do not write `embedding_cache`. An upload that fails after
inference repeats the inference of at most four inputs. The transition build
reads existing cache entries. D1 cleanup removes them after the revisions with
the old layout are gone.

## Upgrade

Migration `0025_shared_vectors.sql` fails unfinished semantic scans; the next
run starts a new one. Apply it and deploy the Worker while scheduled runs are
stopped, as for earlier storage changes.

The active index keeps its revision-based vectors and stays searchable. The
next change, or a manual full rebuild, runs one full build with shared vectors.
Embeddings that were not finished before the upgrade stay pending until then,
so run a full rebuild after the upgrade. The old vectors are deleted with the
old revision after the 24-hour retention period and within the D1 cleanup
budget. Until then, both sets are stored: about twice the chunk count times
1,024 dimensions.
