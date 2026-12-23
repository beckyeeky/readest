import type { ReplicaAdapter } from '@/services/sync/replicaRegistry';
import type { ReplicaRow } from '@/types/replica';
import type { CustomTTSService, CustomTTSVoiceProfile } from '@/types/customTTS';
import { defaultComputeId, unwrap } from './helpers';

export const CUSTOM_TTS_KIND = 'custom_tts';

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' ? v : undefined);

const parseVoiceProfiles = (raw: unknown): CustomTTSVoiceProfile[] | undefined => {
  if (!Array.isArray(raw)) return undefined;
  const parsed: CustomTTSVoiceProfile[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const record = item as Record<string, unknown>;
    const voice = str(record['voice'])?.trim();
    if (!voice) continue;
    const label = str(record['label'])?.trim();
    const lang = str(record['lang'])?.trim();
    const model = str(record['model'])?.trim();
    const instructions = str(record['instructions'])?.trim();
    parsed.push({
      voice,
      ...(label && { label }),
      ...(lang && { lang }),
      ...(model && { model }),
      ...(instructions && { instructions }),
    });
  }
  return parsed;
};

const toService = (id: string, get: (key: string) => unknown): CustomTTSService | null => {
  const name = str(get('name'));
  const baseUrl = str(get('baseUrl'));
  const model = str(get('model'));
  if (!name || !baseUrl || !model) return null;
  const service: CustomTTSService = {
    id,
    name,
    baseUrl,
    model,
    addedAt: num(get('addedAt')) ?? Date.now(),
    updatedAt: num(get('updatedAt')) ?? Date.now(),
  };
  const apiKey = str(get('apiKey'));
  const instructions = str(get('instructions'));
  const voices = str(get('voices'));
  const voiceProfiles = parseVoiceProfiles(get('voiceProfiles'));
  if (apiKey !== undefined) service.apiKey = apiKey;
  if (instructions !== undefined) service.instructions = instructions;
  if (voices !== undefined) service.voices = voices;
  if (voiceProfiles !== undefined) service.voiceProfiles = voiceProfiles;
  const responseFormat = get('responseFormat');
  if (responseFormat === 'mp3' || responseFormat === 'wav' || responseFormat === 'none') {
    service.responseFormat = responseFormat;
  }
  if (get('disabled') === true) service.disabled = true;
  return service;
};

export const customTTSAdapter: ReplicaAdapter<CustomTTSService> = {
  kind: CUSTOM_TTS_KIND,
  schemaVersion: 1,

  pack(s: CustomTTSService): Record<string, unknown> {
    const fields: Record<string, unknown> = {
      name: s.name,
      baseUrl: s.baseUrl,
      model: s.model,
      addedAt: s.addedAt,
      updatedAt: s.updatedAt,
    };
    // Always sent, so clearing one reaches other devices: fields merge per key,
    // and a key left out keeps its old value there.
    fields['instructions'] = s.instructions ?? null;
    fields['responseFormat'] = s.responseFormat ?? null;
    fields['voices'] = s.voices ?? null;
    fields['disabled'] = s.disabled ?? false;
    // Omit when undefined to preserve exact backward compatibility; send `[]` or
    // populated arrays so profile updates and clears sync across devices.
    if (s.voiceProfiles !== undefined) fields['voiceProfiles'] = s.voiceProfiles;
    // Plaintext here; replicaCryptoMiddleware encrypts (or drops) it.
    if (s.apiKey !== undefined) fields['apiKey'] = s.apiKey;
    return fields;
  },

  unpack(fields: Record<string, unknown>): CustomTTSService {
    return toService('', (key) => fields[key])!;
  },

  computeId: defaultComputeId,

  unpackRow(row: ReplicaRow): CustomTTSService | null {
    const service = toService(row.replica_id, (key) => unwrap(row.fields_jsonb[key]));
    if (service && row.reincarnation) service.reincarnation = row.reincarnation;
    return service;
  },

  encryptedFields: ['apiKey'] as const,
};
