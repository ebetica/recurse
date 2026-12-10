# Export and import

Export writes one instance's data to a tar file, and import reads that file
into another instance. They move an instance to a new data folder or machine,
or fold someone else's Recurse into this one. Both are launcher words handled
by [../local.ts](../local.ts); [cli.ts](cli.ts) holds the usage text.

**Source files:** [cli.ts](cli.ts) (arguments and summaries) ·
[export.ts](export.ts) · [import.ts](import.ts) · [files.ts](files.ts) (the
server-lock probe, file-tree copies, child processes, the manifest type).

## Why the server must be stopped

A running server holds each open Durable store in SQLite EXCLUSIVE locking
mode, so no other process can read it, and import writes stores and agent
records, which have one writer at a time. Both commands take the data folder's
server lock on a fresh descriptor, refuse while a server holds it, and keep it
until they finish, so a server cannot start in the middle.

## What moves

Each conversation's store (a clean single-file copy made with SQLite
`VACUUM INTO`), transcript and agent record; agent, tree and global memories;
uploads; agent hooks; Artifact repositories as bundles with their titles; and,
on request, the non-secret settings files (themes, effort levels, sidebar
script). A manifest records the source name, release, agent list and counts.
The archive is written beside its final name and renamed when complete.

Never moved: sign-ins, provider and remote keys, MCP configuration, global
hooks, shells, worktrees, the search index (rebuilt later), agents in the
deleted bin, earlier cleared histories and saved Artifact app state.

## How import lands

- The default is a dry run that reads only the archive's listing and manifest.
- Ids are kept, so memories, uploads and Artifacts stay attached. If any
  conversation already has an agent record here that a different archive
  wrote, the whole import is refused and the ids are listed. Each imported
  conversation keeps a note of its archive's manifest hash, so records this
  same archive already wrote count as done. Deleted-bin entries don't clash: reviving one whose
  id is taken gives it a new id.
- Every store and record is checked first, with the same steps as reviving an
  external store ([../agents/durable/import_archive.ts](../agents/durable/import_archive.ts)):
  the schema must be readable here, the store must be intact, and the source's
  process records and shell tasks are dropped. Files then move into place (an
  existing path is kept and reported), and agent records come last, so
  rerunning the same archive finishes an interrupted import. Artifact
  repositories are built in staging and moved in whole; an empty repository
  left by an older interrupted import is replaced.
- Records lose their active turn and pending messages, so trees arrive idle,
  and each imported conversation is tagged `imported-<source>` (tag names
  allow only lowercase letters, digits and hyphens, up to 24 characters).
- A global memory whose name is taken gets the source in its name; agent hook
  files are listed because they are code; a replaced settings file is kept
  beside the new one under the first free `.before-import` name, so no earlier
  backup or edit is lost.

The archive is untrusted input. Before extraction every member must be a file
or folder under the known top-level folders, without absolute paths or parent
references; after extraction every path is checked again. Artifact bundles
bring only branch, tag and Recurse version refs.
