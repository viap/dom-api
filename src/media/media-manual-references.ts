import {
  MediaUsageAddresses,
  rawPath,
  safePath,
  unsafe,
} from './media-usage-addresses';
export {
  parseMediaUsageAddresses,
  MediaUsageAddresses,
} from './media-usage-addresses';
import { parseFragment } from 'parse5';
import { validateObjectId } from '@/common/utils/mongo-sanitizer';
import { PageRootBlock } from '@/pages/types/page-block.interface';
import { blockPlacements } from './media-placements';
import { sanitizeHtmlBlockContent } from './media-html-sanitizer';
import {
  HtmlImageReference,
  MediaVariant,
  SeoReference,
} from './types/media-usage.interface';

export function matchMediaUsageUrl(
  value: string,
  mediaId: string,
  addresses: MediaUsageAddresses,
): MediaVariant | null {
  if (!validateObjectId(mediaId) || !value || unsafe.test(value)) return null;
  const path = rawPath(value);
  if (!safePath(path)) return null;
  const candidates: string[] = [];
  if (value.startsWith('/') && !value.startsWith('//'))
    candidates.push(path.replace(/^\/(ru|en)(?=\/)/, ''));
  else {
    if (!/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) return null;
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      return null;
    }
    if (url.username || url.password) return null;
    if (addresses.webOrigins.includes(url.origin))
      candidates.push(path.replace(/^\/(ru|en)(?=\/)/, ''));
    for (const base of addresses.apiBases) {
      if (url.origin === base.origin && path.startsWith(base.path + '/'))
        candidates.push(path.slice(base.path.length));
    }
  }
  for (const candidate of candidates) {
    const match = /^\/media\/([a-fA-F0-9]{24})\/(content|thumbnail)$/.exec(
      candidate,
    );
    if (match && match[1].toLowerCase() === mediaId.toLowerCase())
      return match[2] as MediaVariant;
  }
  return null;
}
interface HtmlNode {
  tagName?: string;
  namespaceURI?: string;
  attrs?: Array<{ name: string; value: string }>;
  childNodes?: HtmlNode[];
}
export function extractHtmlImageReferences(
  content: string,
  mediaId: string,
  addresses: MediaUsageAddresses,
  segments: HtmlImageReference['segments'],
  hidden: boolean,
): HtmlImageReference[] {
  if (!content.toLowerCase().includes(mediaId.toLowerCase())) return [];
  const context = {
    nodeName: 'div',
    tagName: 'div',
    attrs: [],
    namespaceURI: 'http://www.w3.org/1999/xhtml',
    childNodes: [],
    parentNode: null,
  };
  const fragment = parseFragment(
    context,
    sanitizeHtmlBlockContent(content),
  ) as HtmlNode;
  const groups: HtmlImageReference[] = [];
  let position = 0;
  const pending: HtmlNode[] = [fragment];
  while (pending.length) {
    const node = pending.pop();
    if (
      node.tagName === 'template' ||
      node.attrs?.some(
        (attr) =>
          attr.name === 'data-dom-html-snippet' ||
          attr.name === 'data-dom-html-snippet-id',
      )
    )
      continue;
    if (
      node.tagName === 'img' &&
      node.namespaceURI === 'http://www.w3.org/1999/xhtml'
    ) {
      position++;
      const variant = matchMediaUsageUrl(
        node.attrs?.find((attr) => attr.name === 'src')?.value || '',
        mediaId,
        addresses,
      );
      if (variant) {
        let group = groups.find((entry) => entry.variant === variant);
        if (!group) {
          group = {
            kind: 'htmlImage',
            segments,
            hidden,
            variant,
            imagePositions: [],
          };
          groups.push(group);
        }
        group.imagePositions.push(position);
      }
    }
    for (let i = (node.childNodes?.length || 0) - 1; i >= 0; i--)
      pending.push(node.childNodes[i]);
  }
  return groups;
}
export function extractBlockManualReferences(
  blocks: PageRootBlock[],
  mediaId: string,
  addresses: MediaUsageAddresses,
): HtmlImageReference[] {
  const references: HtmlImageReference[] = [];
  blockPlacements(blocks, mediaId, (content, segments, hidden) =>
    references.push(
      ...extractHtmlImageReferences(
        content,
        mediaId,
        addresses,
        segments,
        hidden,
      ),
    ),
  );
  return references;
}
const ignoredKeys = new Set([
  'title',
  'description',
  'keywords',
  'robots',
  'ogTitle',
  'ogDescription',
]);
export function extractSeoReferences(
  seo: unknown,
  mediaId: string,
  addresses: MediaUsageAddresses,
): SeoReference[] {
  if (!seo || typeof seo !== 'object' || Array.isArray(seo)) return [];
  const fields = new Map<string, string>();
  for (const [key, value] of Object.entries(seo)) {
    if (key.trim() && typeof value === 'string' && value.trim())
      fields.set(key.trim(), value.trim());
  }
  const references: SeoReference[] = [];
  for (const [field, value] of fields) {
    if (ignoredKeys.has(field) || !/^[A-Za-z0-9:_.-]+$/.test(field)) continue;
    const variant = matchMediaUsageUrl(value, mediaId, addresses);
    if (!variant) continue;
    const classification =
      field === 'ogImage' || field === 'canonical'
        ? /^https?:\/\//i.test(value)
          ? field
          : 'notEmitted'
        : 'meta';
    references.push({
      kind: 'seo',
      field: field.length <= 100 ? field : null,
      classification,
      variant,
    });
  }
  return references;
}
