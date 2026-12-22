import type {
  TTSLangFilterMode,
  TTSLangRoutingConfig,
  TTSMark,
} from './types';
import type { SpeechSynthesisRequest } from './providers/types';

// Self-contained helpers for per-language TTS routing and bilingual filtering.
// Deliberately avoids importing from @/utils/lang, @/utils/ssml, or TTSUtils so
// tests that partially mock those modules never break when TTSController loads.

const XML_NS = 'http://www.w3.org/XML/1998/namespace';

const XML_ESCAPES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

const INVALID_LANGS = new Set(['', 'und', 'mul', 'mis', 'zxx', 'n/a']);

const ISO639_ALIASES: Record<string, string> = {
  zho: 'zh',
  chi: 'zh',
  cmn: 'zh',
  chn: 'zh',
  yue: 'zh',
  wuu: 'zh',
  eng: 'en',
  jpn: 'ja',
  kor: 'ko',
  fra: 'fr',
  fre: 'fr',
  deu: 'de',
  ger: 'de',
  spa: 'es',
  rus: 'ru',
  ita: 'it',
  por: 'pt',
  ara: 'ar',
  vie: 'vi',
};

export const DEFAULT_TTS_LANG_ROUTING_CONFIG: TTSLangRoutingConfig = {
  enabled: false,
  routes: {},
  filterMode: 'all',
};

export const normalizeLangRoutingConfig = (
  config?: TTSLangRoutingConfig | null,
): TTSLangRoutingConfig => ({
  enabled: !!config?.enabled,
  routes: config?.routes ? { ...config.routes } : {},
  filterMode: config?.filterMode ?? 'all',
});

export const normalizePrimaryLang = (lang?: string | null): string => {
  if (!lang) return '';
  const primary = lang.trim().replace(/_/g, '-').split('-')[0]?.toLowerCase() ?? '';
  if (INVALID_LANGS.has(primary)) return '';
  const mapped = ISO639_ALIASES[primary] ?? primary;
  if (!/^[a-z]{2,3}$/.test(mapped)) return '';
  return mapped;
};

const getElementLangAttr = (el: Element | null | undefined): string => {
  if (!el) return '';
  return (
    el.getAttribute?.('lang') ||
    el.getAttributeNS?.(XML_NS, 'lang') ||
    el.getAttribute?.('xml:lang') ||
    ''
  );
};

// Reads the nearest explicit lang/xml:lang on a non-root element (stopping
// before <body> and <html> so document-level defaults don't mask script
// detection on untagged bilingual paragraphs like <p class="en">).
export const getExplicitElementLang = (node: Node | null | undefined): string => {
  let el: Element | null =
    !node ? null : node.nodeType === 1 ? (node as Element) : node.parentElement;
  while (el) {
    const tag = el.localName?.toLowerCase() ?? '';
    if (tag === 'body' || tag === 'html') return '';
    const norm = normalizePrimaryLang(getElementLangAttr(el));
    if (norm) return norm;
    el = el.parentElement;
  }
  return '';
};

export const getDocumentRootLang = (doc: Document | null | undefined): string => {
  if (!doc) return '';
  const bodyLang = normalizePrimaryLang(getElementLangAttr(doc.body));
  if (bodyLang) return bodyLang;
  return normalizePrimaryLang(getElementLangAttr(doc.documentElement));
};

const countMatches = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

// Lightweight script detection comparing CJK character count vs Latin word/letter
// counts. Chinese sentences with embedded English terms ("我在使用 Readest 阅读")
// detect as 'zh'; English sentences with a stray ideograph detect as 'en'.
export const detectLanguageFromText = (text: string): string => {
  if (!text) return '';
  const han = countMatches(text, /\p{Script=Han}/gu);
  const kana = countMatches(text, /[\p{Script=Hiragana}\p{Script=Katakana}]/gu);
  const hangul = countMatches(text, /\p{Script=Hangul}/gu);
  const cjkChars = han + kana + hangul;
  const latinWords = countMatches(text, /\p{Script=Latin}+/gu);
  const latinLetters = countMatches(text, /\p{Script=Latin}/gu);
  if (cjkChars === 0 && latinLetters === 0) return '';
  if (cjkChars > 0 && cjkChars >= latinWords) {
    if (hangul > 0 && hangul >= han && hangul >= kana) return 'ko';
    if (kana > 0) return 'ja';
    return 'zh';
  }
  if (latinLetters > 0) return 'en';
  return '';
};

const rangeStartNode = (range: Range): Node | null => {
  const container = range.startContainer;
  if (!container) return null;
  if (container.nodeType === 1) {
    const child = container.childNodes?.[range.startOffset];
    if (child) return child;
    return container;
  }
  return container.parentElement ?? container;
};

export const detectRangeLanguage = (
  range: Range | null | undefined,
  text: string,
  fallbackLang?: string,
): string => {
  if (range) {
    const explicit = getExplicitElementLang(rangeStartNode(range));
    if (explicit) return explicit;
  }
  const detected = detectLanguageFromText(text);
  if (detected) return detected;
  return (
    getDocumentRootLang(range?.startContainer?.ownerDocument) ||
    normalizePrimaryLang(fallbackLang) ||
    'en'
  );
};

