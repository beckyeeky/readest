import React, { useEffect, useMemo, useState } from 'react';
import { MdClose, MdSearch } from 'react-icons/md';
import { PiSpinner } from 'react-icons/pi';
import { useAuth } from '@/context/AuthContext';
import { useAppRouter } from '@/hooks/useAppRouter';
import { useTranslation } from '@/hooks/useTranslation';
import { useVoicePreview } from '@/hooks/useVoicePreview';
import { getBookProgress } from '@/store/readerProgressStore';
import type {
  TTSLangRoutingConfig,
  TTSVoice,
  TTSVoicesGroup,
} from '@/services/tts/types';
import { MULTILINGUAL_LANG } from '@/services/tts/types';
import type { VoiceLibrary } from '@/services/tts/voiceLibrary';
import { getPagePreviewText, getSampleText } from '@/services/tts/voicePreviewText';
import { navigateToLogin, navigateToProfile } from '@/utils/nav';
import VoiceList, { getVoiceLanguageName } from '@/components/tts/VoiceList';
import { BoxedList, SettingsRow, SettingsSelect } from './primitives';
import SubPageHeader from './SubPageHeader';

interface TTSLangRoutingPageProps {
  library: VoiceLibrary | null;
  initialLang: string;
  bookKey: string | null;
  config: TTSLangRoutingConfig;
  onChange: (next: TTSLangRoutingConfig) => void;
  onBack: () => void;
  onLeave?: (section: string) => void;
}

const RATE_OPTIONS = [
  { value: '', label: 'global' },
  { value: '0.7', label: '0.7x' },
  { value: '0.8', label: '0.8x' },
  { value: '0.9', label: '0.9x' },
  { value: '1', label: '1.0x' },
  { value: '1.1', label: '1.1x' },
  { value: '1.2', label: '1.2x' },
  { value: '1.3', label: '1.3x' },
  { value: '1.5', label: '1.5x' },
  { value: '1.75', label: '1.75x' },
  { value: '2', label: '2.0x' },
];

const sectionKey = (group: TTSVoicesGroup) => `${group.engine}/${group.id}`;

