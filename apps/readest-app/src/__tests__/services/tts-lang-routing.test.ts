// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  buildPreparedChunkKey,
  detectLanguageFromText,
  detectRangeLanguage,
  filterMarksByLang,
  getDocumentRootLang,
  getExplicitElementLang,
  normalizePrimaryLang,
  parseSSMLMarksWithRouting,
} from '@/services/tts/langRouting';
import { CachingProvider, type TTSCacheStore } from '@/services/tts/providers/cache';
import type { SpeechProvider, SpeechSynthesisRequest } from '@/services/tts/providers/types';
import { RoutedTTSClient } from '@/services/tts/RoutedTTSClient';
import { BufferedTTSClient } from '@/services/tts/BufferedTTSClient';
import type { TTSClient, TTSMessageEvent } from '@/services/tts/TTSClient';
import type { TTSLangRoutingConfig } from '@/services/tts/types';
import { TTSController } from '@/services/tts/TTSController';
import type { FoliateView } from '@/types/view';

const createHTMLDoc = (bodyHTML: string, htmlAttrs: Record<string, string> = {}): Document => {
  const attrs = Object.entries(htmlAttrs)
    .map(([k, v]) => ` ${k}="${v}"`)
    .join('');
  return new DOMParser().parseFromString(
    `<!DOCTYPE html><html${attrs}><body>${bodyHTML}</body></html>`,
    'text/html',
  );
};

const createXHTMLDoc = (bodyHTML: string, htmlAttrs: Record<string, string> = {}): Document => {
  const attrs = Object.entries(htmlAttrs)
    .map(([k, v]) => ` ${k}="${v}"`)
    .join('');
  return new DOMParser().parseFromString(
    `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"${attrs}><head><title></title></head><body>${bodyHTML}</body></html>`,
    'application/xhtml+xml',
  );
};

const makeRangeOf = (el: Element): Range => {
  const range = el.ownerDocument.createRange();
  const firstText = el.firstChild;
  if (firstText) {
    range.setStart(firstText, 0);
    range.setEnd(firstText, firstText.textContent?.length ?? 0);
  } else {
    range.selectNodeContents(el);
  }
  return range;
};

const makeMockSpeechProvider = (
  id: string,
  cacheScopeValue?: string,
): SpeechProvider & { calls: SpeechSynthesisRequest[] } => {
  const calls: SpeechSynthesisRequest[] = [];
  return {
    id,
    label: id,
    calls,
    init: vi.fn().mockResolvedValue(true),
    getAllVoices: vi.fn().mockResolvedValue([
      { id: `${id}-zh`, name: 'ZH Voice', lang: 'zh-CN' },
      { id: `${id}-en`, name: 'EN Voice', lang: 'en-US' },
    ]),
    cacheScope: cacheScopeValue !== undefined ? () => cacheScopeValue : undefined,
    synthesize: vi.fn(async (req: SpeechSynthesisRequest) => {
      calls.push(req);
      return { audio: new ArrayBuffer(16), boundaries: [] };
    }),
  };
};

const makeMockDirectClient = (
  name: string,
): TTSClient & {
  overrideCalls: Array<{ text: string; language: string; voiceId?: string; rate?: number }>;
} => {
  const overrideCalls: Array<{
    text: string;
    language: string;
    voiceId?: string;
    rate?: number;
  }> = [];
  return {
    name,
    initialized: true,
    overrideCalls,
    init: vi.fn().mockResolvedValue(true),
    shutdown: vi.fn().mockResolvedValue(undefined),
    speak: vi.fn(async function* (): AsyncGenerator<TTSMessageEvent> {
      yield { code: 'end' };
    }),
    speakMarkOverride: vi.fn(async function* (
      mark: { name: string; text: string; language: string },
      _signal: AbortSignal,
      opts: { voiceId?: string; rate?: number },
    ): AsyncGenerator<TTSMessageEvent> {
      overrideCalls.push({
        text: mark.text,
        language: mark.language,
        voiceId: opts.voiceId,
        rate: opts.rate,
      });
      yield { code: 'boundary', mark: mark.name };
      yield { code: 'end' };
    }),
    pause: vi.fn().mockResolvedValue(true),
    resume: vi.fn().mockResolvedValue(true),
    stop: vi.fn().mockResolvedValue(undefined),
    setPrimaryLang: vi.fn(),
    setRate: vi.fn().mockResolvedValue(undefined),
    setPitch: vi.fn().mockResolvedValue(undefined),
    setVoice: vi.fn().mockResolvedValue(undefined),
    getAllVoices: vi.fn().mockResolvedValue([]),
    getVoices: vi.fn().mockResolvedValue([]),
    getGranularities: vi.fn().mockReturnValue(['sentence']),
    getCapabilities: vi.fn().mockReturnValue({
      wordBoundaries: false,
      mediaClock: false,
      gapControl: false,
      liveRateChange: false,
    }),
    getVoiceId: vi.fn().mockReturnValue(`${name}-default`),
    getSpeakingLang: vi.fn().mockReturnValue('en'),
  } as TTSClient & {
    overrideCalls: Array<{ text: string; language: string; voiceId?: string; rate?: number }>;
  };
};

