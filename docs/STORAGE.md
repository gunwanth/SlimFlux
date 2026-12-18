# Playback on a free storage plan

SlimFlux playback needs HTTP access to a valid HLS master playlist, variant playlists, initialization files and fragments. Encrypted output also needs an authorized key endpoint. A database connection string, asset UUID or raw MP4 file alone cannot serve that hierarchy. Use a normal HTML video element for a single progressive MP4 URL.

| Backend | What to store | Adapter |
| --- | --- | --- |
| [MongoDB Atlas Free](https://www.mongodb.com/docs/atlas/reference/free-shared-limitations/) | Asset records and permissions. The free cluster has 0.5 GB total data storage. | Use a custom binary object reader and writer if storing media there. Apply a unique object-path index. Consider [GridFS](https://www.mongodb.com/docs/manual/core/gridfs/) for large files. |
| [PostgreSQL](https://www.postgresql.org/docs/current/datatype-binary.html) | Metadata, ACLs and publication state. Small media objects can use bytea. The hosting provider sets quotas. | Use parameterized queries, one object per path, plus an authenticated HTTP gateway. Budget for backups, write-ahead logging, connection limits and network traffic. |
| [Supabase Storage](https://supabase.com/docs/guides/storage/buckets/fundamentals) | Private object bucket for media. Keep ownership and permissions in Postgres. | Use a server-side Storage API adapter or validate its [S3 compatibility](https://supabase.com/docs/guides/storage/s3/compatibility) with your client and conditional writes. Verify provider behavior before relying on overwrite protection. |

The [Supabase Free plan](https://supabase.com/pricing) lists 1 GB of file storage, 5 GB of egress and 5 GB of cached egress. The [maximum individual file size](https://supabase.com/docs/guides/storage/uploads/file-limits) is 50 MB. Bucket limits can be smaller. Check current plan terms before deployment.

## How to wire storage

1. Authenticate the uploader and reserve quota. For large sources, stage elsewhere and encode before uploading HLS objects. Check the size of every object, all renditions combined and remaining network allowance. A 100 GiB SDK limit does not increase provider quotas.
2. Pass a server-side `storage.put(path, file, type, signal)` to `processVideo`. Save bytes under the exact key including the UUID prefix, with the supplied MIME type. Keep unpublished assets inaccessible. Commit the active version only after all objects and keys are durable.
3. Route each browser request through `privatePlayback`. Bind `identify`, `canView`, `readMedia` and `readKey` to the authenticated tenant. Return a Response with the appropriate MIME type. Route child playlists and fragments through the same gateway. Signing the master URL alone does not sign its relative children.
4. Give `mount` the resulting playback session. Never expose database credentials, service keys, key backups or unrestricted bucket access to the browser.

The [database evaluation](../evals/database-playback.mjs) stores all media in an in-memory SQLite table and exercises the real player through a loopback HTTP gateway. Run `node evals/database-playback.mjs` with Node 22.13+ and Chrome after building. This verifies the adapter contract locally. Live MongoDB Atlas, PostgreSQL and Supabase behavior still requires provider-specific tests.
