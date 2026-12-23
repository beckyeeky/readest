/**
 * A structured voice entry managed under a single CustomTTSService.
 * Optional fields fall back to the parent service's defaults.
 */
export interface CustomTTSVoiceProfile {
  /** Voice identifier sent to the TTS service (e.g. `alloy`, `FunAudioLLM/CosyVoice2-0.5B:alex`, Fish `reference_id`). */
  voice: string;
  /** Optional human-readable name shown in the voice picker and multi-language routing. */
  label?: string;
  /** Optional BCP-47 language code (e.g. `zh-CN`, `en-US`, `mul`). Unset means auto/multilingual. */
  lang?: string;
  /** Optional model override for this voice (defaults to `service.model`). */
  model?: string;
  /** Optional speaking-style instructions override (defaults to `service.instructions`). */
  instructions?: string;
}

/**
 * A user-configured OpenAI-compatible speech service (`POST {baseUrl}/audio/speech`).
 * Its voices join the Read Aloud voice picker as one group; synced as the
 * `custom_tts` replica kind with `apiKey` encrypted.
 */
export interface CustomTTSService {
  id: string;
  name: string;
  /** e.g. https://api.openai.com/v1 */
  baseUrl: string;
  apiKey?: string;
  model: string;
  /** Style instructions for models that take them (e.g. gpt-4o-mini-tts). */
  instructions?: string;
  /** Audio format to request; unset means MP3. 'none' sends no format, for
   * services that only produce their own default (often WAV). */
  responseFormat?: 'mp3' | 'wav' | 'none';
  /** Comma-separated voice names, used instead of asking the service, for
   * services that can't list their voices (e.g. Gemini behind a gateway). */
  voices?: string;
  /** Structured per-voice profiles managed under this service. Takes precedence
   * over `voices` when non-empty. */
  voiceProfiles?: CustomTTSVoiceProfile[];
  disabled?: boolean;
  addedAt: number;
  updatedAt: number;
  deletedAt?: number;
  reincarnation?: string;
  lastSeenCipher?: Record<string, string>;
}
