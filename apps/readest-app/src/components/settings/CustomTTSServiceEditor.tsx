import React, { useRef, useState } from 'react';
import {
  PiCaretDown,
  PiCaretUp,
  PiClipboardText,
  PiCloudArrowDown,
  PiPlay,
  PiPlus,
  PiSpinner,
  PiTrash,
} from 'react-icons/pi';
import { useEnv } from '@/context/EnvContext';
import { useTranslation } from '@/hooks/useTranslation';
import { useCustomTTSStore } from '@/store/customTTSStore';
import {
  customVoiceId,
  discoverServiceVoices,
  isDashScopeQwenTTSModel,
  isDashScopeService,
  isElevenLabsService,
  isFishService,
  isMiMoService,
  isSiliconFlowService,
  OpenAICompatibleSpeechProvider,
  speechEndpoint,
} from '@/services/tts/providers/openaiCompatible';
import {
  dedupeVoiceProfiles,
  getServiceVoiceProfiles,
  normalizeVoiceProfile,
  parseVoiceBatchText,
} from '@/services/tts/providers/customVoiceProfiles';
import type { CustomTTSService, CustomTTSVoiceProfile } from '@/types/customTTS';
import {
  BoxedList,
  SettingLabel,
  SettingsRow,
  SettingsSelect,
  SettingsSwitchRow,
} from './primitives';
import SubPageHeader from './SubPageHeader';

const BASE_URL_PRESETS = [
  'https://api.openai.com/v1',
  'https://api.siliconflow.cn/v1',
  'https://dashscope.aliyuncs.com',
  'https://dashscope-intl.aliyuncs.com',
  'http://127.0.0.1:8880/v1',
  'https://api.fish.audio/compat/v1',
  'https://api.xiaomimimo.com',
  'https://api.elevenlabs.io/v1',
];

const MODEL_PRESETS = [
  'gpt-4o-mini-tts',
  'tts-1',
  'tts-1-hd',
  'kokoro',
  'FunAudioLLM/CosyVoice2-0.5B',
  'IndexTeam/IndexTTS-2',
  'fnlp/MOSS-TTSD-v0.5',
  'cosyvoice-v3-flash',
  'cosyvoice-v3-plus',
  'cosyvoice-v2',
  'qwen3-tts-flash',
];

const VOICE_LANG_OPTIONS = [
  { value: '', label: 'Multilingual (Auto)' },
  { value: 'zh-CN', label: '中文 (zh-CN)' },
  { value: 'en-US', label: 'English (en-US)' },
  { value: 'ja-JP', label: '日本語 (ja-JP)' },
  { value: 'ko-KR', label: '한국어 (ko-KR)' },
  { value: 'fr-FR', label: 'Français (fr-FR)' },
  { value: 'de-DE', label: 'Deutsch (de-DE)' },
  { value: 'es-ES', label: 'Español (es-ES)' },
];

type Draft = Omit<CustomTTSService, 'id' | 'addedAt' | 'updatedAt'>;
type VoiceRow = CustomTTSVoiceProfile & { rowKey: string };

const Field: React.FC<{ id: string; label: string; children: React.ReactNode }> = ({
  id,
  label,
  children,
}) => (
  <div className='flex flex-col gap-2 py-3 pe-4'>
    <SettingLabel as='label' htmlFor={id}>
      {label}
    </SettingLabel>
    {children}
  </div>
);