describe('langRouting helpers', () => {
  it('normalizes regional and ISO-639-2/3 codes to primary codes', () => {
    expect(normalizePrimaryLang('zh-CN')).toBe('zh');
    expect(normalizePrimaryLang('zh_Hant-TW')).toBe('zh');
    expect(normalizePrimaryLang('zho-CN')).toBe('zh');
    expect(normalizePrimaryLang('cmn')).toBe('zh');
    expect(normalizePrimaryLang('en-US')).toBe('en');
    expect(normalizePrimaryLang('en-GB')).toBe('en');
    expect(normalizePrimaryLang('eng')).toBe('en');
    expect(normalizePrimaryLang('und')).toBe('');
    expect(normalizePrimaryLang('mul')).toBe('');
  });

  // Scenario 1: alternating <p lang="zh-CN"> + <p lang="en-US">
  describe('Scenario 1: explicit lang / xml:lang paragraphs', () => {
    it('detects zh and en from alternating <p lang="zh-CN"> and <p lang="en-US">', () => {
      const doc = createHTMLDoc(
        '<p lang="zh-CN">你好，世界。</p>' +
          '<p lang="en-US">Hello, world.</p>' +
          '<div lang="zh-TW"><p>繁體中文段落。</p></div>' +
          '<p>Wait <span lang="en-GB">cheerio</span>!</p>',
        { lang: 'en-US' },
      );
      const ps = doc.querySelectorAll('p');
      expect(detectRangeLanguage(makeRangeOf(ps[0]!), '你好，世界。', 'en')).toBe('zh');
      expect(detectRangeLanguage(makeRangeOf(ps[1]!), 'Hello, world.', 'zh')).toBe('en');
      expect(detectRangeLanguage(makeRangeOf(ps[2]!), '繁體中文段落。', 'en')).toBe('zh');

      const span = doc.querySelector('span')!;
      expect(getExplicitElementLang(span)).toBe('en');
      expect(getDocumentRootLang(doc)).toBe('en');
    });

    it('detects xml:lang on XHTML bilingual paragraphs', () => {
      const doc = createXHTMLDoc(
        '<p xml:lang="zh-CN">这是中文。</p><p xml:lang="en-US">This is English.</p>',
        { 'xml:lang': 'en-US' },
      );
      const ps = doc.querySelectorAll('p');
      expect(detectRangeLanguage(makeRangeOf(ps[0]!), '这是中文。')).toBe('zh');
      expect(detectRangeLanguage(makeRangeOf(ps[1]!), 'This is English.')).toBe('en');
    });

    it('parses SSML with inline <lang xml:lang="..."> blocks into per-mark primary langs', () => {
      const ssml =
        '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
        '<mark name="0"/>你好世界。' +
        '<lang xml:lang="en-US"><mark name="1"/>Hello world.</lang>' +
        '<lang xml:lang="fr-FR"><mark name="2"/>Bonjour.</lang>' +
        '</speak>';
      const { marks } = parseSSMLMarksWithRouting(ssml, { rootLang: 'zh-CN' });
      expect(marks.map((m) => [m.name, m.language])).toEqual([
        ['0', 'zh'],
        ['1', 'en'],
        ['2', 'fr'],
      ]);
    });
  });

  // Scenario 2: no lang attribute, only class="zh" / class="en"
  describe('Scenario 2: untagged paragraphs with class="zh" / class="en"', () => {
    it('ignores inherited root lang and detects zh/en from text script ratio', () => {
      const docUnderEn = createHTMLDoc(
        '<p class="zh">我在使用 Readest 阅读 EPUB 电子书。</p>' +
          '<p class="en">She paused 一 and kept reading the book.</p>' +
          '<p class="num">12345</p>',
        { lang: 'en-US' },
      );
      const [pZh, pEn, pNum] = docUnderEn.querySelectorAll('p');
      expect(getExplicitElementLang(pZh!)).toBe('');
      expect(getExplicitElementLang(pEn!)).toBe('');

      expect(
        detectRangeLanguage(makeRangeOf(pZh!), '我在使用 Readest 阅读 EPUB 电子书。', 'en'),
      ).toBe('zh');
      expect(
        detectRangeLanguage(makeRangeOf(pEn!), 'She paused 一 and kept reading the book.', 'zh'),
      ).toBe('en');
      // Pure numbers fall back to root document language.
      expect(detectRangeLanguage(makeRangeOf(pNum!), '12345', 'zh')).toBe('en');

      const docUnderZh = createHTMLDoc('<p class="en">Hello bilingual world!</p>', {
        lang: 'zh-CN',
      });
      const p = docUnderZh.querySelector('p')!;
      expect(detectRangeLanguage(makeRangeOf(p), 'Hello bilingual world!', 'zh')).toBe('en');
    });

    it('detects zh and en in SSML when speak xml:lang matches rootLang', () => {
      const ssmlZh =
        '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">' +
        '<mark name="0"/>今天天气真不错。</speak>';
      const ssmlEn =
        '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN">' +
        '<mark name="0"/>The weather is nice today.</speak>';
      expect(parseSSMLMarksWithRouting(ssmlZh, { rootLang: 'en-US' }).marks[0]?.language).toBe(
        'zh',
      );
      expect(parseSSMLMarksWithRouting(ssmlEn, { rootLang: 'zh-CN' }).marks[0]?.language).toBe(
        'en',
      );
    });

    it('handles Chinese, English, Japanese, and Korean script detection', () => {
      expect(detectLanguageFromText('中文段落内容')).toBe('zh');
      expect(detectLanguageFromText('English paragraph content')).toBe('en');
      expect(detectLanguageFromText('こんにちは世界')).toBe('ja');
      expect(detectLanguageFromText('안녕하세요 세계')).toBe('ko');
      expect(detectLanguageFromText('1234 !!!')).toBe('');
    });
  });

  // Scenario 3: filter mode (all / zh / en)
  describe('Scenario 3: bilingual filter mode', () => {
    const bilingualMarks = [
      { offset: 0, name: '0', text: '第一段中文。', language: 'zh-CN' },
      { offset: 6, name: '1', text: 'First English.', language: 'en-US' },
      { offset: 20, name: '2', text: '第二段中文。', language: 'zh' },
    ];

    it('keeps all marks in "all" mode', () => {
      expect(filterMarksByLang(bilingualMarks, 'all')).toHaveLength(3);
    });

    it('keeps only Chinese marks in "zh" mode', () => {
      const zhOnly = filterMarksByLang(bilingualMarks, 'zh');
      expect(zhOnly.map((m) => m.name)).toEqual(['0', '2']);
    });

    it('keeps only English marks in "en" mode', () => {
      const enOnly = filterMarksByLang(bilingualMarks, 'en');
      expect(enOnly.map((m) => m.name)).toEqual(['1']);
    });
  });

  // Scenario 4: cache key & prefetch isolation
  describe('Scenario 4: cache key & prefetch isolation', () => {
    it('keys prepared chunks by (provider, cacheScope, lang, voice, pitch, text, rate)', () => {
      const req: SpeechSynthesisRequest = {
        lang: 'zh',
        text: '你好',
        voice: 'voice-1',
        pitch: 1.0,
      };
      const base = buildPreparedChunkKey('edge-tts', '', req, 1.0);
      expect(buildPreparedChunkKey('custom-tts', '', req, 1.0)).not.toBe(base);
      expect(buildPreparedChunkKey('edge-tts', 'scope-b', req, 1.0)).not.toBe(base);
      expect(buildPreparedChunkKey('edge-tts', '', { ...req, voice: 'voice-2' }, 1.0)).not.toBe(
        base,
      );
      expect(buildPreparedChunkKey('edge-tts', '', { ...req, text: '世界' }, 1.0)).not.toBe(base);
      expect(buildPreparedChunkKey('edge-tts', '', req, 1.25)).not.toBe(base);
      expect(buildPreparedChunkKey('edge-tts', '', req, 1.0)).toBe(base);
    });

    it('exposes inner cacheScope on CachingProvider', () => {
      const inner = makeMockSpeechProvider('custom-tts', 'https://api.example.com|tts-1');
      const store: TTSCacheStore = {
        get: vi.fn().mockResolvedValue(null),
        put: vi.fn().mockResolvedValue(undefined),
      };
      const caching = new CachingProvider(inner, store);
      const req: SpeechSynthesisRequest = {
        lang: 'zh',
        text: '你好',
        voice: 'svc:alloy',
        pitch: 1,
      };
      expect(caching.cacheScope(req)).toBe('https://api.example.com|tts-1');
    });
  });
});

