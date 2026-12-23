import type { CustomTTSService, CustomTTSVoiceProfile } from '@/types/customTTS';

/**
 * Normalizes a single voice profile by trimming strings and omitting empty optional fields.
 * Returns null if `voice` is empty after trimming.
 */
export const normalizeVoiceProfile = (
  profile: CustomTTSVoiceProfile,
): CustomTTSVoiceProfile | null => {
  const voice = profile.voice.trim();
  if (!voice) return null;
  const label = profile.label?.trim();
  const lang = profile.lang?.trim();
  const model = profile.model?.trim();
  const instructions = profile.instructions?.trim();
  return {
    voice,
    ...(label && { label }),
    ...(lang && { lang }),
    ...(model && { model }),
    ...(instructions && { instructions }),
  };
};

/**
 * Normalizes and deduplicates voice profiles by `voice`, keeping the first occurrence
 * and filling in any missing optional metadata from later duplicates.
 */
export const dedupeVoiceProfiles = (
  profiles: CustomTTSVoiceProfile[],
): CustomTTSVoiceProfile[] => {
  const byVoice = new Map<string, CustomTTSVoiceProfile>();
  for (const raw of profiles) {
    const profile = normalizeVoiceProfile(raw);
    if (!profile) continue;
    const existing = byVoice.get(profile.voice);
    if (!existing) {
      byVoice.set(profile.voice, profile);
      continue;
    }
    byVoice.set(profile.voice, {
      voice: existing.voice,
      ...(existing.label || profile.label ? { label: existing.label ?? profile.label } : {}),
      ...(existing.lang || profile.lang ? { lang: existing.lang ?? profile.lang } : {}),
      ...(existing.model || profile.model ? { model: existing.model ?? profile.model } : {}),
      ...(existing.instructions || profile.instructions
        ? { instructions: existing.instructions ?? profile.instructions }
        : {}),
    });
  }
  return [...byVoice.values()];
};

/**
 * Parses batch voice text split on newlines, English commas, or Chinese commas.
 * Supports:
 * - `voice`
 * - `voice=label`
 * - `voice|label|lang|model`
 */
export const parseVoiceBatchText = (raw: string): CustomTTSVoiceProfile[] => {
  const entries = raw.split(/[\r\n,，]+/);
  const parsed: CustomTTSVoiceProfile[] = [];
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (!trimmed) continue;
    if (trimmed.includes('|')) {
      const [voice = '', label, lang, model] = trimmed.split('|');
      parsed.push({
        voice,
        ...(label !== undefined && { label }),
        ...(lang !== undefined && { lang }),
        ...(model !== undefined && { model }),
      });
    } else if (trimmed.includes('=')) {
      const sep = trimmed.indexOf('=');
      parsed.push({
        voice: trimmed.slice(0, sep),
        label: trimmed.slice(sep + 1),
      });
    } else {
      parsed.push({ voice: trimmed });
    }
  }
  return dedupeVoiceProfiles(parsed);
};

/**
 * Returns the structured voice profiles configured on a service.
 * Prefers non-empty `voiceProfiles`, otherwise falls back to parsing legacy `voices`.
 */
export const getServiceVoiceProfiles = (
  service: Pick<CustomTTSService, 'voices' | 'voiceProfiles'>,
): CustomTTSVoiceProfile[] => {
  if (service.voiceProfiles && service.voiceProfiles.length > 0) {
    return dedupeVoiceProfiles(service.voiceProfiles);
  }
  if (service.voices?.trim()) {
    return parseVoiceBatchText(service.voices);
  }
  return [];
};

/**
 * Looks up a configured voice profile by its voice identifier.
 */
export const resolveVoiceProfile = (
  service: Pick<CustomTTSService, 'voices' | 'voiceProfiles'>,
  voice: string,
): CustomTTSVoiceProfile | undefined =>
  getServiceVoiceProfiles(service).find((profile) => profile.voice === voice);
