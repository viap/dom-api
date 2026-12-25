import { blockPlacements } from './media-placements';
import {
  extractBlockManualReferences,
  extractHtmlImageReferences,
  extractSeoReferences,
  matchMediaUsageUrl,
  parseMediaUsageAddresses,
} from './media-manual-references';
import { MediaUsageReadBudget } from './media-manual-usages';
import { mediaUsageQuerySchema } from './schemas/joi.media-usage-query.schema';

const id = '507f1f77bcf86cd799439011';
const path = `/media/${id}/content`;
const addresses = parseMediaUsageAddresses(
  'https://web.example.test,http://localhost:3100',
  'https://api.example.test/v1',
);
const images = (html: string) =>
  extractHtmlImageReferences(
    html,
    id,
    addresses,
    [{ type: 'html' as never, position: 1 }],
    false,
  );

describe('manual media URL matching', () => {
  it.each([
    path,
    `/ru${path}`,
    `/en${path}?v=1#x`,
    `https://web.example.test${path}`,
    `http://localhost:3100/en${path}`,
    `https://api.example.test/v1${path}`,
    `/media/${id.toUpperCase()}/content`,
  ])('matches %s', (value) =>
    expect(matchMediaUsageUrl(value, id, addresses)).toBe('content'),
  );
  it.each([
    `//web.example.test${path}`,
    `https://other.example.test${path}`,
    `https://web.example.test:444${path}`,
    `http://web.example.test${path}`,
    `https://api.example.test/v1/ru${path}`,
    `https://api.example.test/v10${path}`,
    `${path}/`,
    `${path}/more`,
    `${path}/..`,
    `/a/..${path}`,
    path.replace('507f', '%3507f'),
    `https://user@web.example.test${path}`,
    `https://@web.example.test${path}`,
    `https:///web.example.test${path}`,
    `https://web.example.test\\${path}`,
    `${path}\n`,
    `/_next/image?url=${path}`,
    `https://other.example.test/?url=${path}`,
    `./${path}`,
    'data:image/png;base64,abc',
    path.replace('/content', '/Content'),
  ])('rejects %s', (value) =>
    expect(matchMediaUsageUrl(value, id, addresses)).toBeNull(),
  );
  it('does not decode or inspect query values', () =>
    expect(matchMediaUsageUrl(`${path}?x=%2f..%2f`, id, addresses)).toBe(
      'content',
    ));
  it.each([
    [undefined, 'none'],
    ['', 'none'],
    ['https://web.example.test/x', 'none'],
    ['https://web.example.test', undefined],
    ['https://web.example.test', ''],
    ['https://web.example.test', 'none,https://api.example.test'],
    ['https://web.example.test?x=1', 'none'],
    ['https://@web.example.test', 'none'],
    ['https:///web.example.test', 'none'],
    ['https://web.example.test', 'https://api.example.test/a/../v1'],
  ])('rejects invalid configuration', (web, api) =>
    expect(() => parseMediaUsageAddresses(web, api)).toThrow(),
  );
  it('allows explicit none and normalizes origin', () =>
    expect(
      parseMediaUsageAddresses('https://WEB.example.test:443/', 'none'),
    ).toEqual({ webOrigins: ['https://web.example.test'], apiBases: [] }));
});
describe('manual HTML public parity', () => {
  it('groups occurrences and excludes snippets and inert content before numbering', () => {
    const html = `<img src="/ru${path}"><img src="/other"><span data-dom-html-snippet="invalid"><img src="${path}"></span><img src="https://api.example.test/v1/media/${id}/thumbnail"><img src="${path}">`;
    expect(
      images(html).map(({ variant, imagePositions }) => ({
        variant,
        imagePositions,
      })),
    ).toEqual([
      { variant: 'content', imagePositions: [1, 4] },
      { variant: 'thumbnail', imagePositions: [3] },
    ]);
  });
  it('handles malformed tables, comments, scripts, template, SVG and entities', () => {
    const html = `<!-- <img src="${path}"> --><script>const x='<img src="${path}">'</script><template><img src="${path}"></template><table><tr><td><img src="${path}?a=1&amp;b=2"></table><svg><image href="${path}"></image></svg><div data-dom-html-snippet-id="bad"><img src="${path}"></div><img src="${path}">`;
    expect(images(html)[0].imagePositions).toEqual([1, 2]);
  });
  it('retains every one of 800 short images in one group', () =>
    expect(images(`<img src="${path}">`.repeat(800))[0].imagePositions).toEqual(
      Array.from({ length: 800 }, (_, i) => i + 1),
    ));
  it('preserves original indices, hidden ancestry and empty Hero button precedence', () => {
    const blocks = [
      null,
      {
        type: 'group',
        isVisible: false,
        blocks: [null, { type: 'html', content: `<img src="${path}">` }],
      },
      {
        type: 'hero',
        items: [
          {
            button: {
              type: 'block',
              block: { type: 'html', content: `<img src="${path}">` },
            },
            buttons: [],
          },
        ],
      },
    ];
    const result = extractBlockManualReferences(blocks as never, id, addresses);
    expect(result).toHaveLength(1);
    expect(result[0].hidden).toBe(true);
    expect(result[0].segments.map((segment) => segment.position)).toEqual([
      2, 2,
    ]);
  });
  it('only traverses one allowed button level', () => {
    const blocks = [
      {
        type: 'html',
        content: '',
        snippets: [
          {
            button: {
              type: 'block',
              block: {
                type: 'html',
                content: `<img src="${path}">`,
                snippets: [
                  {
                    button: {
                      type: 'block',
                      block: { type: 'html', content: `<img src="${path}">` },
                    },
                  },
                ],
              },
            },
          },
        ],
      },
    ];
    expect(
      extractBlockManualReferences(blocks as never, id, addresses),
    ).toHaveLength(1);
  });
});
describe('complete authored path matrix', () => {
  const html = { type: 'html', content: `<img src="${path}">` };
  const button = { type: 'block', isVisible: false, block: html };
  const common = [
    html,
    { type: 'cta', buttons: [button] },
    {
      type: 'entityCollection',
      entityType: 'custom',
      customItems: [{ button }],
    },
    { type: 'html', content: '', snippets: [{ button }] },
  ];
  const hero = [
    { type: 'hero', items: [{ buttons: [button] }] },
    { type: 'hero', items: [{ button }] },
  ];
  it('covers all six event paths and ten page paths with exact positional identity', () => {
    const events = extractBlockManualReferences(
      [...common, ...hero] as never,
      id,
      addresses,
    );
    const pages = extractBlockManualReferences(
      [...common, ...hero, { type: 'group', blocks: common }] as never,
      id,
      addresses,
    );
    expect(events).toHaveLength(6);
    expect(pages).toHaveLength(10);
    expect(
      new Set(pages.map((entry) => JSON.stringify(entry.segments))).size,
    ).toBe(10);
    expect(events.slice(1).every((entry) => entry.hidden)).toBe(true);
  });
  it('retains 13 insertions over six blocks and five IDs, three manual-only', () => {
    const ids = Array.from(
      { length: 5 },
      (_, i) => '507f1f77bcf86cd79943901' + (i + 1),
    );
    const authored = [
      [0, 1, 2],
      [2, 3],
      [3, 4],
      [4, 0],
      [1, 2],
      [4, 4],
    ];
    const blocks = authored.map((indices) => ({
      type: 'html',
      content: indices
        .map((index) => `<img src="/media/${ids[index]}/content">`)
        .join(''),
    }));
    const material = [
      ...blocks,
      { type: 'gallery', items: [{ mediaId: ids[0] }, { mediaId: ids[1] }] },
    ];
    const refs = ids.map((mediaId) =>
      extractBlockManualReferences(material as never, mediaId, addresses),
    );
    expect(
      refs
        .flat()
        .reduce(
          (count, reference) => count + reference.imagePositions.length,
          0,
        ),
    ).toBe(13);
    expect(
      ids.filter(
        (mediaId) => blockPlacements(material as never, mediaId).length === 0,
      ),
    ).toEqual(ids.slice(2));
    ids.forEach((mediaId, index) =>
      expect(
        refs[index].flatMap((reference) =>
          reference.imagePositions.map((position) => [
            reference.segments[0].position,
            position,
          ]),
        ),
      ).toEqual(
        authored.flatMap((indices, blockIndex) =>
          indices.flatMap((value, imageIndex) =>
            value === index ? [[blockIndex + 1, imageIndex + 1]] : [],
          ),
        ),
      ),
    );
  });
  it('does not broaden legacy structural output when limiting unsupported manual depth', () => {
    const blocks = [
      {
        type: 'group',
        blocks: [
          {
            type: 'group',
            blocks: [
              { type: 'html', content: `<img src="${path}">` },
              { type: 'gallery', items: [{ mediaId: id }] },
            ],
          },
        ],
      },
    ];
    expect(
      extractBlockManualReferences(blocks as never, id, addresses),
    ).toEqual([]);
    expect(blockPlacements(blocks as never, id)).toHaveLength(1);
  });
});

