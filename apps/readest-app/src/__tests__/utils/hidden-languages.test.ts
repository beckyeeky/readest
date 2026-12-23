// @vitest-environment happy-dom
import { describe, expect, it } from 'vitest';
import {
  applyHiddenLanguages,
  collectBookDisplayLanguages,
  HIDDEN_LANG_ATTR,
} from '@/utils/hiddenLanguages';
import { getStyles } from '@/utils/style';
import {
  DEFAULT_ANNOTATOR_CONFIG,
  DEFAULT_BOOK_FONT,
  DEFAULT_BOOK_LANGUAGE,
  DEFAULT_BOOK_LAYOUT,
  DEFAULT_BOOK_STYLE,
  DEFAULT_SCREEN_CONFIG,
  DEFAULT_TRANSLATOR_CONFIG,
  DEFAULT_TTS_CONFIG,
  DEFAULT_VIEW_CONFIG,
} from '@/services/constants';
import type { ViewSettings } from '@/types/book';

const makeViewSettings = (overrides: Partial<ViewSettings> = {}): ViewSettings =>
  ({
    ...DEFAULT_BOOK_FONT,
    ...DEFAULT_BOOK_LAYOUT,
    ...DEFAULT_BOOK_LANGUAGE,
    ...DEFAULT_BOOK_STYLE,
    ...DEFAULT_VIEW_CONFIG,
    ...DEFAULT_TTS_CONFIG,
    ...DEFAULT_TRANSLATOR_CONFIG,
    ...DEFAULT_ANNOTATOR_CONFIG,
    ...DEFAULT_SCREEN_CONFIG,
    ...overrides,
  }) as ViewSettings;

const makeDoc = (html: string, htmlLang?: string, bodyLang?: string): Document => {
  const doc = document.implementation.createHTMLDocument('Test');
  if (htmlLang) doc.documentElement.setAttribute('lang', htmlLang);
  if (bodyLang) doc.body.setAttribute('lang', bodyLang);
  doc.body.innerHTML = html;
  return doc;
};

describe('hiddenLanguages', () => {
  it('hides explicit lang paragraphs while leaving other languages visible', () => {
    const doc = makeDoc(`
      <p id="zh" lang="zh-CN">你好，世界。</p>
      <p id="en" lang="en-US">Hello, world.</p>
    `);
    applyHiddenLanguages(doc, ['zh']);
    expect(doc.getElementById('zh')?.getAttribute(HIDDEN_LANG_ATTR)).toBe('true');
    expect(doc.getElementById('en')?.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
  });

  it('never hides html, body, or a container wrapping a child with a different explicit language', () => {
    const doc = makeDoc(
      `
      <section id="wrap" lang="en">
        <p id="en-child">English paragraph.</p>
        <p id="zh-child" lang="zh">中文段落。</p>
      </section>
    `,
      'en',
      'en',
    );
    applyHiddenLanguages(doc, ['en']);
    expect(doc.documentElement.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
    expect(doc.body.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
    expect(doc.getElementById('wrap')?.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
    expect(doc.getElementById('en-child')?.getAttribute(HIDDEN_LANG_ATTR)).toBe('true');
    expect(doc.getElementById('zh-child')?.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
  });

  it('hides only the matching inline span inside a mixed-language paragraph', () => {
    const doc = makeDoc(`
      <p id="mix">
        <span id="s-en" lang="en">Hello</span>
        <span id="s-zh" lang="zh">你好</span>
      </p>
    `);
    applyHiddenLanguages(doc, ['zh']);
    expect(doc.getElementById('mix')?.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
    expect(doc.getElementById('s-en')?.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
    expect(doc.getElementById('s-zh')?.getAttribute(HIDDEN_LANG_ATTR)).toBe('true');
  });

  it('hides untagged class-hinted and plain-text paragraphs via script detection', () => {
    const doc = makeDoc(`
      <p id="cls-zh" class="zh">第一段中文内容</p>
      <p id="cls-en" class="en">First English paragraph</p>
      <p id="txt-zh">这是纯中文段落，没有任何标签。</p>
      <p id="txt-en">This is a plain English paragraph with no lang attribute.</p>
    `);
    applyHiddenLanguages(doc, ['en']);
    expect(doc.getElementById('cls-zh')?.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
    expect(doc.getElementById('cls-en')?.getAttribute(HIDDEN_LANG_ATTR)).toBe('true');
    expect(doc.getElementById('txt-zh')?.hasAttribute(HIDDEN_LANG_ATTR)).toBe(false);
    expect(doc.getElementById('txt-en')?.getAttribute(HIDDEN_LANG_ATTR)).toBe('true');
  });

  it('clears all hidden markers when reset to empty', () => {
    const doc = makeDoc(`<p id="zh" lang="zh">你好</p><p id="en" lang="en">Hello</p>`);
    applyHiddenLanguages(doc, ['zh']);
    expect(doc.getElementById('zh')?.getAttribute(HIDDEN_LANG_ATTR)).toBe('true');
    applyHiddenLanguages(doc, []);
    expect(doc.querySelectorAll(`[${HIDDEN_LANG_ATTR}]`).length).toBe(0);
  });

  it('collects display languages with zh and en first followed by document/book extras', () => {
    const doc = makeDoc(`<p lang="ja-JP">こんにちは</p><p lang="zh-CN">你好</p>`);
    const langs = collectBookDisplayLanguages([doc], ['fr-FR']);
    expect(langs.slice(0, 4)).toEqual(['zh', 'en', 'fr', 'ja']);
  });

  it('emits hidden-language CSS rule only when hiddenLanguages is non-empty', () => {
    const withoutHidden = getStyles(makeViewSettings({ hiddenLanguages: [] }));
    const withHidden = getStyles(makeViewSettings({ hiddenLanguages: ['en'] }));
    expect(withoutHidden).not.toContain(`[${HIDDEN_LANG_ATTR}="true"]`);
    expect(withHidden).toContain(`[${HIDDEN_LANG_ATTR}="true"] { display: none !important; }`);
  });
});