describe('RoutedTTSClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('routes zh to custom-tts, en to edge-tts, and unconfigured fr to fallback with per-lang rate', async () => {
    const customProvider = makeMockSpeechProvider('custom-tts');
    const edgeProvider = makeMockSpeechProvider('edge-tts');
    const customClient = new BufferedTTSClient(customProvider);
    customClient.initialized = true;
    const edgeClient = new BufferedTTSClient(edgeProvider);
    edgeClient.initialized = true;
    const fallbackClient = makeMockDirectClient('web-speech');

    const config: TTSLangRoutingConfig = {
      enabled: true,
      filterMode: 'all',
      routes: {
        zh: { provider: 'custom-tts', voice: 'svc:zh-voice', rate: 1.2 },
        en: { provider: 'edge-tts', voice: 'en-US-AriaNeural', rate: 0.9 },
      },
    };

    const routed = new RoutedTTSClient(undefined, null, {
      getConfig: () => config,
      getFallbackClient: () => fallbackClient,
      getClientByProvider: (id) =>
        id === 'custom-tts' ? customClient : id === 'edge-tts' ? edgeClient : fallbackClient,
      getRootLang: () => 'en-US',
    });

    const zhRoute = await routed.resolveRouteForLang('zh-CN');
    expect(zhRoute.provider).toBe('custom-tts');
    expect(zhRoute.voice).toBe('svc:zh-voice');
    expect(zhRoute.rate).toBe(1.2);

    const enRoute = await routed.resolveRouteForLang('en-US');
    expect(enRoute.provider).toBe('edge-tts');
    expect(enRoute.voice).toBe('en-US-AriaNeural');
    expect(enRoute.rate).toBe(0.9);

    const frRoute = await routed.resolveRouteForLang('fr-FR');
    expect(frRoute.provider).toBe('web-speech');
    expect(frRoute.rate).toBe(1.0);
  });

  it('routes untagged class="zh" and class="en" paragraphs to distinct direct clients', async () => {
    const doc = createHTMLDoc(
      '<p class="zh">中文测试句子。</p><p class="en">English test sentence.</p>',
      { lang: 'en-US' },
    );
    const [pZh, pEn] = doc.querySelectorAll('p');
    const ranges = new Map<string, Range>([
      ['0', makeRangeOf(pZh!)],
      ['1', makeRangeOf(pEn!)],
    ]);

    const zhClient = makeMockDirectClient('native-tts');
    const enClient = makeMockDirectClient('web-speech');
    const config: TTSLangRoutingConfig = {
      enabled: true,
      filterMode: 'all',
      routes: {
        zh: { provider: 'native-tts', voice: 'zh-voice', rate: 1.15 },
        en: { provider: 'web-speech', voice: 'en-voice', rate: 0.95 },
      },
    };
    const fakeController = {
      dispatchSpeakMark: vi.fn(),
      prepareSpeakWords: vi.fn(),
    } as unknown as TTSController;

    const routed = new RoutedTTSClient(fakeController, null, {
      getConfig: () => config,
      getFallbackClient: () => enClient,
      getClientByProvider: (id) => (id === 'native-tts' ? zhClient : enClient),
      getRootLang: () => 'en-US',
      resolveMarkRange: (name) => ranges.get(name),
    });

    const ssml =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">' +
      '<mark name="0"/>中文测试句子。' +
      '<mark name="1"/>English test sentence.' +
      '</speak>';

    const events: TTSMessageEvent[] = [];
    for await (const ev of routed.speak(ssml, new AbortController().signal, false)) {
      events.push(ev);
    }

    expect(zhClient.overrideCalls).toEqual([
      { text: '中文测试句子。', language: 'zh', voiceId: 'zh-voice', rate: 1.15 },
    ]);
    expect(enClient.overrideCalls).toEqual([
      { text: 'English test sentence.', language: 'en', voiceId: 'en-voice', rate: 0.95 },
    ]);
    expect(fakeController.prepareSpeakWords).toHaveBeenCalledWith([]);
    expect(events.at(-1)?.code).toBe('end');
  });

  it('skips non-target language marks when filterMode is "zh"', async () => {
    const zhClient = makeMockDirectClient('native-tts');
    const enClient = makeMockDirectClient('web-speech');
    const config: TTSLangRoutingConfig = {
      enabled: true,
      filterMode: 'zh',
      routes: {
        zh: { provider: 'native-tts', voice: 'zh-voice' },
        en: { provider: 'web-speech', voice: 'en-voice' },
      },
    };
    const routed = new RoutedTTSClient(undefined, null, {
      getConfig: () => config,
      getFallbackClient: () => enClient,
      getClientByProvider: (id) => (id === 'native-tts' ? zhClient : enClient),
      getRootLang: () => 'en-US',
    });

    const ssml =
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US">' +
      '<mark name="0"/>English skipped.' +
      '<mark name="1"/>中文保留。' +
      '</speak>';

    const events: TTSMessageEvent[] = [];
    for await (const ev of routed.speak(ssml, new AbortController().signal, false)) {
      events.push(ev);
    }

    expect(enClient.overrideCalls).toHaveLength(0);
    expect(zhClient.overrideCalls).toHaveLength(1);
    expect(zhClient.overrideCalls[0]?.text).toBe('中文保留。');
    expect(events.at(-1)?.code).toBe('end');
  });
});