describe('manual SEO', () => {
  it('normalizes fields, classifies saved values and never expands inherited values', () => {
    const result = extractSeoReferences(
      {
        ogImage: path,
        ' ogImage ': `https://web.example.test${path}`,
        canonical: path,
        'twitter:image': path,
        'og:image': path,
        title: path,
        'bad key': path,
        description: `text ${path}`,
        ['x'.repeat(101)]: path,
        robots: path,
        ' empty ': 12,
      },
      id,
      addresses,
    );
    expect(
      result.map(({ field, classification }) => ({ field, classification })),
    ).toEqual([
      { field: 'ogImage', classification: 'ogImage' },
      { field: 'canonical', classification: 'notEmitted' },
      { field: 'twitter:image', classification: 'meta' },
      { field: 'og:image', classification: 'meta' },
      { field: null, classification: 'meta' },
    ]);
  });
  it.each([null, 'wrong', [], { ogImage: 42 }, { ogImage: 'text ' + path }])(
    'ignores unsupported shapes',
    (seo) => expect(extractSeoReferences(seo, id, addresses)).toEqual([]),
  );
  it('keeps last nonempty value and safe case-sensitive custom key', () =>
    expect(
      extractSeoReferences(
        { ogImage: path, ' ogImage ': ' ', OgImage: path },
        id,
        addresses,
      ).map((x) => x.classification),
    ).toEqual(['notEmitted', 'meta']));
});
describe('manual request limits', () => {
  it('accepts only explicit supported coverage', () => {
    expect(
      mediaUsageQuerySchema.validate({ coverage: 'manual-v1' }).error,
    ).toBeUndefined();
    expect(
      mediaUsageQuerySchema.validate({ coverage: 'anything' }).error,
    ).toBeDefined();
  });
  it('aborts pending reads when the request disconnects', () => {
    const controller = new AbortController();
    const budget = new MediaUsageReadBudget(controller.signal);
    try {
      const options = budget.options();
      controller.abort();
      expect(options.signal.aborted).toBe(true);
      expect(() => budget.check()).toThrow();
    } finally {
      budget.close();
    }
  });
  it('enforces a shared deadline, never a per-query renewal', () => {
    jest.useFakeTimers();
    const budget = new MediaUsageReadBudget();
    try {
      jest.advanceTimersByTime(24999);
      expect(budget.options().maxTimeMS).toBe(1);
      jest.advanceTimersByTime(1);
      expect(() => budget.options()).toThrow();
    } finally {
      budget.close();
      jest.useRealTimers();
    }
  });
});
