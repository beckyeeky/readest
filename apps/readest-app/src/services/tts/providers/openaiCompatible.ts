// The user's own speech services (OpenAI, Kokoro-FastAPI, SiliconFlow,
// LocalAI, Xiaomi MiMo, Fish Audio, ElevenLabs, ...) as one SpeechProvider.
// OpenAI-compatible services use POST {baseUrl}/audio/speech; Xiaomi MiMo uses
// chat completions, and Fish Audio and ElevenLabs their own timestamped
// routes, with their key, straight from the device. Every configured service
// lives behind this one provider; a voice id is `<service id>:<voice>`, so a
// request routes to the service the picked voice belongs to. Only Fish and
// ElevenLabs return word timings; the others highlight sentences.

import type { TTSWordBoundary } from '@/libs/edgeTTS';
import { getAIFetch } from '@/services/ai/utils/httpFetch';
import type { CustomTTSService, CustomTTSVoiceProfile } from '@/types/customTTS';
import { MULTILINGUAL_LANG, type TTSVoice, type TTSVoicesGroup } from '../types';
import { getServiceVoiceProfiles, resolveVoiceProfile } from './customVoiceProfiles';
import {
  type SpeechProvider,
  SpeechSynthesisFatalError,
  SpeechSynthesisPermanentError,
  type SpeechSynthesisRequest,
  type SpeechSynthesisResult,
} from './types';

export const CUSTOM_TTS_PROVIDER_ID = 'custom-tts';

export const OPENAI_TTS_VOICES = [
  'alloy',
  'ash',
  'ballad',
  'coral',
  'echo',
  'fable',
  'nova',
  'onyx',
  'sage',
  'shimmer',
  'verse',
];

// How long a service gets to list its voices before the standard names stand in.
const VOICE_LIST_TIMEOUT_MS = 5000;

// Xiaomi MiMo has no /audio/voices endpoint; its preset voices are fixed.
// https://github.com/XiaomiMiMo/MiMo-Skills/tree/main/skills/mimo-v2-5-tts
const MIMO_VOICES: ListedVoice[] = [
  ...['冰糖', '茉莉', '苏打', '白桦'].map((name) => ({ name, lang: 'zh-CN' })),
  ...['Mia', 'Chloe', 'Milo', 'Dean'].map((name) => ({ name, lang: 'en-US' })),
];

// MiMo serves speech only from chat completions, so any service on its host
// (whatever the model) uses them; a proxy elsewhere keeps the OpenAI route.
export const isMiMoService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)xiaomimimo\.com$/.test(new URL(service.baseUrl).hostname);
  } catch {
    return false;
  }
};

// Fish Audio's own voices, offered when none are typed: its OpenAI route
// refuses OpenAI's names, and it has no /audio/voices. Its models speak any
// language in any voice.
const FISH_VOICES: ListedVoice[] = [
  { name: '933563129e564b19a115bedd57b7406a', label: 'Sarah' },
  { name: 'bf322df2096a46f18c579d0baa36f41d', label: 'Adrian' },
  { name: '536d3a5e000945adb7038665781a4aca', label: 'Ethan' },
  { name: 'b347db033a6549378b48d00acb0d06cd', label: 'Selene' },
].map((voice) => ({ ...voice, lang: MULTILINGUAL_LANG }));

// Fish's OpenAI route returns audio only; its own route also times each word,
// so any service on its host uses that one.
export const isFishService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)fish\.audio$/.test(new URL(service.baseUrl).hostname);
  } catch {
    return false;
  }
};

// ElevenLabs has no OpenAI route; its own one times every character, so any
// service on its host (or a regional one) uses that.
export const isElevenLabsService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)elevenlabs\.io$/.test(new URL(service.baseUrl).hostname);
  } catch {
    return false;
  }
};

// SiliconFlow exposes user-uploaded voices at `/v1/audio/voice/list` (returning
// `{ results: [{ uri, customName, model }] }`) and expects `<model>:<voice>` for
// system preset voices on `/v1/audio/speech`.
export const isSiliconFlowService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)siliconflow\.(cn|com)$/.test(new URL(service.baseUrl).hostname);
  } catch {
    return false;
  }
};

// Aliyun DashScope / Model Studio (百炼): CosyVoice uses SpeechSynthesizer HTTP
// or duplex WebSocket (`/api-ws/v1/inference`); Qwen-TTS uses multimodal-generation.
export const isDashScopeService = (service: Pick<CustomTTSService, 'baseUrl'>): boolean => {
  try {
    return /(^|\.)(dashscope(-intl)?\.aliyuncs\.com|maas\.aliyuncs\.com)$/.test(
      new URL(service.baseUrl).hostname,
    );
  } catch {
    return false;
  }
};

export const isDashScopeQwenTTSModel = (model?: string): boolean =>
  /^qwen/i.test((model ?? '').trim());

const isTauriRuntime = () => process.env['NEXT_PUBLIC_APP_PLATFORM'] === 'tauri';

const dashScopeWsEndpoint = (service: Pick<CustomTTSService, 'baseUrl'>): string => {
  const url = new URL(service.baseUrl);
  const protocol = url.protocol === 'http:' ? 'ws:' : 'wss:';
  return `${protocol}//${url.host}/api-ws/v1/inference`;
};

