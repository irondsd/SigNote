import DOMPurify from 'dompurify';

/** Note HTML that is safe to render, with Tiptap's attachment markup kept intact. */
export function sanitizeNoteHtml(html: string): string {
  return DOMPurify.sanitize(html, {
    ADD_TAGS: ['div'],
    ADD_ATTR: ['data-type', 'data-file-id', 'data-filename', 'data-size', 'data-mime-type'],
  });
}
