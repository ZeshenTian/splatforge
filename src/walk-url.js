export const DEFAULT_BUCKET_BASE = 'https://zeshentian.github.io/splatforge-worlds';
export const DEFAULT_SCENE_SLUG = 'european-study';

export const BUILTIN_SHOWCASE_SCENES = Object.freeze({
  'european-study': Object.freeze({
    slug: 'european-study',
    titleZh: '欧式旧书房',
    titleEn: 'European Study',
    tagZh: '室内 · 古典书房',
    tagEn: 'Indoor · Library',
    url: `${DEFAULT_BUCKET_BASE}/european-study.world.zip`,
    poster: `${DEFAULT_BUCKET_BASE}/european-study.jpg`,
    bytes: 29206641,
  }),
  'tea-courtyard': Object.freeze({
    slug: 'tea-courtyard',
    titleZh: '古风茶院',
    titleEn: 'Tea Courtyard',
    tagZh: '室外 · 中式庭院',
    tagEn: 'Outdoor · Courtyard',
    url: `${DEFAULT_BUCKET_BASE}/tea-courtyard.world.zip`,
    poster: `${DEFAULT_BUCKET_BASE}/tea-courtyard.jpg`,
    bytes: 29741665,
  }),
  'sunlit-classroom': Object.freeze({
    slug: 'sunlit-classroom',
    titleZh: '日光教室',
    titleEn: 'Sunlit Classroom',
    tagZh: '室内 · 午后教室',
    tagEn: 'Indoor · Classroom',
    url: `${DEFAULT_BUCKET_BASE}/sunlit-classroom.world.zip`,
    poster: `${DEFAULT_BUCKET_BASE}/sunlit-classroom.jpg`,
    bytes: 29185160,
  }),
  'san-francisco-hillside': Object.freeze({
    slug: 'san-francisco-hillside',
    titleZh: '旧金山坡街',
    titleEn: 'San Francisco Hillside',
    tagZh: '室外 · 晚霞坡街',
    tagEn: 'Outdoor · Hillside',
    url: `${DEFAULT_BUCKET_BASE}/san-francisco-hillside.world.zip`,
    poster: `${DEFAULT_BUCKET_BASE}/san-francisco-hillside.jpg`,
    bytes: 29121742,
  }),
});

export function sanitizeShowcaseSlug(raw) {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/\.world\.zip$/i, '');
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(cleaned)) {
    throw new Error('无效的场景链接标识 / Invalid scene identifier');
  }
  return cleaned;
}

export function isLoopbackOrigin(origin) {
  try {
    const { hostname, protocol } = new URL(origin);
    return (protocol === 'http:' || protocol === 'https:') &&
      (hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]');
  } catch {
    return false;
  }
}

export function validateBundleUrl(rawUrl, origin = 'https://zeshentian.github.io') {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('缺少场景地址 / Missing scene URL');
  const loopback = isLoopbackOrigin(origin);
  let parsed;
  try {
    parsed = new URL(trimmed, origin);
  } catch {
    throw new Error('场景地址格式无效 / Invalid scene URL');
  }
  if (parsed.protocol === 'https:') return parsed.toString();
  if (loopback && parsed.protocol === 'http:') return parsed.toString();
  throw new Error('公网展示页仅支持 HTTPS 静态存储链接 / HTTPS URL required');
}

export function resolveShowcaseTarget(search = '', origin = 'https://zeshentian.github.io') {
  const params = new URLSearchParams(search);
  const customTitle = params.get('title')?.trim() || '';
  const explicitSrc = params.get('src')?.trim() || '';
  const solo = Boolean(explicitSrc || params.get('solo') === '1');
  const langParam = params.get('lang');
  const lang = langParam === 'zh' || langParam === 'en' ? langParam : null;

  if (explicitSrc) {
    const url = validateBundleUrl(explicitSrc, origin);
    const fallbackName = decodeURIComponent(url.split('/').pop() || 'scene')
      .replace(/\.world\.zip$/i, '')
      .replace(/[-_]+/g, ' ');
    return {
      slug: null,
      solo: true,
      lang,
      url,
      poster: params.get('poster') ? validateBundleUrl(params.get('poster'), origin) : null,
      titleZh: customTitle || fallbackName || '3D 漫游空间',
      titleEn: customTitle || fallbackName || '3D Walkthrough',
      expectedBytes: 0,
      catalogUrl: null,
    };
  }

  const requestedSlug = params.get('scene') || params.get('w') || DEFAULT_SCENE_SLUG;
  const slug = sanitizeShowcaseSlug(requestedSlug);
  const builtin = BUILTIN_SHOWCASE_SCENES[slug];
  if (builtin) {
    return {
      slug,
      solo,
      lang,
      url: builtin.url,
      poster: builtin.poster,
      titleZh: customTitle || builtin.titleZh,
      titleEn: customTitle || builtin.titleEn,
      expectedBytes: builtin.bytes,
      catalogUrl: `${DEFAULT_BUCKET_BASE}/worlds.json`,
    };
  }

  return {
    slug,
    solo,
    lang,
    url: `${DEFAULT_BUCKET_BASE}/${slug}.world.zip`,
    poster: null,
    titleZh: customTitle || slug,
    titleEn: customTitle || slug,
    expectedBytes: 0,
    catalogUrl: `${DEFAULT_BUCKET_BASE}/worlds.json`,
  };
}

export function isInAppWebView(userAgent = '') {
  return /MicroMessenger|QQ\/|Weibo|BytedanceWebview|aweme|xhsdiscover|AliApp|WindVane/i.test(userAgent);
}