const useDashScopeWebSocket = (
  service: Pick<CustomTTSService, 'baseUrl'>,
  model: string,
): boolean =>
  isDashScopeService(service) &&
  !isDashScopeQwenTTSModel(model) &&
  isTauriRuntime() &&
  !service.baseUrl.includes('SpeechSynthesizer');

const DASHSCOPE_QWEN_VOICES: ListedVoice[] = [
  { name: 'Cherry', label: 'Cherry · 芊悦（阳光女声）', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'Serena', label: 'Serena · 苏瑶（温柔女声）', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'Ethan', label: 'Ethan · 晨煦（阳光男声）', gender: 'male', lang: MULTILINGUAL_LANG },
  { name: 'Chelsie', label: 'Chelsie · 千雪（二次元女声）', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'Momo', label: 'Momo · 茉兔（俏皮女声）', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'Vivian', label: 'Vivian · 十三（清冷女声）', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'Moon', label: 'Moon · 月白（率性男声）', gender: 'male', lang: MULTILINGUAL_LANG },
  { name: 'Maia', label: 'Maia · 四月（知性女声）', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'Kai', label: 'Kai · 凯（温和男声）', gender: 'male', lang: MULTILINGUAL_LANG },
  { name: 'Jennifer', label: 'Jennifer · 詹妮弗（美式女声）', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'Ryan', label: 'Ryan · 甜茶（磁性男声）', gender: 'male', lang: MULTILINGUAL_LANG },
];