describe('TTSController multi-language routing & filter integration', () => {
  const createMinimalView = (doc: Document): FoliateView =>
    ({
      book: { sections: [{ createDocument: async () => doc }] },
      language: { canonical: 'en-US', isCJK: false },
      renderer: {
        primaryIndex: 0,
        getContents: () => [{ doc, index: 0, overlayer: { add: vi.fn(), remove: vi.fn() } }],
      },
      getCFI: (_index: number, range?: Range) => `epubcfi(/6/2!/4:${range?.toString().length ?? 0})`,
      resolveCFI: () => ({ anchor: () => doc.createRange() }),
      tts: null,
    }) as unknown as FoliateView;

  it('keeps the original client and zero behavior change when routing is disabled', () => {
    const doc = createHTMLDoc('<p>Hello.</p>', { lang: 'en-US' });
    const controller = new TTSController(null, createMinimalView(doc));
    const originalClient = controller.ttsClient;

    controller.setLangRoutingConfig({
      enabled: false,
      filterMode: 'zh',
      routes: { zh: { provider: 'custom-tts', voice: 'svc:zh' } },
    });

    expect(controller.ttsClient).toBe(originalClient);
    expect(controller.ttsClient.name).not.toBe('routed-tts');
  });

  it('switches to RoutedTTSClient when enabled, skips English-only paragraphs in zh mode, and advances highlights', async () => {
    const doc = createHTMLDoc(
      '<p lang="en-US">First English paragraph.</p>' +
        '<p lang="zh-CN">第二段中文内容。</p>',
      { lang: 'en-US' },
    );
    const [pEn, pZh] = doc.querySelectorAll('p');
    const enRange = makeRangeOf(pEn!);
    const zhRange = makeRangeOf(pZh!);

    const view = createMinimalView(doc);
    const controller = new TTSController(null, view);
    const zhClient = makeMockDirectClient('native-tts');
    zhClient.initialized = true;
    controller.ttsNativeClient = zhClient;
    controller.ttsWebClient.initialized = false;

    const ssmls = [
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="en-US"><mark name="0"/>First English paragraph.</speak>',
      '<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="zh-CN"><mark name="0"/>第二段中文内容。</speak>',
    ];
    let idx = 0;
    const fakeTts = {
      doc,
      start: () => ssmls[0],
      resume: () => ssmls[idx],
      next: () => ssmls[++idx],
      prev: () => ssmls[--idx],
      nextMark: () => undefined,
      prevMark: () => undefined,
      from: () => ssmls[0],
      setMark: () => (idx === 0 ? enRange : zhRange),
      getLastRange: () => (idx === 0 ? enRange : zhRange),
    };
    view.tts = fakeTts as unknown as FoliateView['tts'];

    const highlightMarks: CustomEvent[] = [];
    const positions: CustomEvent[] = [];
    controller.addEventListener('tts-highlight-mark', (e) =>
      highlightMarks.push(e as CustomEvent),
    );
    controller.addEventListener('tts-position', (e) => positions.push(e as CustomEvent));

    controller.setLangRoutingConfig({
      enabled: true,
      filterMode: 'zh',
      routes: {
        zh: { provider: 'native-tts', voice: 'zh-voice' },
      },
    });
    expect(controller.ttsClient.name).toBe('routed-tts');

    // Initialize section index without replacing fakeTts
    await controller.initViewTTS(0);
    await controller.speak(ssmls[0]!);

    // Wait briefly for the async skip + zh playback loop to complete.
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(zhClient.overrideCalls.map((c) => c.text)).toEqual(['第二段中文内容。']);
    expect(highlightMarks.length).toBeGreaterThan(0);
    expect(positions.length).toBeGreaterThan(0);
    await controller.shutdown();
  });
});