const cleanTextContent = (text: string): string =>
  text.replace(/\r\n/g, '  ').replace(/\r/g, ' ').replace(/\n/g, ' ').trimStart();

const unescapeXMLText = (text: string): string =>
  text.replace(/&(amp|lt|gt|quot|apos);/g, (_, name: string) => XML_ESCAPES[name] ?? `&${name};`);

const isValidMark = (mark: string, keepPunctuationMarks = false): boolean => {
  const trimmed = mark.trim();
  if (!trimmed) return false;
  if (!keepPunctuationMarks && /^[\p{P}\p{S}]+$/u.test(trimmed)) return false;
  return true;
};

export interface ParseSSMLRoutingOptions {
  primaryLang?: string;
  rootLang?: string;
  keepPunctuationMarks?: boolean;
  resolveRange?: (markName: string) => Range | null | undefined;
}

export const parseSSMLMarksWithRouting = (
  ssml: string,
  options?: ParseSSMLRoutingOptions,
): { plainText: string; marks: TTSMark[] } => {
  const speakOpenMatch = ssml.match(/<speak\b([^>]*)>/i);
  const speakLangMatch = speakOpenMatch?.[1]?.match(/(?:xml:)?lang\s*=\s*"([^"]+)"/i);
  const speakLang = normalizePrimaryLang(speakLangMatch?.[1]);
  const rootLang = normalizePrimaryLang(options?.rootLang);
  const primaryLang = normalizePrimaryLang(options?.primaryLang);

  const body = ssml.replace(/<speak[^>]*>/i, '').replace(/<\/speak>/i, '');

  let plainText = '';
  const marks: TTSMark[] = [];

  let activeMark: string | null = null;
  let explicitLang = '';
  const explicitLangStack: string[] = [];

  let scope = 0;
  let scopeCount = 0;
  const scopeStack: number[] = [];
  const scopeText = new Map<string, string>();
  const markScopes: string[] = [];
  const markExplicitLangs: string[] = [];

  const tagRegex = /<(\/?)(\w+)([^>]*)>|([^<]+)/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(body)) !== null) {
    if (match[4]) {
      const rawText = unescapeXMLText(match[4]);
      const text = cleanTextContent(rawText);
      const key = `${activeMark}\u0000${scope}`;
      scopeText.set(key, (scopeText.get(key) ?? '') + rawText);
      if (text && activeMark && isValidMark(text, options?.keepPunctuationMarks)) {
        const offset = plainText.length;
        plainText += text;
        marks.push({ offset, name: activeMark, text, language: '' });
        markScopes.push(key);
        markExplicitLangs.push(explicitLang);
      } else {
        plainText += text;
      }
    } else {
      const isEnd = match[1] === '/';
      const tagName = match[2];
      const attr = match[3];
      if (tagName === 'mark' && !isEnd) {
        const nameMatch = attr?.match(/name="([^"]+)"/);
        if (nameMatch) activeMark = nameMatch[1]!;
      } else if (tagName === 'lang') {
        if (!isEnd) {
          explicitLangStack.push(explicitLang);
          scopeStack.push(scope);
          scope = ++scopeCount;
          const langMatch = attr?.match(/(?:xml:)?lang="([^"]+)"/i);
          const nextLang = normalizePrimaryLang(langMatch?.[1]);
          explicitLang = nextLang || explicitLang;
        } else {
          explicitLang = explicitLangStack.pop() ?? '';
          scope = scopeStack.pop() ?? 0;
        }
      }
    }
  }

  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i]!;
    const textForDetect = scopeText.get(markScopes[i]!) ?? mark.text;
    const inlineLang = markExplicitLangs[i] ?? '';

    if (options?.resolveRange) {
      const range = options.resolveRange(mark.name);
      if (range) {
        const nodeExplicit = getExplicitElementLang(rangeStartNode(range));
        if (nodeExplicit) {
          mark.language = nodeExplicit;
          continue;
        }
        if (inlineLang) {
          mark.language = inlineLang;
          continue;
        }
        mark.language =
          detectLanguageFromText(textForDetect) ||
          getDocumentRootLang(range.startContainer?.ownerDocument) ||
          speakLang ||
          primaryLang ||
          'en';
        continue;
      }
    }

    if (inlineLang) {
      mark.language = inlineLang;
    } else if (speakLang && rootLang && speakLang !== rootLang) {
      // speakLang came from a non-root ancestor element (e.g. <div lang="zh-CN">)
      mark.language = speakLang;
    } else {
      mark.language = detectLanguageFromText(textForDetect) || speakLang || rootLang || primaryLang || 'en';
    }
  }

  return { plainText, marks };
};

export const filterMarksByLang = (
  marks: TTSMark[],
  filterMode?: TTSLangFilterMode,
): TTSMark[] => {
  if (!filterMode || filterMode === 'all') return marks;
  return marks.filter((mark) => normalizePrimaryLang(mark.language) === filterMode);
};

export const buildPreparedChunkKey = (
  providerId: string,
  cacheScope: string | undefined,
  req: SpeechSynthesisRequest,
  rate: number,
): string => JSON.stringify([providerId, cacheScope ?? '', req.lang, req.voice, req.pitch, req.text, rate]);