const TTSLangRoutingPage: React.FC<TTSLangRoutingPageProps> = ({
  library,
  initialLang,
  bookKey,
  config,
  onChange,
  onBack,
  onLeave,
}) => {
  const _ = useTranslation();
  const router = useAppRouter();
  const { user } = useAuth();
  const [lang, setLang] = useState(initialLang);
  const [groups, setGroups] = useState<TTSVoicesGroup[] | null>(null);
  const [section, setSection] = useState('');
  const [query, setQuery] = useState('');

  const route = config.routes[lang];
  const selected = route ? { engine: route.provider, voiceId: route.voice } : null;

  useEffect(() => {
    if (!library) return;
    let current = true;
    setGroups(null);
    library.getVoices(lang).then((result) => current && setGroups(result));
    return () => {
      current = false;
    };
  }, [library, lang]);

  const activeSection = groups?.some((group) => sectionKey(group) === section) ? section : '';
  const shownGroups =
    groups && activeSection
      ? groups.filter((group) => sectionKey(group) === activeSection)
      : groups;
  const sections = [
    { value: '', label: _('All') },
    ...(groups ?? []).map((group) => ({
      value: sectionKey(group),
      label: group.literalName ? group.name : _(group.name),
    })),
  ];

  const preview = useVoicePreview(
    (voice: TTSVoice) => {
      const voiceLang = voice.lang === MULTILINGUAL_LANG ? lang : voice.lang;
      const pageText = bookKey ? getPagePreviewText(getBookProgress(bookKey)?.range, lang) : null;
      return pageText
        ? { text: pageText, lang }
        : { text: getSampleText(voiceLang), lang: voiceLang };
    },
    () => onLeave?.(activeSection),
  );

  const languages = useMemo(() => {
    const codes = new Set(['zh', 'en', lang, ...(library?.languages ?? [])]);
    return [...codes]
      .filter(Boolean)
      .map((code) => ({ value: code, label: getVoiceLanguageName(code) }))
      .sort((a, b) => a.label.localeCompare(b.label));
  }, [library, lang]);

  const handleSelect = (group: TTSVoicesGroup, voice: TTSVoice) => {
    if (!group.engine) return;
    onChange({
      ...config,
      routes: {
        ...config.routes,
        [lang]: {
          provider: group.engine,
          voice: voice.id,
          ...(route?.rate !== undefined ? { rate: route.rate } : {}),
        },
      },
    });
  };

  const handleRateChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    if (!route) return;
    const raw = event.target.value;
    const nextRate = raw ? Number(raw) : undefined;
    onChange({
      ...config,
      routes: {
        ...config.routes,
        [lang]: {
          provider: route.provider,
          voice: route.voice,
          ...(nextRate !== undefined && Number.isFinite(nextRate) ? { rate: nextRate } : {}),
        },
      },
    });
  };

  const handleClearRoute = () => {
    const nextRoutes = { ...config.routes };
    delete nextRoutes[lang];
    onChange({ ...config, routes: nextRoutes });
  };

  const handleUpgrade = () => {
    onLeave?.(activeSection);
    if (user) navigateToProfile(router);
    else navigateToLogin(router);
  };

  const handleLangChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    preview.stop();
    setLang(event.target.value);
  };

  const handleSectionChange = (event: React.ChangeEvent<HTMLSelectElement>) => {
    preview.stop();
    setSection(event.target.value);
  };

  const rateOptions = RATE_OPTIONS.map((opt) => ({
    value: opt.value,
    label: opt.value === '' ? _('Follow Global Speed') : opt.label,
  }));

  return (
    <div className='my-4 w-full space-y-6'>
      <SubPageHeader
        parentLabel={_('TTS')}
        currentLabel={getVoiceLanguageName(lang)}
        description={_('Automatically switch TTS engine, voice, and speed by paragraph language')}
        onBack={onBack}
      />
      <BoxedList>
        <SettingsRow label={_('Language')}>
          <SettingsSelect
            value={lang}
            onChange={handleLangChange}
            ariaLabel={_('Language')}
            options={languages}
          />
        </SettingsRow>
        <SettingsRow label={_('Voice Engine')}>
          <SettingsSelect
            value={activeSection}
            onChange={handleSectionChange}
            ariaLabel={_('Voice Engine')}
            options={sections}
          />
        </SettingsRow>
        <SettingsRow label={_('Speed Override')}>
          <SettingsSelect
            value={route?.rate !== undefined ? String(route.rate) : ''}
            onChange={handleRateChange}
            ariaLabel={_('Speed Override')}
            disabled={!route}
            options={rateOptions}
          />
        </SettingsRow>
        {route && (
          <div className='flex justify-end px-4 py-2'>
            <button
              type='button'
              onClick={handleClearRoute}
              className='btn btn-ghost btn-sm text-base-content/70'
            >
              {_('Use Global Default Voice')}
            </button>
          </div>
        )}
      </BoxedList>
      <div className='flex flex-col gap-4'>
        <div className='eink-bordered bg-base-100 focus-within:ring-base-content/15 eink:focus-within:ring-base-content flex h-9 w-full items-center rounded-lg focus-within:ring-2'>
          <MdSearch className='text-base-content/50 ms-3 h-4 w-4 shrink-0' />
          <input
            type='text'
            value={query}
            spellCheck={false}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => event.stopPropagation()}
            placeholder={_('Filter voices')}
            aria-label={_('Filter voices')}
            className='settings-content min-w-0 flex-1 bg-transparent px-2 focus:outline-hidden'
          />
          {query && (
            <button
              type='button'
              onClick={() => setQuery('')}
              className='btn btn-ghost h-8 min-h-8 w-8 shrink-0 p-0'
              title={_('Clear')}
              aria-label={_('Clear')}
            >
              <MdClose className='text-base-content/60 h-4 w-4' />
            </button>
          )}
        </div>
        {shownGroups ? (
          <VoiceList
            key={`${lang}-${activeSection}`}
            groups={shownGroups}
            query={query}
            selected={selected}
            onSelect={handleSelect}
            onUpgrade={handleUpgrade}
            preview={preview}
          />
        ) : (
          <div className='flex justify-center py-8' aria-busy='true'>
            <PiSpinner className='text-base-content/60 h-6 w-6 animate-spin' />
          </div>
        )}
      </div>
    </div>
  );
};

export default TTSLangRoutingPage;