const mergeProfiles = (
  existing: VoiceRow[],
  incoming: CustomTTSVoiceProfile[],
  makeKey: () => string,
): VoiceRow[] => {
  const next = existing.map((row) => ({ ...row }));
  const indexByVoice = new Map<string, number>();
  next.forEach((row, index) => {
    const key = row.voice.trim();
    if (key && !indexByVoice.has(key)) indexByVoice.set(key, index);
  });

  for (const raw of incoming) {
    const profile = normalizeVoiceProfile(raw);
    if (!profile) continue;
    const foundIndex = indexByVoice.get(profile.voice);
    if (foundIndex === undefined) {
      indexByVoice.set(profile.voice, next.length);
      next.push({ ...profile, rowKey: makeKey() });
    } else {
      const current = next[foundIndex]!;
      next[foundIndex] = {
        ...current,
        ...(current.label || profile.label ? { label: current.label ?? profile.label } : {}),
        ...(current.lang || profile.lang ? { lang: current.lang ?? profile.lang } : {}),
        ...(current.model || profile.model ? { model: current.model ?? profile.model } : {}),
        ...(current.instructions || profile.instructions
          ? { instructions: current.instructions ?? profile.instructions }
          : {}),
      };
    }
  }
  return next;
};

const playAudioBuffer = async (audio: ArrayBuffer) => {
  const isWav = new TextDecoder().decode(audio.slice(0, 4)) === 'RIFF';
  const url = URL.createObjectURL(
    new Blob([audio], { type: isWav ? 'audio/wav' : 'audio/mpeg' }),
  );
  const player = new Audio(url);
  player.onended = () => URL.revokeObjectURL(url);
  await player.play();
};

interface CustomTTSServiceEditorProps {
  service?: CustomTTSService;
  onBack: () => void;
}

