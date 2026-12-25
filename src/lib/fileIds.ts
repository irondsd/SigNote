// The editor writes an attachment's id twice: as `data-file-id` and as its own
// `fileid` attribute. Bodies exist where the two differ, so both count.
const FILE_ID_RE = /\b(?:data-file-id|fileid)="([^"]{1,64})"/g;

/** The ids of the attachments a body mentions, once each. */
export function extractFileIds(html: string): string[] {
  return [...new Set(Array.from(html.matchAll(FILE_ID_RE), (match) => match[1]))];
}

const ATTACHMENT_TAG_RE = /<[a-z]+\b[^>]*\bdata-file-id=(['"])[^'"]+\1[^>]*>/gi;
const FILE_ID_ATTR_RE = /\b(data-file-id|fileid)=(['"])[^'"]*\2/gi;
const KEY_NOTE_ATTR_RE = /\s(?:data-key-note-id|keynoteid)=(['"])[^'"]*\1/gi;

/**
 * Points attachment nodes at other files, both copies of the id together.
 * `keyNoteId` marks them as bound to that Seal's key, which is what keeps them
 * from being pasted into another note.
 */
export function replaceFileIds(html: string, replacements: ReadonlyMap<string, string>, keyNoteId?: string): string {
  return html.replace(ATTACHMENT_TAG_RE, (tag) => {
    const current = /\bdata-file-id=(['"])([^'"]+)\1/i.exec(tag)?.[2];
    const next = current ? replacements.get(current) : undefined;
    if (!next) return tag;
    let rebuilt = tag.replace(
      FILE_ID_ATTR_RE,
      (_match, name: string, quote: string) => `${name}=${quote}${next}${quote}`,
    );
    if (keyNoteId) {
      rebuilt = rebuilt.replace(KEY_NOTE_ATTR_RE, '').replace(/\s*(\/?>)$/, ` data-key-note-id="${keyNoteId}"$1`);
    }
    return rebuilt;
  });
}

// An attachment node is an empty atom `<div …></div>` as the editor serializes it.
const SEAL_KEYED_ATTACHMENT_RE = /<div\b[^>]*\bdata-key-note-id="[^"]+"[^>]*><\/div>/g;

/**
 * Removes attachments under a Seal's own key, for content copied into a
 * different note: they open only under that Seal's key, and the server will not
 * link them anywhere else.
 */
export function stripSealKeyedAttachments(html: string): string {
  return html.replace(SEAL_KEYED_ATTACHMENT_RE, '');
}
