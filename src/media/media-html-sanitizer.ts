// Read-only adapter of Web sanitizeCmsHtml.ts; keep write sanitization unchanged.
import sanitizeHtml from 'sanitize-html';

const HTML_BLOCK_DANGEROUS_TAGS = new Set([
  'iframe',
  'object',
  'embed',
  'noscript',
  'template',
  'link',
  'meta',
  'base',
]);

// HTML blocks may carry inline code and styles, but nothing loaded from
// elsewhere: <script> with src/href and CSS @import are removed (<link>,
// <iframe> etc. are already dropped above).
const EXTERNAL_SCRIPT_ATTRIBUTES = ['src', 'href', 'xlink:href'];

function isExternalScript(frame: sanitizeHtml.IFrame): boolean {
  return (
    frame.tag === 'script' &&
    EXTERNAL_SCRIPT_ATTRIBUTES.some((name) => name in frame.attribs)
  );
}

function stripCssImports(html: string): string {
  return html.replace(
    /(<style\b[^>]*>)([\s\S]*?)(<\/style>)/gi,
    (_match, open: string, css: string, close: string) =>
      open + css.replace(/@import\b[^;]*;?/gi, '') + close,
  );
}

function stripEventHandlers(
  tagName: string,
  attribs: sanitizeHtml.Attributes,
): sanitizeHtml.Tag {
  const cleaned: sanitizeHtml.Attributes = {};
  for (const [key, value] of Object.entries(attribs)) {
    if (!key.toLowerCase().startsWith('on')) {
      cleaned[key] = value;
    }
  }
  return { tagName, attribs: cleaned };
}

const HTML_BLOCK_SANITIZE_OPTIONS: sanitizeHtml.IOptions = {
  allowedTags: false,
  allowVulnerableTags: true,
  allowedAttributes: false,
  allowedSchemes: ['http', 'https', 'mailto', 'tel', 'data'],
  allowedSchemesByTag: {
    a: ['http', 'https', 'mailto', 'tel'],
  },
  // Every URL-carrying attribute, not only href/src/cite: otherwise
  // javascript: in form action, formaction or SVG xlink:href survives.
  allowedSchemesAppliedToAttributes: [
    'href',
    'src',
    'cite',
    'action',
    'formaction',
    'xlink:href',
  ],
  disallowedTagsMode: 'discard',
  allowProtocolRelative: false,
  parser: {
    lowerCaseTags: true,
  },
  exclusiveFilter(frame) {
    return HTML_BLOCK_DANGEROUS_TAGS.has(frame.tag) || isExternalScript(frame);
  },
  transformTags: {
    '*': stripEventHandlers,
  },
};

export function sanitizeHtmlBlockContent(input?: string): string {
  if (!input?.trim()) {
    return '';
  }

  return stripCssImports(sanitizeHtml(input, HTML_BLOCK_SANITIZE_OPTIONS));
}