const CustomTTSServiceEditor: React.FC<CustomTTSServiceEditorProps> = ({ service, onBack }) => {
  const _ = useTranslation();
  const { envConfig } = useEnv();
  const rowSeq = useRef(0);
  const makeRowKey = () => {
    rowSeq.current += 1;
    return `voice-row-${rowSeq.current}`;
  };

  const [initialVoices] = useState<{ rows: VoiceRow[]; expanded: Record<string, boolean> }>(() => {
    const profiles = service ? getServiceVoiceProfiles(service) : [];
    const expanded: Record<string, boolean> = {};
    const rows = profiles.map((profile, idx) => {
      const rowKey = `voice-init-${idx}`;
      if (profile.lang || profile.model || profile.instructions) {
        expanded[rowKey] = true;
      }
      return { ...profile, rowKey };
    });
    return { rows, expanded };
  });

  const [draft, setDraft] = useState<Draft>(
    service ?? { name: '', baseUrl: BASE_URL_PRESETS[0]!, model: MODEL_PRESETS[0]! },
  );
  const [voiceRows, setVoiceRows] = useState<VoiceRow[]>(initialVoices.rows);
  const [expandedRows, setExpandedRows] = useState<Record<string, boolean>>(initialVoices.expanded);
  const [showBatchImport, setShowBatchImport] = useState(false);
  const [batchText, setBatchText] = useState('');
  const [discoveredVoices, setDiscoveredVoices] = useState<CustomTTSVoiceProfile[] | null>(null);
  const [selectedDiscovered, setSelectedDiscovered] = useState<Set<string>>(() => new Set());
  const [fetchingVoices, setFetchingVoices] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testingVoiceKey, setTestingVoiceKey] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [voiceCount, setVoiceCount] = useState<number | null>(null);

  const canSave = !!draft.name.trim() && !!draft.baseUrl.trim() && !!draft.model.trim();
  const hideInstructions = isFishService(draft) || isElevenLabsService(draft);
  const hideFormat =
    isMiMoService(draft) ||
    hideInstructions ||
    (isDashScopeService(draft) && isDashScopeQwenTTSModel(draft.model));

  const update = (patch: Partial<Draft>) => {
    setDraft((d) => {
      const next: Draft = { ...d, ...patch };
      if (!service && patch.baseUrl !== undefined && d.model === MODEL_PRESETS[0]) {
        if (isSiliconFlowService({ baseUrl: patch.baseUrl })) {
          next.model = 'FunAudioLLM/CosyVoice2-0.5B';
        } else if (isDashScopeService({ baseUrl: patch.baseUrl })) {
          next.model = 'cosyvoice-v3-flash';
        }
      }
      return next;
    });
    setError('');
    setVoiceCount(null);
  };

  const cleaned = (): Draft => {
    const profiles = dedupeVoiceProfiles(voiceRows.map(({ rowKey: _key, ...p }) => p));
    return {
      ...draft,
      name: draft.name.trim(),
      baseUrl: draft.baseUrl.trim(),
      model: draft.model.trim(),
      instructions: draft.instructions?.trim() || undefined,
      // A cleared list stays '' rather than undefined, so it syncs.
      voices: profiles.length > 0 ? profiles.map((p) => p.voice).join(', ') : '',
      voiceProfiles:
        profiles.length > 0 ? profiles : service?.voiceProfiles !== undefined ? [] : undefined,
    };
  };

  const handleAddVoice = () => {
    const rowKey = makeRowKey();
    setVoiceRows((prev) => [...prev, { rowKey, voice: '' }]);
    setError('');
    setVoiceCount(null);
  };

  const handleUpdateVoiceRow = (rowKey: string, patch: Partial<CustomTTSVoiceProfile>) => {
    setVoiceRows((prev) =>
      prev.map((row) => (row.rowKey === rowKey ? { ...row, ...patch } : row)),
    );
    setError('');
    setVoiceCount(null);
  };

  const handleRemoveVoiceRow = (rowKey: string) => {
    setVoiceRows((prev) => prev.filter((row) => row.rowKey !== rowKey));
    setExpandedRows((prev) => {
      const next = { ...prev };
      delete next[rowKey];
      return next;
    });
    setError('');
    setVoiceCount(null);
  };

  const handleToggleRowOptions = (rowKey: string) => {
    setExpandedRows((prev) => ({ ...prev, [rowKey]: !prev[rowKey] }));
  };

  const handleApplyBatchImport = () => {
    const parsed = parseVoiceBatchText(batchText);
    if (parsed.length > 0) {
      setVoiceRows((prev) => mergeProfiles(prev, parsed, makeRowKey));
      setError('');
      setVoiceCount(null);
    }
    setBatchText('');
    setShowBatchImport(false);
  };

  const handleFetchVoices = async () => {
    setFetchingVoices(true);
    setError('');
    setVoiceCount(null);
    const probe: CustomTTSService = { ...cleaned(), id: 'fetch', addedAt: 0, updatedAt: 0 };
    try {
      const found = await discoverServiceVoices(probe);
      if (found.length === 0) {
        setError(_('No voices found from service'));
        setDiscoveredVoices(null);
        return;
      }
      setDiscoveredVoices(found);
      const existing = new Set(voiceRows.map((row) => row.voice.trim()).filter(Boolean));
      const defaultSelected = found.filter((v) => !existing.has(v.voice)).map((v) => v.voice);
      setSelectedDiscovered(new Set(defaultSelected));
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
    } finally {
      setFetchingVoices(false);
    }
  };

  const handleToggleDiscovered = (voice: string) => {
    setSelectedDiscovered((prev) => {
      const next = new Set(prev);
      if (next.has(voice)) next.delete(voice);
      else next.add(voice);
      return next;
    });
  };

  const handleToggleSelectAllDiscovered = () => {
    if (!discoveredVoices) return;
    const allSelected = discoveredVoices.every((v) => selectedDiscovered.has(v.voice));
    setSelectedDiscovered(allSelected ? new Set() : new Set(discoveredVoices.map((v) => v.voice)));
  };

  const handleImportDiscovered = () => {
    if (!discoveredVoices) return;
    const chosen = discoveredVoices.filter((v) => selectedDiscovered.has(v.voice));
    if (chosen.length > 0) {
      setVoiceRows((prev) => mergeProfiles(prev, chosen, makeRowKey));
      setError('');
      setVoiceCount(null);
    }
    setDiscoveredVoices(null);
    setSelectedDiscovered(new Set());
  };

  // Lists the service's voices and speaks a short sample with the first one,
  // straight from this device.
  const handleTest = async () => {
    setTesting(true);
    setError('');
    setVoiceCount(null);
    const test: CustomTTSService = { ...cleaned(), id: 'test', addedAt: 0, updatedAt: 0 };
    try {
      const provider = new OpenAICompatibleSpeechProvider(
        () => [test],
        async () => true,
      );
      const voices = await provider.getAllVoices();
      const first = voices[0]!;
      const isZh = first.lang?.toLowerCase().startsWith('zh');
      const { audio } = await provider.synthesize(
        {
          lang: isZh ? 'zh-CN' : 'en',
          text: isZh
            ? '你好，这是当前音色的试听效果。'
            : _('Hello! This is how this voice sounds.'),
          voice: first.id,
          pitch: 1,
        },
        new AbortController().signal,
      );
      setVoiceCount(voices.length);
      await playAudioBuffer(audio);
    } catch (err) {
      // The URL it tried, so a wrong base URL is easy to spot.
      const message = err instanceof Error ? err.message : String(err);
      setError(`${message}\n${speechEndpoint(test)}`);
    } finally {
      setTesting(false);
    }
  };

  const handleTestVoice = async (row: VoiceRow) => {
    const profile = normalizeVoiceProfile(row);
    if (!profile) return;
    setTestingVoiceKey(row.rowKey);
    setError('');
    const test: CustomTTSService = {
      ...cleaned(),
      id: 'test',
      voices: profile.voice,
      voiceProfiles: [profile],
      addedAt: 0,
      updatedAt: 0,
    };
    const isZh = profile.lang?.toLowerCase().startsWith('zh');
    try {
      const provider = new OpenAICompatibleSpeechProvider(
        () => [test],
        async () => true,
      );
      const { audio } = await provider.synthesize(
        {
          lang: isZh ? 'zh-CN' : 'en',
          text: isZh
            ? '你好，这是当前音色的试听效果。'
            : _('Hello! This is how this voice sounds.'),
          voice: customVoiceId(test.id, profile.voice),
          pitch: 1,
        },
        new AbortController().signal,
      );
      await playAudioBuffer(audio);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(
        `${message}\n${speechEndpoint(test, encodeURIComponent(profile.voice), profile.model)}`,
      );
    } finally {
      setTestingVoiceKey(null);
    }
  };

  const handleSave = () => {
    const store = useCustomTTSStore.getState();
    if (service) store.updateService(service.id, cleaned());
    else store.addService(cleaned());
    void store.saveCustomTTSServices(envConfig);
    onBack();
  };

  const handleDelete = () => {
    if (!service) return;
    const store = useCustomTTSStore.getState();
    store.removeService(service.id);
    void store.saveCustomTTSServices(envConfig);
    onBack();
  };

  const inputClass = 'input input-sm eink-bordered w-full';
  const allDiscoveredSelected =
    !!discoveredVoices &&
    discoveredVoices.length > 0 &&
    discoveredVoices.every((v) => selectedDiscovered.has(v.voice));

  return (
    <div className='my-4 w-full space-y-6'>
      <SubPageHeader
        parentLabel={_('Custom TTS Services')}
        currentLabel={service ? service.name : _('Add TTS Service')}
        description={_(
          'Use your own API key with an OpenAI-compatible speech service. Requests go directly from this device to the service.',
        )}
        onBack={onBack}
      />

      <BoxedList>
        <Field id='tts-name' label={_('Name')}>
          <input
            id='tts-name'
            type='text'
            className={inputClass}
            value={draft.name}
            onChange={(e) => update({ name: e.target.value })}
            placeholder='OpenAI'
          />
        </Field>
        <Field id='tts-base-url' label={_('Base URL')}>
          <input
            id='tts-base-url'
            type='text'
            dir='ltr'
            className={`${inputClass} rtl:text-right`}
            value={draft.baseUrl}
            onChange={(e) => update({ baseUrl: e.target.value })}
            list='custom-tts-base-urls'
            placeholder={BASE_URL_PRESETS[0]}
          />
          <datalist id='custom-tts-base-urls'>
            {BASE_URL_PRESETS.map((url) => (
              <option key={url} value={url} />
            ))}
          </datalist>
        </Field>
        <Field id='tts-api-key' label={_('API Key')}>
          <input
            id='tts-api-key'
            type='password'
            className={inputClass}
            value={draft.apiKey ?? ''}
            // A cleared key stays '' rather than undefined: it syncs, so
            // other devices drop it too.
            onChange={(e) => update({ apiKey: e.target.value })}
            placeholder={_('Optional for local servers')}
            autoComplete='off'
          />
        </Field>
        <Field id='tts-model' label={_('Model')}>
          <input
            id='tts-model'
            type='text'
            className={inputClass}
            value={draft.model}
            onChange={(e) => update({ model: e.target.value })}
            list='custom-tts-models'
            placeholder={MODEL_PRESETS[0]}
          />
          <datalist id='custom-tts-models'>
            {MODEL_PRESETS.map((model) => (
              <option key={model} value={model} />
            ))}
          </datalist>
        </Field>
        {!hideInstructions && (
          <Field id='tts-instructions' label={_('Instructions')}>
            <textarea
              id='tts-instructions'
              className='textarea textarea-sm eink-bordered w-full'
              rows={3}
              value={draft.instructions ?? ''}
              onChange={(e) => update({ instructions: e.target.value })}
              placeholder={_('Optional, for models that accept a speaking style')}
            />
          </Field>
        )}
        {!hideFormat && (
          <SettingsRow label={_('Format')}>
            <SettingsSelect
              value={draft.responseFormat ?? 'mp3'}
              onChange={(e) =>
                update({ responseFormat: e.target.value as CustomTTSService['responseFormat'] })
              }
              ariaLabel={_('Format')}
              options={[
                { value: 'mp3', label: 'MP3' },
                { value: 'wav', label: 'WAV' },
                { value: 'none', label: _('Default') },
              ]}
            />
          </SettingsRow>
        )}
        <SettingsSwitchRow
          label={_('Enabled')}
          checked={!draft.disabled}
          onChange={() => update({ disabled: !draft.disabled || undefined })}
        />
      </BoxedList>

      <BoxedList title={_('Voices')}>
        <div className='flex flex-wrap items-center gap-2 py-3 pe-4'>
          <button
            type='button'
            className='btn btn-ghost btn-xs eink-bordered gap-1'
            onClick={handleAddVoice}
          >
            <PiPlus className='size-3.5' />
            {_('Add Voice')}
          </button>
          <button
            type='button'
            className='btn btn-ghost btn-xs eink-bordered gap-1'
            onClick={() => setShowBatchImport((prev) => !prev)}
          >
            <PiClipboardText className='size-3.5' />
            {_('Batch Import')}
          </button>
          <button
            type='button'
            className='btn btn-ghost btn-xs eink-bordered gap-1'
            onClick={handleFetchVoices}
            disabled={!draft.baseUrl.trim() || fetchingVoices}
          >
            {fetchingVoices ? (
              <PiSpinner className='size-3.5 animate-spin' />
            ) : (
              <PiCloudArrowDown className='size-3.5' />
            )}
            {_('Fetch Voices')}
          </button>
        </div>

        {showBatchImport && (
          <div className='flex flex-col gap-2 py-3 pe-4'>
            <textarea
              className='textarea textarea-sm eink-bordered w-full'
              rows={4}
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              placeholder='voice_id=Display Name'
              aria-label={_('Batch Import')}
            />
            <p className='text-base-content/60 text-xs'>
              {_(
                'Paste one voice per line or separated by commas. Optional alias: voice_id=Alias',
              )}
            </p>
            <div className='flex justify-end gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-xs'
                onClick={() => {
                  setBatchText('');
                  setShowBatchImport(false);
                }}
              >
                {_('Cancel')}
              </button>
              <button
                type='button'
                className='btn btn-contrast btn-xs'
                onClick={handleApplyBatchImport}
                disabled={!batchText.trim()}
              >
                {_('Import')}
              </button>
            </div>
          </div>
        )}

        {discoveredVoices && (
          <div className='flex flex-col gap-2 py-3 pe-4'>
            <div className='flex items-center justify-between gap-2'>
              <span className='text-base-content/70 text-xs'>
                {_('{{count}} voices available', { count: discoveredVoices.length })}
              </span>
              <button
                type='button'
                className='btn btn-ghost btn-xs'
                onClick={handleToggleSelectAllDiscovered}
              >
                {allDiscoveredSelected ? _('Clear') : _('Select All')}
              </button>
            </div>
            <div className='border-base-content/10 max-h-56 divide-y overflow-y-auto rounded-lg border'>
              {discoveredVoices.map((item) => {
                const checked = selectedDiscovered.has(item.voice);
                return (
                  <label
                    key={item.voice}
                    className='flex cursor-pointer items-center gap-2 px-3 py-2 text-sm'
                  >
                    <input
                      type='checkbox'
                      className='checkbox checkbox-xs'
                      checked={checked}
                      onChange={() => handleToggleDiscovered(item.voice)}
                    />
                    <div className='min-w-0 flex-1'>
                      <div className='flex flex-wrap items-center gap-1.5'>
                        <span className='truncate font-medium'>{item.label ?? item.voice}</span>
                        {item.model && (
                          <span className='badge badge-ghost badge-xs'>{item.model}</span>
                        )}
                      </div>
                      {item.label && item.label !== item.voice && (
                        <div className='text-base-content/50 truncate text-xs'>{item.voice}</div>
                      )}
                    </div>
                  </label>
                );
              })}
            </div>
            <div className='flex justify-end gap-2'>
              <button
                type='button'
                className='btn btn-ghost btn-xs'
                onClick={() => {
                  setDiscoveredVoices(null);
                  setSelectedDiscovered(new Set());
                }}
              >
                {_('Cancel')}
              </button>
              <button
                type='button'
                className='btn btn-contrast btn-xs'
                onClick={handleImportDiscovered}
                disabled={selectedDiscovered.size === 0}
              >
                {_('Import Selected')}
              </button>
            </div>
          </div>
        )}

        {voiceRows.length === 0 ? (
          <p className='text-base-content/60 py-3 pe-4 text-xs'>
            {_(
              'Leave empty to auto-fetch from the service or use its default voices, or add multiple voices to manage them here.',
            )}
          </p>
        ) : (
          voiceRows.map((row) => {
            const isExpanded = !!expandedRows[row.rowKey];
            const isTestingRow = testingVoiceKey === row.rowKey;
            return (
              <div key={row.rowKey} className='flex flex-col gap-2 py-3 pe-4'>
                <div className='flex flex-col gap-2 sm:flex-row sm:items-center'>
                  <input
                    type='text'
                    dir='ltr'
                    className={`${inputClass} sm:flex-[1.3] rtl:text-right`}
                    value={row.voice}
                    onChange={(e) => handleUpdateVoiceRow(row.rowKey, { voice: e.target.value })}
                    placeholder={
                      isSiliconFlowService(draft)
                        ? 'FunAudioLLM/CosyVoice2-0.5B:alex'
                        : isDashScopeService(draft)
                          ? isDashScopeQwenTTSModel(draft.model)
                            ? 'Cherry'
                            : 'longanyang'
                          : 'alloy'
                    }
                    aria-label={_('Voice ID')}
                  />
                  <input
                    type='text'
                    className={`${inputClass} sm:flex-1`}
                    value={row.label ?? ''}
                    onChange={(e) => handleUpdateVoiceRow(row.rowKey, { label: e.target.value })}
                    placeholder={_('Optional alias')}
                    aria-label={_('Display Name')}
                  />
                  <div className='flex shrink-0 items-center justify-end gap-1'>
                    <button
                      type='button'
                      className='btn btn-ghost btn-square btn-xs'
                      onClick={() => handleTestVoice(row)}
                      disabled={!canSave || !row.voice.trim() || testingVoiceKey !== null}
                      title={_('Test voice')}
                      aria-label={_('Test voice')}
                    >
                      {isTestingRow ? (
                        <PiSpinner className='size-3.5 animate-spin' />
                      ) : (
                        <PiPlay className='size-3.5' />
                      )}
                    </button>
                    <button
                      type='button'
                      className='btn btn-ghost btn-square btn-xs'
                      onClick={() => handleToggleRowOptions(row.rowKey)}
                      title={_('Voice options')}
                      aria-label={_('Voice options')}
                    >
                      {isExpanded ? (
                        <PiCaretUp className='size-3.5' />
                      ) : (
                        <PiCaretDown className='size-3.5' />
                      )}
                    </button>
                    <button
                      type='button'
                      className='btn btn-ghost btn-square btn-xs text-error'
                      onClick={() => handleRemoveVoiceRow(row.rowKey)}
                      title={_('Remove voice')}
                      aria-label={_('Remove voice')}
                    >
                      <PiTrash className='size-3.5' />
                    </button>
                  </div>
                </div>
                {isExpanded && (
                  <div className='grid grid-cols-1 gap-2 sm:grid-cols-2'>
                    <select
                      className='select select-sm eink-bordered w-full'
                      value={row.lang ?? ''}
                      onChange={(e) => handleUpdateVoiceRow(row.rowKey, { lang: e.target.value })}
                      aria-label={_('Voice language')}
                    >
                      {VOICE_LANG_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.value === '' ? _(opt.label) : opt.label}
                        </option>
                      ))}
                    </select>
                    <input
                      type='text'
                      dir='ltr'
                      className={`${inputClass} rtl:text-right`}
                      value={row.model ?? ''}
                      onChange={(e) => handleUpdateVoiceRow(row.rowKey, { model: e.target.value })}
                      list='custom-tts-models'
                      placeholder={draft.model || _('Model override')}
                      aria-label={_('Model override')}
                    />
                    {!hideInstructions && (
                      <input
                        type='text'
                        className={`${inputClass} sm:col-span-2`}
                        value={row.instructions ?? ''}
                        onChange={(e) =>
                          handleUpdateVoiceRow(row.rowKey, { instructions: e.target.value })
                        }
                        placeholder={_('Inherit service instructions')}
                        aria-label={_('Instructions override')}
                      />
                    )}
                  </div>
                )}
              </div>
            );
          })
        )}
      </BoxedList>

      <div className='flex flex-col gap-3 px-4'>
        {error && <p className='text-error whitespace-pre-line break-words text-sm'>{error}</p>}
        {voiceCount !== null && (
          <p className='text-base-content/70 text-sm'>
            {_('{{count}} voices available', { count: voiceCount })}
          </p>
        )}
        <div className='flex justify-end gap-2'>
          <button
            type='button'
            className='btn btn-ghost btn-sm eink-bordered'
            onClick={handleTest}
            disabled={!canSave || testing}
          >
            {testing ? <PiSpinner className='size-4 animate-spin' /> : _('Test')}
          </button>
          <button
            type='button'
            className='btn btn-contrast btn-sm'
            onClick={handleSave}
            disabled={!canSave}
          >
            {_('Save')}
          </button>
        </div>
      </div>

      {service && (
        <BoxedList>
          <button
            type='button'
            className='text-error w-full py-3 text-start'
            onClick={handleDelete}
          >
            {_('Delete TTS Service')}
          </button>
        </BoxedList>
      )}
    </div>
  );
};

export default CustomTTSServiceEditor;
