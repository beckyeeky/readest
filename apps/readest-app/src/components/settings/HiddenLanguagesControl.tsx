import clsx from 'clsx';
import React, { useMemo } from 'react';
import { getBookLanguages } from '@/utils/book';
import { normalizePrimaryLang } from '@/services/tts/langRouting';
import { collectBookDisplayLanguages } from '@/utils/hiddenLanguages';
import { useReaderStore } from '@/store/readerStore';
import { useBookDataStore } from '@/store/bookDataStore';
import { useTranslation } from '@/hooks/useTranslation';
import { getVoiceLanguageName } from '@/components/tts/VoiceList';

interface HiddenLanguagesControlProps {
  bookKey: string;
  value: string[];
  onChange: (next: string[]) => void;
}

const HiddenLanguagesControl: React.FC<HiddenLanguagesControlProps> = ({
  bookKey,
  value,
  onChange,
}) => {
  const _ = useTranslation();
  const { getView } = useReaderStore();
  const { getBookData } = useBookDataStore();

  const normalizedHidden = useMemo(() => {
    const out: string[] = [];
    const seen = new Set<string>();
    for (const raw of value) {
      const code = normalizePrimaryLang(raw);
      if (!code || seen.has(code)) continue;
      seen.add(code);
      out.push(code);
    }
    return out;
  }, [value]);

  const languages = useMemo(() => {
    const view = bookKey ? getView(bookKey) : null;
    const book = bookKey ? getBookData(bookKey)?.book : undefined;
    const docs = view?.renderer?.getContents?.().map((content) => content.doc) ?? [];
    const bookLangs = book ? getBookLanguages(book) : [];
    const merged = collectBookDisplayLanguages(docs, [...bookLangs, ...normalizedHidden]);
    return merged;
  }, [bookKey, getView, getBookData, normalizedHidden]);

  const hiddenSet = useMemo(() => new Set(normalizedHidden), [normalizedHidden]);

  const handleToggle = (code: string) => {
    if (hiddenSet.has(code)) {
      onChange(normalizedHidden.filter((item) => item !== code));
    } else {
      onChange([...normalizedHidden, code]);
    }
  };

  return (
    <div className='flex flex-col gap-2 py-3 pe-4'>
      <div className='flex items-center justify-between gap-2'>
        <span className='settings-content font-medium'>{_('Hide Languages')}</span>
        {normalizedHidden.length > 0 && (
          <button
            type='button'
            onClick={() => onChange([])}
            className='btn btn-ghost btn-xs text-base-content/70'
          >
            {_('Show All')}
          </button>
        )}
      </div>
      <p className='text-base-content/60 text-xs leading-relaxed'>
        {_(
          'Hide paragraphs in selected languages in bilingual books without deleting content',
        )}
      </p>
      <div role='group' aria-label={_('Hide Languages')} className='flex flex-wrap gap-2 pt-1'>
        {languages.map((code) => {
          const isHidden = hiddenSet.has(code);
          return (
            <button
              key={code}
              type='button'
              aria-pressed={isHidden}
              onClick={() => handleToggle(code)}
              className={clsx(
                'btn btn-xs eink-bordered rounded-full px-3',
                isHidden
                  ? 'btn-contrast line-through'
                  : 'btn-ghost text-base-content/80',
              )}
            >
              {getVoiceLanguageName(code)}
            </button>
          );
        })}
      </div>
    </div>
  );
};

export default HiddenLanguagesControl;
