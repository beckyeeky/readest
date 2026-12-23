import {
  detectLanguageFromText,
  getExplicitElementLang,
  normalizePrimaryLang,
} from '@/services/tts/langRouting';

export const HIDDEN_LANG_ATTR = 'data-readest-lang-hidden';

export const COMMON_BILINGUAL_LANGS = ['zh', 'en', 'ja', 'ko', 'fr', 'de', 'es'] as const;

const BLOCK_SELECTOR = 'p, li, blockquote, dd, dt, figcaption, h1, h2, h3, h4, h5, h6, td, th, div';
const LANG_ATTR_SELECTOR = '[lang], [xml\\:lang]';
const MAX_SCANNED_LANG_NODES = 200;
const XML_NS = 'http://www.w3.org/XML/1998/namespace';

const CLASS_LANG_ALIASES: Record<string, string> = {
  zh: 'zh',
  'zh-cn': 'zh',
  'zh-tw': 'zh',
  'zh-hk': 'zh',
  'zh-hans': 'zh',
  'zh-hant': 'zh',
  cn: 'zh',
  chinese: 'zh',
  en: 'en',
  'en-us': 'en',
  'en-gb': 'en',
  english: 'en',
  ja: 'ja',
  jp: 'ja',
  japanese: 'ja',
  ko: 'ko',
  kr: 'ko',
  korean: 'ko',
  fr: 'fr',
  french: 'fr',
  de: 'de',
  german: 'de',
  es: 'es',
  spanish: 'es',
};

const getOwnExplicitLang = (el: Element): string => {
  const raw =
    el.getAttribute?.('lang') ||
    el.getAttributeNS?.(XML_NS, 'lang') ||
    el.getAttribute?.('xml:lang') ||
    '';
  return normalizePrimaryLang(raw);
};

const detectClassLangHint = (el: Element): string => {
  const classes = el.classList;
  if (!classes || classes.length === 0) return '';
  for (let i = 0; i < classes.length; i++) {
    const token = classes[i]!.toLowerCase().replace(/_/g, '-');
    const direct = CLASS_LANG_ALIASES[token];
    if (direct) return direct;
    if (token.startsWith('lang-')) {
      const rest = token.slice(5);
      const aliased = CLASS_LANG_ALIASES[rest] ?? normalizePrimaryLang(rest);
      if (aliased) return aliased;
    }
  }
  return '';
};

const hasDifferentExplicitChildLang = (el: Element, ownLang: string): boolean => {
  const descendants = el.querySelectorAll(LANG_ATTR_SELECTOR);
  for (let i = 0; i < descendants.length; i++) {
    const childLang = getOwnExplicitLang(descendants[i]!);
    if (childLang && childLang !== ownLang) return true;
  }
  return false;
};

const hasVisibleExplicitInlineChild = (el: Element, hiddenSet: Set<string>): boolean => {
  const descendants = el.querySelectorAll(LANG_ATTR_SELECTOR);
  for (let i = 0; i < descendants.length; i++) {
    const childLang = getOwnExplicitLang(descendants[i]!);
    if (childLang && !hiddenSet.has(childLang)) return true;
  }
  return false;
};

/**
 * Tags elements in `doc.body` whose language belongs to `hiddenLanguages` with
 * `data-readest-lang-hidden="true"` so CSS hides them without deleting content
 * or disturbing CFIs, annotations, and bookmarks.
 */
export const applyHiddenLanguages = (
  doc: Document | null | undefined,
  hiddenLanguages?: string[] | null,
): void => {
  if (!doc?.body) return;

  const previouslyHidden = doc.querySelectorAll(`[${HIDDEN_LANG_ATTR}]`);
  for (let i = 0; i < previouslyHidden.length; i++) {
    previouslyHidden[i]!.removeAttribute(HIDDEN_LANG_ATTR);
  }

  if (!hiddenLanguages || hiddenLanguages.length === 0) return;

  const hiddenSet = new Set<string>();
  for (const code of hiddenLanguages) {
    const norm = normalizePrimaryLang(code);
    if (norm) hiddenSet.add(norm);
  }
  if (hiddenSet.size === 0) return;

  // Pass 1: explicit lang/xml:lang descendants inside <body> (never <html>/<body>
  // and never containers wrapping a child with a different explicit language).
  const explicitEls = doc.body.querySelectorAll(LANG_ATTR_SELECTOR);
  for (let i = 0; i < explicitEls.length; i++) {
    const el = explicitEls[i]!;
    const lang = getOwnExplicitLang(el);
    if (lang && hiddenSet.has(lang) && !hasDifferentExplicitChildLang(el, lang)) {
      el.setAttribute(HIDDEN_LANG_ATTR, 'true');
    }
  }

  // Pass 2: leaf block elements via class hints or script ratio detection.
  const blocks = doc.body.querySelectorAll(BLOCK_SELECTOR);
  for (let i = 0; i < blocks.length; i++) {
    const el = blocks[i]!;
    if (el.hasAttribute(HIDDEN_LANG_ATTR)) continue;
    if (el.closest(`[${HIDDEN_LANG_ATTR}="true"]`)) continue;
    if (el.querySelector(BLOCK_SELECTOR)) continue;
    const text = (el.textContent ?? '').trim();
    if (!text) continue;
    if (hasVisibleExplicitInlineChild(el, hiddenSet)) continue;

    const lang =
      getExplicitElementLang(el) || detectClassLangHint(el) || detectLanguageFromText(text);
    if (lang && hiddenSet.has(lang)) {
      el.setAttribute(HIDDEN_LANG_ATTR, 'true');
    }
  }
};

/**
 * Collects displayable primary language codes for the bilingual hide-language UI:
 * `zh` and `en` first, then any extra languages declared on the book or found in
 * open section documents, then the remaining common bilingual languages.
 */
export const collectBookDisplayLanguages = (
  docs: Array<Document | null | undefined>,
  bookLangs?: string[],
): string[] => {
  const ordered: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string | null) => {
    const norm = normalizePrimaryLang(raw);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    ordered.push(norm);
  };

  add('zh');
  add('en');

  for (const code of bookLangs ?? []) add(code);

  for (const doc of docs) {
    if (!doc?.body) continue;
    const els = doc.body.querySelectorAll(LANG_ATTR_SELECTOR);
    const limit = Math.min(els.length, MAX_SCANNED_LANG_NODES);
    for (let i = 0; i < limit; i++) {
      add(getOwnExplicitLang(els[i]!));
    }
  }

  for (const code of COMMON_BILINGUAL_LANGS) add(code);

  return ordered;
};
