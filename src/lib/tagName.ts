import { MAX_TAG_NAME } from '@/config/constants';

/** The form a tag's name is stored in, and compared by. */
export function normalizeTagName(name: string): string {
  // Slice by code points, not UTF-16 units — a plain .slice() could cut an
  // emoji's surrogate pair in half and store a malformed string.
  return [...name.trim().toLowerCase()].slice(0, MAX_TAG_NAME).join('');
}