const DASHSCOPE_COSYVOICE_V2_VOICES: ListedVoice[] = [
  { name: 'longxiaochun_v2', label: '龙小淳 V2 · 知性积极女', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longxiaoxia_v2', label: '龙小夏 V2 · 沉稳权威女', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longshu_v2', label: '龙书 V2 · 沉稳播音男', gender: 'male', lang: MULTILINGUAL_LANG },
  { name: 'longcheng_v2', label: '龙橙 V2 · 智慧男声', gender: 'male', lang: MULTILINGUAL_LANG },
  { name: 'longwan_v2', label: '龙婉 V2 · 温暖女声', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longyue_v2', label: '龙悦 V2 · 温柔女声', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longfeifei_v2', label: '龙菲菲 V2 · 甜美娇气女', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longlaotie_v2', label: '龙老铁 V2 · 东北男声', gender: 'male', lang: 'zh-CN' },
];

const DASHSCOPE_COSYVOICE_V3_VOICES: ListedVoice[] = [
  { name: 'longanyang', label: '龙安洋 · 阳光青年男', gender: 'male', lang: MULTILINGUAL_LANG },
  { name: 'longanhuan', label: '龙安欢 · 欢脱元气女', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longanhuan_v3', label: '龙安欢 V3 · 多方言元气女', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longxiaochun_v3', label: '龙小淳 V3 · 知性积极女', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longanyun_v3', label: '龙安昀 V3 · 居家暖男', gender: 'male', lang: MULTILINGUAL_LANG },
  { name: 'longhuhu_v3', label: '龙呼呼 V3 · 天真女童', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longpaopao_v3', label: '龙泡泡 V3 · 趣味童声', gender: 'female', lang: MULTILINGUAL_LANG },
  { name: 'longjielidou_v3', label: '龙杰力豆 V3 · 阳光男童', gender: 'male', lang: MULTILINGUAL_LANG },
];

const dashScopePresetVoices = (service: Pick<CustomTTSService, 'model'>): ListedVoice[] => {
  if (isDashScopeQwenTTSModel(service.model)) return DASHSCOPE_QWEN_VOICES;
  if (/^cosyvoice-v2/i.test((service.model ?? '').trim())) return DASHSCOPE_COSYVOICE_V2_VOICES;
  return DASHSCOPE_COSYVOICE_V3_VOICES;
};

const SILICONFLOW_SYSTEM_VOICES: {
  id: string;
  label: string;
  gender: NonNullable<TTSVoice['gender']>;
}[] = [
  { id: 'alex', label: 'Alex · 沉稳男声', gender: 'male' },
  { id: 'benjamin', label: 'Benjamin · 低沉男声', gender: 'male' },
  { id: 'charles', label: 'Charles · 磁性男声', gender: 'male' },
  { id: 'david', label: 'David · 欢快男声', gender: 'male' },
  { id: 'anna', label: 'Anna · 沉稳女声', gender: 'female' },
  { id: 'bella', label: 'Bella · 激情女声', gender: 'female' },
  { id: 'claire', label: 'Claire · 温柔女声', gender: 'female' },
  { id: 'diana', label: 'Diana · 欢快女声', gender: 'female' },
];

const SILICONFLOW_SYSTEM_VOICE_SET = new Set(SILICONFLOW_SYSTEM_VOICES.map((v) => v.id));

const siliconFlowPresetVoices = (service: Pick<CustomTTSService, 'model'>): ListedVoice[] => {
  const model = service.model?.trim();
  return SILICONFLOW_SYSTEM_VOICES.map((voice) => ({
    name: model ? `${model}:${voice.id}` : voice.id,
    label: voice.label,
    lang: MULTILINGUAL_LANG,
    gender: voice.gender,
    ...(model && { model }),
  }));
};

// Statuses that no later request can get past (bad key, wrong URL or model).
const FATAL_STATUSES = new Set([401, 403, 404]);
// Statuses worth retrying; any other 4xx is about this sentence.
const TRANSIENT_STATUSES = new Set([408, 409, 425, 429]);

export const customVoiceId = (serviceId: string, voice: string) => `${serviceId}:${voice}`;

// A base URL pasted with the endpoint on it (`…/v1/audio/speech`) works too.
const endpoint = (service: CustomTTSService, path: string) =>
  `${service.baseUrl.replace(/(\/audio\/(speech|voices|voice\/list))?\/*$/, '')}${path}`;

// MiMo's, Fish's, ElevenLabs' and DashScope's endpoints are known, so the path
// typed into their base URL is ignored. ElevenLabs names the voice in the path.
export const speechEndpoint = (
  service: CustomTTSService,
  voice = '{voice_id}',
  modelOverride?: string,
) => {
  if (isMiMoService(service)) return new URL('/v1/chat/completions', service.baseUrl).href;
  if (isFishService(service)) return new URL('/v1/tts/stream/with-timestamp', service.baseUrl).href;
  if (isElevenLabsService(service)) {
    return `${new URL(service.baseUrl).origin}/v1/text-to-speech/${voice}/with-timestamps`;
  }
  if (isDashScopeService(service)) {
    const model = modelOverride ?? service.model;
    if (isDashScopeQwenTTSModel(model)) {
      return `${new URL(service.baseUrl).origin}/api/v1/services/aigc/multimodal-generation/generation`;
    }
    if (useDashScopeWebSocket(service, model)) {
      return dashScopeWsEndpoint(service);
    }
    return `${new URL(service.baseUrl).origin}/api/v1/services/audio/tts/SpeechSynthesizer`;
  }
  return endpoint(service, '/audio/speech');
};

const voicesEndpoint = (service: CustomTTSService) => {
  if (isElevenLabsService(service)) return `${new URL(service.baseUrl).origin}/v1/voices`;
  if (isSiliconFlowService(service)) return endpoint(service, '/audio/voice/list');
  return endpoint(service, '/audio/voices');
};

// ElevenLabs refuses its key as a bearer token.
const authHeaders = (service: CustomTTSService): Record<string, string> =>
  !service.apiKey
    ? {}
    : isElevenLabsService(service)
      ? { 'xi-api-key': service.apiKey }
      : { Authorization: `Bearer ${service.apiKey}` };

interface ListedVoice {
  /** The voice sent to the service. */
  name: string;
  lang?: string;
  /** What the picker shows, when the service names the voice apart from its id. */
  label?: string;
  gender?: TTSVoice['gender'];
  model?: string;
  instructions?: string;
}

const dedupeListedVoices = (voices: ListedVoice[]): ListedVoice[] => {
  const seen = new Set<string>();
  const out: ListedVoice[] = [];
  for (const voice of voices) {
    if (!voice.name || seen.has(voice.name)) continue;
    seen.add(voice.name);
    out.push(voice);
  }
  return out;
};

// Kokoro names a voice by language and gender (`zf_xiaobei`: Mandarin, female).
const KOKORO_LANGS: Record<string, string> = {
  a: 'en-US',
  b: 'en-GB',
  e: 'es-ES',
  f: 'fr-FR',
  h: 'hi-IN',
  i: 'it-IT',
  j: 'ja-JP',
  p: 'pt-BR',
  z: 'zh-CN',
};

// A Kokoro name's gender letter; other services do not say.
const voiceGender = ({ name }: ListedVoice): TTSVoice['gender'] => {
  const letter = name.match(/^[a-z]([fm])_/)?.[1];
  return letter ? (letter === 'f' ? 'female' : 'male') : undefined;
};

// A voice's language: the one the service states, else the one a Kokoro name
// carries, else any (OpenAI's voices speak every language).
const voiceLang = ({ name, lang }: ListedVoice): string =>
  lang ?? (/^[a-z][fm]_/.test(name) ? KOKORO_LANGS[name[0]!] : undefined) ?? MULTILINGUAL_LANG;

// `{ voices: [...] }` of names (Kokoro-FastAPI) or of `{ id, name, lang }`
// objects (`language` also read; ElevenLabs' id is `voice_id`), as well as
// SiliconFlow's `{ results: [{ uri, customName, model }] }`.
// An object's id/uri is spoken with, its name/customName shown.
const parseVoiceList = (body: unknown): ListedVoice[] => {
  const record = body as { voices?: unknown; results?: unknown } | null;
  const list = Array.isArray(record?.voices)
    ? record.voices
    : Array.isArray(record?.results)
      ? record.results
      : null;
  if (!list) return [];
  return list.flatMap((item: unknown) => {
    if (typeof item === 'string') return [{ name: item }];
    const { uri, id, voice_id, name, customName, lang, language, model } = (item ?? {}) as Record<
      string,
      unknown
    >;
    const voice = [uri, id, voice_id, name].find((v): v is string => typeof v === 'string');
    if (!voice) return [];
    const stated = typeof lang === 'string' ? lang : typeof language === 'string' ? language : '';
    const label = [customName, name]
      .find((v): v is string => typeof v === 'string' && !!v.trim())
      ?.trim();
    const modelStr = typeof model === 'string' && model.trim() ? model.trim() : undefined;
    return [
      {
        name: voice,
        ...(stated && { lang: stated }),
        ...(label && { label }),
        ...(modelStr && { model: modelStr }),
      },
    ];
  });
};

const STANDARD_VOICES: ListedVoice[] = OPENAI_TTS_VOICES.map((name) => ({ name }));

// ElevenLabs knows none of OpenAI's names; its premade voices speak for any
// account, so they stand in when its list can't be read (a key without access
// to voices, offline).
const ELEVENLABS_VOICES: ListedVoice[] = [
  { name: 'EXAVITQu4vr4xnSDxMaL', label: 'Sarah - Mature, Reassuring, Confident' },
  { name: 'JBFqnCBsd6RMkjVDRZzb', label: 'George - Warm, Captivating Storyteller' },
  { name: 'Xb7hH8MSUJpSbSDYk0k2', label: 'Alice - Clear, Engaging Educator' },
  { name: 'nPczCjzI2devNBz1zQrb', label: 'Brian - Deep, Resonant and Comforting' },
];

const standardVoices = (service: CustomTTSService) => {
  if (isElevenLabsService(service)) return ELEVENLABS_VOICES;
  if (isSiliconFlowService(service)) return siliconFlowPresetVoices(service);
  return STANDARD_VOICES;
};

// GET {baseUrl}/audio/voices (or SiliconFlow's /audio/voice/list, ElevenLabs'
// /v1/voices). OpenAI itself has no such endpoint, so a service without one
// (404, 405) or that answers without a list gets its standard voices. Null when
// the request failed (timed out, unreachable, busy, rate limited, not JSON):
// the list is unknown.
const requestVoiceList = async (
  service: CustomTTSService,
  options?: { throwOnAuthError?: boolean },
): Promise<ListedVoice[] | null> => {
  // A timer rather than AbortSignal.timeout: tauriFetch rejects unhandled when
  // a finished request is aborted.
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), VOICE_LIST_TIMEOUT_MS);
  try {
    const res = await getAIFetch()(voicesEndpoint(service), {
      headers: authHeaders(service),
      signal: controller.signal,
    });
    if (!res.ok) {
      if (options?.throwOnAuthError && (res.status === 401 || res.status === 403)) {
        const detail = (await res.text().catch(() => '')).slice(0, 200);
        throw new Error(`${service.name}: HTTP ${res.status}${detail ? ` ${detail}` : ''}`);
      }
      return res.status === 404 || res.status === 405 ? standardVoices(service) : null;
    }
    const voices = parseVoiceList(await res.json());
    if (isSiliconFlowService(service)) {
      return dedupeListedVoices([...voices, ...siliconFlowPresetVoices(service)]);
    }
    return voices.length ? voices : standardVoices(service);
  } catch (err) {
    if (options?.throwOnAuthError && err instanceof Error && /HTTP (401|403)/.test(err.message)) {
      throw err;
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
};

const toVoiceProfile = (voice: ListedVoice): CustomTTSVoiceProfile => {
  const lang = voice.lang ?? (/^[a-z][fm]_/.test(voice.name) ? KOKORO_LANGS[voice.name[0]!] : undefined);
  return {
    voice: voice.name,
    ...(voice.label && voice.label !== voice.name ? { label: voice.label } : {}),
    ...(lang && lang !== MULTILINGUAL_LANG ? { lang } : {}),
    ...(voice.model ? { model: voice.model } : {}),
    ...(voice.instructions ? { instructions: voice.instructions } : {}),
  };
};

/**
 * Fetches voices directly from a custom TTS service (or returns its built-in
 * presets for services without a voice-listing endpoint), ignoring any voices
 * already configured on `service`. Used by the editor's "Fetch Voices" button.
 */
export const discoverServiceVoices = async (
  service: CustomTTSService,
): Promise<CustomTTSVoiceProfile[]> => {
  if (isMiMoService(service)) return MIMO_VOICES.map(toVoiceProfile);
  if (isFishService(service)) return FISH_VOICES.map(toVoiceProfile);
  if (isDashScopeService(service)) return dashScopePresetVoices(service).map(toVoiceProfile);
  const listed = await requestVoiceList(service, { throwOnAuthError: true });
  if (!listed) {
    if (isSiliconFlowService(service)) return siliconFlowPresetVoices(service).map(toVoiceProfile);
    throw new Error(`Failed to fetch voices from ${voicesEndpoint(service)}`);
  }
  return listed.map(toVoiceProfile);
};

// The list each service last gave on this device, so a failed request still
// offers that service's own voices, the reader's choice among them, rather
// than OpenAI's (#7974).
const SAVED_VOICES_KEY = 'readest-custom-tts-voices';
type SavedVoices = Record<string, { baseUrl: string; voices: ListedVoice[] }>;

const readSavedVoices = (): SavedVoices => {
  try {
    return JSON.parse(localStorage.getItem(SAVED_VOICES_KEY) ?? '{}') as SavedVoices;
  } catch {
    return {};
  }
};

const savedVoices = (service: CustomTTSService): ListedVoice[] | null => {
  const saved = readSavedVoices()[service.id];
  return saved?.baseUrl === service.baseUrl ? saved.voices : null;
};

const saveVoices = (service: CustomTTSService, voices: ListedVoice[]) => {
  try {
    const saved = readSavedVoices();
    saved[service.id] = { baseUrl: service.baseUrl, voices };
    localStorage.setItem(SAVED_VOICES_KEY, JSON.stringify(saved));
  } catch {
    // No storage here: the list just isn't remembered.
  }
};

// MiMo chat completions wraps the generated MP3 in a Base64 audio.data field.
const decodeMiMoAudio = async (res: Response): Promise<ArrayBuffer> => {
  const body = (await res.json()) as {
    choices?: { message?: { audio?: { data?: unknown } } }[];
  };
  const data = body.choices?.[0]?.message?.audio?.data;
  const binary = atob(typeof data === 'string' ? data : '');
  const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  if (!bytes.length) throw new Error('MiMo returned no audio data');
  return bytes.buffer;
};

const TICKS_PER_SECOND = 10_000_000;

interface FishEvent {
  audio_base64?: string;
  chunk_seq?: number;
  chunk_audio_offset_sec?: number;
  alignment?: { segments?: { text: string; start: number; end: number }[] } | null;
}

const straightApostrophes = (text: string) => text.replace(/[‘’ʼ]/g, "'");

// Fish streams Server-Sent Events, each with a Base64 piece of the MP3 and,
// for the text chunk it belongs to (`chunk_seq`), every word timed so far, in
// seconds from that chunk's start (`chunk_audio_offset_sec`).
const decodeFishStream = async (res: Response, text: string): Promise<SpeechSynthesisResult> => {
  let binary = '';
  const words = new Map<number, TTSWordBoundary[]>();
  for (const line of (await res.text()).split('\n')) {
    if (!line.startsWith('data:')) continue;
    const event = JSON.parse(line.slice(5)) as FishEvent;
    if (event.audio_base64) binary += atob(event.audio_base64);
    const segments = event.alignment?.segments;
    if (!segments) continue;
    const at = event.chunk_audio_offset_sec ?? 0;
    // A later snapshot of a chunk holds all of its words: it replaces the last.
    words.set(
      event.chunk_seq ?? 0,
      segments.map(({ text, start, end }) => ({
        text,
        offset: Math.round((at + start) * TICKS_PER_SECOND),
        duration: Math.round((end - start) * TICKS_PER_SECOND),
      })),
    );
  }
  if (!binary) throw new Error('Fish Audio returned no audio');
  const audio = Uint8Array.from(binary, (c) => c.charCodeAt(0));
  // Fish writes a curly apostrophe straight (`can’t` as `can't`), so each word
  // is found in the text sent and spelled as there, to match the book.
  const sent = straightApostrophes(text);
  let cursor = 0;
  const boundaries = [...words.values()].flat().map((word) => {
    const at = sent.indexOf(straightApostrophes(word.text), cursor);
    if (at < 0) return word;
    cursor = at + word.text.length;
    return { ...word, text: text.slice(at, cursor) };
  });
  return { audio: audio.buffer, boundaries };
};

interface ElevenLabsTimedSpeech {
  audio_base64?: string;
  alignment?: {
    characters: string[];
    character_start_times_seconds: number[];
    character_end_times_seconds: number[];
  } | null;
}

// ElevenLabs answers with the whole MP3 in Base64 and the start and end of
// each character of the text, in seconds. A word runs from its first
// character's start to its last one's end; Intl.Segmenter finds the words,
// also in text written without spaces.
const decodeElevenLabs = async (res: Response, text: string): Promise<SpeechSynthesisResult> => {
  const { audio_base64, alignment } = (await res.json()) as ElevenLabsTimedSpeech;
  const binary = atob(audio_base64 ?? '');
  if (!binary) throw new Error('ElevenLabs returned no audio');
  const audio = Uint8Array.from(binary, (c) => c.charCodeAt(0)).buffer;
  if (!alignment || !('Segmenter' in Intl)) return { audio, boundaries: [] };
  const { characters, character_start_times_seconds: starts } = alignment;
  const ends = alignment.character_end_times_seconds;
  // The character each UTF-16 unit of the text belongs to.
  const owner = characters.flatMap((c, i) => Array<number>(c.length).fill(i));
  // Words are spelled as in the text sent when ElevenLabs' copy lines up with
  // it, in case it writes a curly apostrophe straight, as Fish does.
  const spoken = characters.join('');
  const source = spoken.length === text.length ? text : spoken;
  const words = new Intl.Segmenter(undefined, { granularity: 'word' }).segment(source);
  const boundaries = [...words].flatMap(({ segment, index, isWordLike }) => {
    if (!isWordLike) return [];
    const first = owner[index]!;
    const last = owner[index + segment.length - 1]!;
    return [
      {
        text: segment,
        offset: Math.round(starts[first]! * TICKS_PER_SECOND),
        duration: Math.round((ends[last]! - starts[first]!) * TICKS_PER_SECOND),
      },
    ];
  });
  return { audio, boundaries };
};

const dashScopeLanguageType = (lang: string): string => {
  const code = lang.toLowerCase();
  if (code.startsWith('zh')) return 'Chinese';
  if (code.startsWith('en')) return 'English';
  if (code.startsWith('ja')) return 'Japanese';
  if (code.startsWith('ko')) return 'Korean';
  if (code.startsWith('fr')) return 'French';
  if (code.startsWith('de')) return 'German';
  if (code.startsWith('es')) return 'Spanish';
  if (code.startsWith('ru')) return 'Russian';
  if (code.startsWith('it')) return 'Italian';
  if (code.startsWith('pt')) return 'Portuguese';
  return 'Auto';
};

const classifyDashScopeError = (service: CustomTTSService, code: string, message: string): Error => {
  const detail = `${service.name}: ${[code, message].filter(Boolean).join(' ')}`;
  if (/InvalidApiKey|Unauthorized|AccessDenied|ModelNotFound/i.test(code)) {
    return new SpeechSynthesisFatalError(detail);
  }
  if (/InvalidParameter/i.test(code)) {
    return new SpeechSynthesisPermanentError(detail);
  }
  return new Error(detail);
};

const decodeDashScopeHttpAudio = async (
  service: CustomTTSService,
  res: Response,
  signal: AbortSignal,
): Promise<ArrayBuffer> => {
  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.startsWith('audio/') || contentType.startsWith('application/octet-stream')) {
    return unwrapNestedWav(await res.arrayBuffer());
  }
  const body = (await res.json()) as {
    code?: string;
    message?: string;
    output?: { audio?: { url?: unknown; data?: unknown } };
  };
  const audioUrl = body?.output?.audio?.url;
  if (typeof audioUrl === 'string' && audioUrl) {
    const audioRes = await getAIFetch()(audioUrl, { signal });
    if (!audioRes.ok) {
      throw new Error(`${service.name}: failed to download audio (HTTP ${audioRes.status})`);
    }
    return unwrapNestedWav(await audioRes.arrayBuffer());
  }
  const audioData = body?.output?.audio?.data;
  if (typeof audioData === 'string' && audioData) {
    const binary = atob(audioData);
    const bytes = Uint8Array.from(binary, (c) => c.charCodeAt(0));
    return unwrapNestedWav(bytes.buffer);
  }
  if (body?.code || body?.message) {
    throw classifyDashScopeError(service, body.code ?? '', body.message ?? '');
  }
  throw new Error(`${service.name}: DashScope returned no audio data`);
};

const DASHSCOPE_WS_INACTIVITY_TIMEOUT_MS = 30_000;

const synthesizeDashScopeWebSocket = async (
  service: CustomTTSService,
  model: string,
  voice: string,
  text: string,
  instructions: string | undefined,
  signal: AbortSignal,
): Promise<SpeechSynthesisResult> => {
  if (signal.aborted) throw abortError();
  const TauriWebSocket = (await import('@tauri-apps/plugin-websocket')).default;
  const wsUrl = dashScopeWsEndpoint(service);
  const taskId = crypto.randomUUID();
  const format = service.responseFormat === 'wav' ? 'wav' : 'mp3';

  return new Promise<SpeechSynthesisResult>(async (resolve, reject) => {
    let ws: Awaited<ReturnType<typeof TauriWebSocket.connect>> | null = null;
    let settled = false;
    let unlisten: (() => void) | null = null;
    let inactivityTimer: ReturnType<typeof setTimeout> | null = null;
    const chunks: Uint8Array[] = [];

    const cleanup = () => {
      if (inactivityTimer !== null) clearTimeout(inactivityTimer);
      inactivityTimer = null;
      signal.removeEventListener('abort', onAbort);
      unlisten?.();
      unlisten = null;
      void ws?.disconnect().catch(() => {});
    };

    const settle = (complete: () => void) => {
      if (settled) return;
      settled = true;
      cleanup();
      complete();
    };

    const onAbort = () => settle(() => reject(abortError()));

    const armInactivityTimer = () => {
      if (inactivityTimer !== null) clearTimeout(inactivityTimer);
      inactivityTimer = setTimeout(() => {
        settle(() => reject(new Error(`${service.name}: DashScope WebSocket timed out`)));
      }, DASHSCOPE_WS_INACTIVITY_TIMEOUT_MS);
    };

    signal.addEventListener('abort', onAbort, { once: true });

    try {
      ws = await TauriWebSocket.connect(wsUrl, { headers: authHeaders(service) });
      if (settled) {
        void ws.disconnect().catch(() => {});
        return;
      }

      unlisten = ws.addListener((msg) => {
        if (settled) return;
        armInactivityTimer();
        if (typeof msg === 'string') {
          settle(() => reject(new Error(`${service.name}: WebSocket error: ${msg}`)));
          return;
        }
        if (msg.type === 'Text') {
          let event: {
            header?: {
              event?: string;
              error_code?: string;
              error_message?: string;
            };
          };
          try {
            event = JSON.parse(msg.data as string);
          } catch {
            return;
          }
          const name = event.header?.event;
          if (name === 'task-started') {
            void (async () => {
              try {
                await ws?.send(
                  JSON.stringify({
                    header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' },
                    payload: { input: { text } },
                  }),
                );
                await ws?.send(
                  JSON.stringify({
                    header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
                    payload: { input: {} },
                  }),
                );
              } catch (err) {
                settle(() => reject(err instanceof Error ? err : new Error(String(err))));
              }
            })();
          } else if (name === 'task-finished') {
            const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
            if (!total) {
              settle(() => reject(new Error(`${service.name}: DashScope returned no audio data`)));
              return;
            }
            const merged = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
              merged.set(chunk, offset);
              offset += chunk.byteLength;
            }
            settle(() => resolve({ audio: unwrapNestedWav(merged.buffer), boundaries: [] }));
          } else if (name === 'task-failed') {
            const code = event.header?.error_code ?? '';
            const message = event.header?.error_message ?? 'Synthesis failed';
            settle(() => reject(classifyDashScopeError(service, code, message)));
          }
        } else if (msg.type === 'Binary') {
          const data = msg.data instanceof Uint8Array ? msg.data : new Uint8Array(msg.data);
          if (data.byteLength > 0) chunks.push(data);
        } else if (msg.type === 'Close') {
          settle(() =>
            reject(new Error(`${service.name}: DashScope WebSocket closed before finishing`)),
          );
        }
      });

      armInactivityTimer();
      await ws.send(
        JSON.stringify({
          header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
          payload: {
            input: {},
            task_group: 'audio',
            task: 'tts',
            function: 'SpeechSynthesizer',
            model,
            parameters: {
              text_type: 'PlainText',
              voice,
              format,
              sample_rate: 22050,
              ...(instructions ? { instruction: instructions } : {}),
            },
          },
        }),
      );
    } catch (err) {
      settle(() => reject(err instanceof Error ? err : new Error(String(err))));
    }
  });
};

const abortError = () => new DOMException('Aborted', 'AbortError');

const fourCC = (bytes: Uint8Array, at: number) =>
  String.fromCharCode(...bytes.subarray(at, at + 4));

const isWav = (bytes: Uint8Array) =>
  bytes.length >= 12 && fourCC(bytes, 0) === 'RIFF' && fourCC(bytes, 8) === 'WAVE';

// Some proxies (LiteLLM with Gemini TTS) take a service's whole WAV file for
// raw PCM and wrap it in a WAV of their own. Players then read the inner
// header and whatever follows its audio (Gemini's C2PA provenance manifest)
// as samples: a click before every sentence and static after it. The inner
// file is the service's own and intact, so it is the one to play.
const unwrapNestedWav = (audio: ArrayBuffer): ArrayBuffer => {
  const bytes = new Uint8Array(audio);
  if (!isWav(bytes)) return audio;
  const view = new DataView(audio);
  for (let at = 12; at + 8 <= bytes.length; ) {
    const size = view.getUint32(at + 4, true);
    const start = at + 8;
    if (fourCC(bytes, at) === 'data') {
      const inner = bytes.subarray(start, start + size);
      if (!isWav(inner)) return audio;
      const innerLength = 8 + new DataView(inner.buffer, inner.byteOffset).getUint32(4, true);
      return inner.slice(0, innerLength).buffer;
    }
    at = start + size + (size & 1);
  }
  return audio;
};

export class OpenAICompatibleSpeechProvider implements SpeechProvider {
  readonly id = CUSTOM_TTS_PROVIDER_ID;
  readonly label = 'Custom TTS';
  readonly cacheable = true;

  // `getServices`: the enabled services, read on every call so edits apply
  // without restarting Read Aloud. `isAllowed`: the premium gate.
  constructor(
    readonly getServices: () => CustomTTSService[],
    private readonly isAllowed: () => Promise<boolean>,
  ) {}

  async init(): Promise<boolean> {
    return this.getServices().length > 0 && (await this.isAllowed());
  }

  // Each service's list once known in this session. A service whose request
  // failed with no list saved is asked again on the next call (the voice list
  // opening), so a timeout as Read Aloud starts doesn't leave OpenAI's voices
  // standing in for the whole session.
  #lists = new Map<string, ListedVoice[]>();

  // The voices a service offers: the structured/typed profiles configured for
  // it, else the list it gives.
  async #serviceVoices(service: CustomTTSService): Promise<ListedVoice[]> {
    const profiles = getServiceVoiceProfiles(service);
    if (profiles.length > 0) {
      return profiles.map((p) => ({
        name: p.voice,
        ...(p.label && { label: p.label }),
        ...(p.lang && { lang: p.lang }),
        ...(p.model && { model: p.model }),
        ...(p.instructions && { instructions: p.instructions }),
      }));
    }
    if (isMiMoService(service)) return MIMO_VOICES;
    if (isFishService(service)) return FISH_VOICES;
    if (isDashScopeService(service)) return dashScopePresetVoices(service);
    const key = `${service.id} ${service.baseUrl}`;
    const known = this.#lists.get(key);
    if (known) return known;
    const listed = await requestVoiceList(service);
    if (listed) saveVoices(service, listed);
    const voices = listed ?? savedVoices(service);
    if (!voices) return standardVoices(service);
    this.#lists.set(key, voices);
    return voices;
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    if (!(await this.init())) return [];
    const services = this.getServices();
    const lists = await Promise.all(services.map((service) => this.#serviceVoices(service)));
    return services.flatMap((service, i) =>
      lists[i]!.map((voice) => {
        const gender = voice.gender ?? voiceGender(voice);
        return {
          id: customVoiceId(service.id, voice.name),
          name: voice.label ?? voice.name,
          literalName: true,
          lang: voiceLang(voice),
          ...(gender && { gender }),
        };
      }),
    );
  }

  groupVoices(voices: TTSVoice[]): Omit<TTSVoicesGroup, 'disabled'>[] {
    return this.getServices().map((service) => ({
      id: `${this.id}:${service.id}`,
      name: service.name,
      literalName: true,
      voices: voices.filter((voice) => voice.id.startsWith(`${service.id}:`)),
    }));
  }

  cacheScope(req: SpeechSynthesisRequest): string {
    const resolved = this.#resolve(req.voice);
    const service = resolved?.service;
    // Only a non-MP3 format joins the key, so existing MP3 caches stay valid.
    const format = service?.responseFormat;
    const scope: (string | undefined)[] = [
      service?.baseUrl,
      resolved?.model,
      resolved?.instructions,
      ...(format && format !== 'mp3' ? [format] : []),
    ];
    if (resolved && resolved.effectiveVoice !== resolved.voice) {
      scope.push(resolved.effectiveVoice);
    }
    return JSON.stringify(scope);
  }

  async synthesize(
    req: SpeechSynthesisRequest,
    signal: AbortSignal,
  ): Promise<SpeechSynthesisResult> {
    const resolved = this.#resolve(req.voice);
    if (!resolved) throw new SpeechSynthesisPermanentError(`Unknown voice: ${req.voice}`);
    if (signal.aborted) throw abortError();
    const { service, effectiveVoice: voice, model, instructions } = resolved;
    const isMiMo = isMiMoService(service);
    const isFish = isFishService(service);
    const isElevenLabs = isElevenLabsService(service);
    const isDashScope = isDashScopeService(service);
    if (isDashScope && useDashScopeWebSocket(service, model)) {
      return await synthesizeDashScopeWebSocket(
        service,
        model,
        voice,
        req.text,
        instructions,
        signal,
      );
    }
    // Follow the caller's signal only while the request is in flight: tauriFetch
    // rejects unhandled when a finished request is aborted.
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const body = isDashScope
        ? isDashScopeQwenTTSModel(model)
          ? {
              model,
              input: {
                text: req.text,
                voice,
                language_type: dashScopeLanguageType(req.lang),
                ...(instructions ? { instructions } : {}),
              },
            }
          : {
              model,
              input: {
                text: req.text,
                voice,
                format: service.responseFormat === 'wav' ? 'wav' : 'mp3',
                sample_rate: 22050,
                ...(instructions ? { instruction: instructions } : {}),
              },
            }
        : isMiMo
          ? {
              model,
              messages: [
                ...(instructions ? [{ role: 'user', content: instructions }] : []),
                { role: 'assistant', content: req.text },
              ],
              audio: { format: 'mp3', voice },
            }
          : {
              model,
              input: req.text,
              voice,
              ...(service.responseFormat !== 'none' && {
                response_format: service.responseFormat ?? 'mp3',
              }),
              ...(instructions ? { instructions } : {}),
            };
      // Fish and ElevenLabs take text in square brackets as a direction for the
      // voice (`[whispers]`) and a word or two in angle brackets as markup
      // (`<break/>`), but in a book it is text to read. Anything else between
      // `<` and `>` is read as it is, as in `x<y, then z>w` and `x<y-z>w`.
      const text = req.text
        .replace(/[[\]]/g, ' ')
        .replace(
          /<\/?(?!\p{L}[-/][\p{L}\p{N}]>)(\p{L}(?:[\p{L}\p{M}\p{N}_.'’/-]|:(?!\/)|&(?!&))*?[!?]*(?:\s+[\p{L}\p{N}][^\s<>]*?)?)\s*\/?>/gu,
          ' $1 ',
        );
      const res = await getAIFetch()(speechEndpoint(service, encodeURIComponent(voice), model), {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...authHeaders(service),
          // Fish's own route names its model without the `fish-audio/` prefix.
          ...(isFish && { model: model.replace(/^fish-audio\//, '') }),
        },
        body: JSON.stringify(
          isFish
            ? { text, reference_id: voice, format: 'mp3' }
            : isElevenLabs
              ? { text, model_id: model }
              : body,
        ),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = (await res.text().catch(() => '')).slice(0, 300);
        const message = `${service.name}: HTTP ${res.status}${detail ? ` ${detail}` : ''}`;
        if (FATAL_STATUSES.has(res.status)) throw new SpeechSynthesisFatalError(message);
        if (res.status < 500 && !TRANSIENT_STATUSES.has(res.status)) {
          throw new SpeechSynthesisPermanentError(message);
        }
        throw new Error(message);
      }
      if (isDashScope) {
        return {
          audio: await decodeDashScopeHttpAudio(service, res, controller.signal),
          boundaries: [],
        };
      }
      if (isFish) return await decodeFishStream(res, text);
      if (isElevenLabs) return await decodeElevenLabs(res, text);
      const audio = isMiMo ? await decodeMiMoAudio(res) : unwrapNestedWav(await res.arrayBuffer());
      return { audio, boundaries: [] };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }

  #resolve(voiceId: string): {
    service: CustomTTSService;
    voice: string;
    effectiveVoice: string;
    model: string;
    instructions?: string;
  } | null {
    const sep = voiceId.indexOf(':');
    if (sep < 0) return null;
    const service = this.getServices().find((s) => s.id === voiceId.slice(0, sep));
    if (!service) return null;
    const voice = voiceId.slice(sep + 1);
    const profile = resolveVoiceProfile(service, voice);
    const key = `${service.id} ${service.baseUrl}`;
    const listed = (this.#lists.get(key) ?? savedVoices(service))?.find((v) => v.name === voice);
    const model =
      profile?.model ||
      listed?.model ||
      (isSiliconFlowService(service) &&
      !voice.startsWith('speech:') &&
      voice.includes('/') &&
      voice.includes(':')
        ? voice.slice(0, voice.indexOf(':'))
        : service.model);
    const instructions =
      profile?.instructions !== undefined
        ? profile.instructions.trim() || undefined
        : service.instructions;
    const effectiveVoice =
      isSiliconFlowService(service) &&
      !voice.includes(':') &&
      SILICONFLOW_SYSTEM_VOICE_SET.has(voice.toLowerCase()) &&
      model
        ? `${model}:${voice.toLowerCase()}`
        : voice;
    return { service, voice, effectiveVoice, model, instructions };
  }
}
