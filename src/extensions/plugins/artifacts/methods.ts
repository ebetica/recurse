// Validators and the wire types come from the same shapes.
import { Type } from "typebox";
import { contract, method } from "recurse/plugin";
export function makeComment() {
  const number = Type.Number();
  const text = Type.String();
  const box = Type.Object({
    // One-based PDF page.
    page: Type.Optional(number),

    // One-based image position within the Markdown revision.
    image: Type.Optional(number),

    // The image's authored source and alt text, for finding it in later versions.
    src: Type.Optional(text),
    alt: Type.Optional(text),
    x: number,
    y: number,
    w: number,
    h: number,
  });
  const anchor = Type.Object({
    version: text,

    // A Doc subpage's path; absent for the entry page.
    page: Type.Optional(text),
    quote: text,

    // The selection's offsets in the page's text.
    text_range: Type.Optional(Type.Object({ start: number, end: number })),
    box: Type.Optional(box),
  });
  const comment = Type.Object({
    ...anchor.properties,
    id: text,

    // The first comment of the thread this replies in; a reply shares its anchor and status.
    reply_to: Type.Optional(text),

    // The Submit that sent this draft; shown only to its author.
    sent_in: Type.Optional(text),
    author: Type.Object({
      kind: Type.Union([
        Type.Literal("operator"),
        Type.Literal("guest"),
        Type.Literal("agent"),
      ]),
      name: text,

      // A signed-in person typed this name; without it the name is the default "Owner".
      typed: Type.Optional(Type.Literal(true)),
    }),

    // Whether the reader wrote it.
    mine: Type.Boolean(),
    status: Type.Union([
      Type.Literal("draft"),
      Type.Literal("sent"),
      Type.Literal("resolved"),
    ]),
    text,

    // Raised by every change; an update names the value it last read.
    rev: number,
    created: number,
    updated: number,
  });

  return { anchor, comment };
}
export function records() {
  const text = Type.String();
  const nullable = Type.Union([text, Type.Null()]);
  const record = Type.Object({
    schema: Type.Literal(1),
    id: text,
    owner: text,
    owner_agent_id: text,

    // The agent that made it was deleted. Set only when the reader asked from another agent.
    owner_deleted: Type.Optional(Type.Literal(true)),
    title: text,
    format: text,
    kind: Type.Optional(Type.Literal("slides")),
    status: Type.Union([Type.Literal("ready"), Type.Literal("draft")]),
    entry: nullable,
    filename: text,
    created_at: text,
    updated_at: text,
    version: nullable,
    current_version: nullable,
    repo_path: text,
  });

  const versionRecord = Type.Object({
    version: text,
    status: Type.Literal("ready"),
    created_at: text,
    message: text,
    autosave: Type.Optional(Type.Boolean()),
  });

  return { record, versionRecord };
}
function makeContract() {
  const { record, versionRecord } = records();
  const { comment } = makeComment();
  const text = Type.String();
  const target = { agent: text, id: text };
  const revision = { ...target, version: Type.Optional(text) };
  const limit = Type.Optional(Type.Integer({ minimum: 1, maximum: 100 }));
  const state = Type.Object({ json: text });

  return contract("artifacts", {
    list: method(
      Type.Object({ agent: text, limit, after: Type.Optional(text) }),
      Type.Object({
        artifacts: Type.Array(record),
        more: Type.Integer(),
        unreadable: Type.Integer(),
      }),
    ),
    read: method(Type.Object(revision), record),
    create: method(Type.Object({ agent: text, title: text }), record),
    change: method(Type.Object({ ...target, title: text }), record),
    delete: method(
      Type.Object({ ...target, expected_version: text }),
      Type.Object({ complete: Type.Boolean() }),
    ),
    versions: method(
      Type.Object({ ...target, limit }),
      Type.Object({ versions: Type.Array(versionRecord) }),
    ),
    restore: method(
      Type.Object({ ...target, version: text, expected_version: text }),
      record,
    ),
    file: method(
      Type.Object({ ...revision, path: text }),
      Type.Object({ media_type: text, base64: text }),
    ),
    comments: method(
      Type.Object(revision),
      Type.Object({ comments: Type.Array(comment) }),
    ),
    state: method(Type.Object(target), state, { ownerOnly: true }),
    saveState: method(Type.Object({ ...target, json: text }), state, {
      ownerOnly: true,
    }),
  });
}

export default makeContract();
