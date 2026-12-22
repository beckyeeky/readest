import type { AppService } from '@/types/system';
import type { TTSWordBoundary } from '@/libs/edgeTTS';
import { BufferedTTSClient } from './BufferedTTSClient';
import { DEFAULT_PARAGRAPH_GAP_SEC, DEFAULT_SENTENCE_GAP_SEC, gapAfterSentence } from './gap';
import {
  buildPreparedChunkKey,
  filterMarksByLang,
  normalizePrimaryLang,
  parseSSMLMarksWithRouting,
} from './langRouting';
import { NativeAudioPlayer } from './NativeAudioPlayer';
import { applyEdgeFade, findSpeechBounds } from './pcm';
import { CachingProvider } from './providers/cache';
import {
  SpeechProvider,
  SpeechSynthesisFatalError,
  SpeechSynthesisPermanentError,
  SpeechSynthesisRequest,
  SpeechSynthesisResult,
} from './providers/types';
import { timeStretchInWorker } from './timeStretchWorker';
import type { TTSClient, TTSCapabilities, TTSMessageEvent } from './TTSClient';
import type { TTSController } from './TTSController';
import { calibrateVoiceRate, recordMeasuredDuration, recordProvisionalDuration } from './ttsDuration';
import type {
  TTSGranularity,
  TTSLangRoutingConfig,
  TTSMark,
  TTSVoice,
  TTSVoicesGroup,
} from './types';
import { TTSAudioBuffer, WebAudioPlayer, WebAudioPlayerEvent } from './WebAudioPlayer';
import { alignBoundariesToSpeech, findBoundaryIndexAtTime } from './wordHighlight';

const TICKS_PER_SECOND = 10_000_000;
const MAX_CONSECUTIVE_SKIPS = 3;
const MAX_PREPARED_CHUNKS = 12;

interface PreparedChunk {
  buffer: TTSAudioBuffer;
  trimStartSec: number;
  trimmedDurationSec: number;
}

export interface ResolvedMarkRoute {
  lang: string;
  provider: string;
  client: TTSClient;
  bufferedProvider: SpeechProvider | null;
  voice: string;
  rate: number;
}

interface ResolvedItem {
  mark: TTSMark;
  route: ResolvedMarkRoute;
}

interface ChunkMeta {
  mark: TTSMark;
  route: ResolvedMarkRoute;
  boundaries: TTSWordBoundary[];
  trimStartSec: number;
  trimmedDurationSec: number;
  req: SpeechSynthesisRequest;
}

type SpeakQueueEvent =
  | { kind: 'chunk-start'; index: number }
  | { kind: 'chunk-skip'; markName: string }
  | { kind: 'session-end' }
  | { kind: 'error'; message: string };

type DirectOverrideClient = TTSClient & {
  speakMarkOverride?: (
    mark: TTSMark,
    signal: AbortSignal,
    opts: { voiceId?: string; rate?: number; pitch?: number },
  ) => AsyncGenerator<TTSMessageEvent>;
  getVoiceIdFromLang?: (lang: string) => Promise<string>;
};

class AsyncQueue<T> {
  #items: T[] = [];
  #resolvers: Array<(item: T) => void> = [];

  push(item: T): void {
    const resolve = this.#resolvers.shift();
    if (resolve) resolve(item);
    else this.#items.push(item);
  }

  next(): Promise<T> {
    const item = this.#items.shift();
    if (item !== undefined) return Promise.resolve(item);
    return new Promise((resolve) => this.#resolvers.push(resolve));
  }
}

export interface RoutedTTSClientDeps {
  getConfig: () => TTSLangRoutingConfig;
  getFallbackClient: () => TTSClient;
  getClientByProvider: (provider: string) => TTSClient | null;
  getRootLang: () => string;
  resolveMarkRange?: (markName: string) => Range | null | undefined;
}

const isBufferedClient = (client: TTSClient | null | undefined): client is BufferedTTSClient =>
  client instanceof BufferedTTSClient;

const getBufferedProvider = (client: TTSClient): SpeechProvider | null => {
  if (client instanceof BufferedTTSClient) return client.getSpeechProvider();
  return null;
};

export class RoutedTTSClient implements TTSClient {
  name = 'routed-tts';
  initialized = true;
  controller?: TTSController;
  appService?: AppService | null;

  #deps: RoutedTTSClientDeps;
  #player: WebAudioPlayer | NativeAudioPlayer;
  #primaryLang = 'en';
  #speakingLang = '';
  #currentVoiceId = '';
  #rate = 1.0;
  #pitch = 1.0;
  #sentenceGapSec = DEFAULT_SENTENCE_GAP_SEC;
  #paragraphGapSec = DEFAULT_PARAGRAPH_GAP_SEC;

  #activeGeneration: number | null = null;
  #activeQueue: AsyncQueue<SpeakQueueEvent> | null = null;
  #chunkMeta: ChunkMeta[] = [];
  #isPlaying = false;
  #wordTrackingRafId: number | null = null;
  #consecutiveSkips = 0;
  #activeDirectClient: TTSClient | null = null;

  #preparedChunks = new Map<string, Promise<PreparedChunk>>();
  #playingParagraphKey: string | null = null;

  constructor(
    controller: TTSController | undefined,
    appService: AppService | null | undefined,
    deps: RoutedTTSClientDeps,
  ) {
    this.controller = controller;
    this.appService = appService;
    this.#deps = deps;
    this.#player = appService?.isIOSApp ? new NativeAudioPlayer() : new WebAudioPlayer();
  }

  async init(): Promise<boolean> {
    this.initialized = true;
    return true;
  }

  #preparedKey(provider: SpeechProvider, req: SpeechSynthesisRequest, rate: number): string {
    return buildPreparedChunkKey(provider.id, provider.cacheScope?.(req), req, rate);
  }

  async resolveRouteForLang(lang: string): Promise<ResolvedMarkRoute> {
    const config = this.#deps.getConfig();
    const normLang = normalizePrimaryLang(lang) || normalizePrimaryLang(this.#primaryLang) || 'en';
    const route = config.enabled ? config.routes[normLang] : undefined;

    if (route?.provider) {
      const targetClient = this.#deps.getClientByProvider(route.provider);
      if (targetClient && targetClient.initialized) {
        let voice = route.voice;
        if (!voice) {
          const withLangLookup = targetClient as DirectOverrideClient;
          if (typeof withLangLookup.getVoiceIdFromLang === 'function') {
            voice = await withLangLookup.getVoiceIdFromLang(normLang);
          } else {
            voice = targetClient.getVoiceId() || '';
          }
        }
        const rate =
          typeof route.rate === 'number' && Number.isFinite(route.rate) && route.rate > 0
            ? route.rate
            : this.#rate;
        return {
          lang: normLang,
          provider: targetClient.name,
          client: targetClient,
          bufferedProvider: getBufferedProvider(targetClient),
          voice,
          rate,
        };
      }
    }

    const fallback = this.#deps.getFallbackClient();
    let voice = fallback.getVoiceId() || '';
    const withLangLookup = fallback as DirectOverrideClient;
    if (isBufferedClient(fallback) || !voice) {
      if (typeof withLangLookup.getVoiceIdFromLang === 'function') {
        voice = await withLangLookup.getVoiceIdFromLang(normLang);
      }
    }
    return {
      lang: normLang,
      provider: fallback.name,
      client: fallback,
      bufferedProvider: getBufferedProvider(fallback),
      voice,
      rate: this.#rate,
    };
  }

  async #synthesizeWithRetry(
    provider: SpeechProvider,
    req: SpeechSynthesisRequest,
    signal: AbortSignal,
    maxAttempts = 3,
  ): Promise<SpeechSynthesisResult | undefined> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (signal.aborted) return undefined;
      try {
        return await provider.synthesize(req, signal);
      } catch (err) {
        if (err instanceof SpeechSynthesisPermanentError) throw err;
        if (err instanceof SpeechSynthesisFatalError) throw err;
        if (signal.aborted) return undefined;
        lastError = err;
        console.warn(`Routed TTS synthesis attempt ${attempt}/${maxAttempts} failed`, err);
        if (attempt < maxAttempts && !signal.aborted) {
          await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
      }
    }
    throw lastError;
  }

  #recordDurations(
    voiceId: string,
    text: string,
    boundaries: TTSWordBoundary[],
    trimmedDurationSec?: number,
  ) {
    if (!voiceId) return;
    if (trimmedDurationSec !== undefined) {
      recordMeasuredDuration(voiceId, text, trimmedDurationSec);
      calibrateVoiceRate(voiceId, text, trimmedDurationSec);
      return;
    }
    const last = boundaries[boundaries.length - 1];
    if (last) {
      recordProvisionalDuration(voiceId, text, (last.offset + last.duration) / TICKS_PER_SECOND);
    }
  }

  #partitionRuns(items: ResolvedItem[]): Array<
    | { kind: 'buffered'; items: ResolvedItem[]; runRate: number }
    | { kind: 'direct'; item: ResolvedItem }
  > {
    const runs: Array<
      | { kind: 'buffered'; items: ResolvedItem[]; runRate: number }
      | { kind: 'direct'; item: ResolvedItem }
    > = [];
    const isNativePlayer = this.#player instanceof NativeAudioPlayer;

    for (const item of items) {
      if (!item.route.bufferedProvider) {
        runs.push({ kind: 'direct', item });
        continue;
      }
      const prev = runs[runs.length - 1];
      if (
        prev &&
        prev.kind === 'buffered' &&
        (!isNativePlayer || Math.abs(prev.runRate - item.route.rate) < 0.0001)
      ) {
        prev.items.push(item);
      } else {
        runs.push({ kind: 'buffered', items: [item], runRate: item.route.rate });
      }
    }
    return runs;
  }

  async *speak(
    ssml: string,
    signal: AbortSignal,
    preload = false,
  ): AsyncGenerator<TTSMessageEvent> {
    const config = this.#deps.getConfig();
    const { marks } = parseSSMLMarksWithRouting(ssml, {
      primaryLang: this.#primaryLang,
      rootLang: this.#deps.getRootLang(),
      resolveRange: preload ? undefined : this.#deps.resolveMarkRange,
    });
    const filteredMarks = filterMarksByLang(marks, config.enabled ? config.filterMode : 'all');
    if (filteredMarks.length === 0) {
      yield { code: 'end', message: 'Filtered out' };
      return;
    }

    const items: ResolvedItem[] = [];
    for (const mark of filteredMarks) {
      const route = await this.resolveRouteForLang(mark.language);
      items.push({ mark, route });
    }

    if (preload) {
      yield* this.#preload(items, signal);
      return;
    }

    await this.stopInternal();
    const runs = this.#partitionRuns(items);

    for (let runIdx = 0; runIdx < runs.length; runIdx++) {
      if (signal.aborted) {
        yield { code: 'error', message: 'Aborted' };
        return;
      }
      const run = runs[runIdx]!;
      if (run.kind === 'direct') {
        yield* this.#speakDirectItem(run.item, signal);
        continue;
      }
      yield* this.#speakBufferedRun(
        run.items,
        filteredMarks,
        signal,
        runIdx === 0,
        run.runRate,
      );
    }

    if (!signal.aborted) {
      yield { code: 'end', message: 'Speak finished' };
    }
  }

  async *#preload(items: ResolvedItem[], signal: AbortSignal): AsyncGenerator<TTSMessageEvent> {
    const maxImmediate = 2;
    const bufferedEntries = items.filter((item) => item.route.bufferedProvider !== null);

    // Hint windowed providers up front in reading order, grouped by provider instance.
    const windowedGroups = new Map<SpeechProvider, SpeechSynthesisRequest[]>();
    for (const item of bufferedEntries) {
      const provider = item.route.bufferedProvider!;
      if (!provider.prefetch) continue;
      const req: SpeechSynthesisRequest = {
        lang: item.route.lang,
        text: item.mark.text,
        voice: item.route.voice,
        pitch: this.#pitch,
      };
      const list = windowedGroups.get(provider);
      if (list) list.push(req);
      else windowedGroups.set(provider, [req]);
    }
    for (const [provider, reqs] of windowedGroups) {
      if (signal.aborted) break;
      const firstMatch = bufferedEntries.find(
        (entry) => entry.route.bufferedProvider === provider,
      );
      const firstReq = reqs[0];
      provider.prefetch?.(reqs, 'listen', signal, {
        background: true,
        onDelivered: (req, result) => {
          this.#recordDurations(req.voice, req.text, result.boundaries);
          if (req === firstReq && firstMatch && !signal.aborted) {
            this.#prepareAhead(provider, req, firstMatch.route.rate, result.audio);
          }
        },
      });
    }

    const immediate = bufferedEntries.filter((e) => !e.route.bufferedProvider!.prefetch);
    for (let i = 0; i < Math.min(maxImmediate, immediate.length); i++) {
      if (signal.aborted) break;
      const item = immediate[i]!;
      const provider = item.route.bufferedProvider!;
      const req: SpeechSynthesisRequest = {
        lang: item.route.lang,
        text: item.mark.text,
        voice: item.route.voice,
        pitch: this.#pitch,
      };
      try {
        const result = await this.#synthesizeWithRetry(provider, req, signal);
        if (result) {
          this.#recordDurations(req.voice, req.text, result.boundaries);
          if (i === 0 && !signal.aborted) {
            this.#prepareAhead(provider, req, item.route.rate, result.audio);
          }
        }
      } catch (err) {
        console.warn('Error preloading routed mark', i, err);
      }
    }

    if (immediate.length > maxImmediate) {
      (async () => {
        for (let i = maxImmediate; i < immediate.length; i++) {
          if (signal.aborted) break;
          const item = immediate[i]!;
          const provider = item.route.bufferedProvider!;
          const req: SpeechSynthesisRequest = {
            lang: item.route.lang,
            text: item.mark.text,
            voice: item.route.voice,
            pitch: this.#pitch,
          };
          try {
            const result = await this.#synthesizeWithRetry(provider, req, signal);
            if (result) this.#recordDurations(req.voice, req.text, result.boundaries);
          } catch (err) {
            console.warn('Error preloading routed mark (bg)', i, err);
          }
        }
      })();
    }

    yield { code: 'end', message: 'Preload finished' };
  }

  async *#speakDirectItem(
    item: ResolvedItem,
    signal: AbortSignal,
  ): AsyncGenerator<TTSMessageEvent> {
    const { mark, route } = item;
    this.#activeDirectClient = route.client;
    this.#currentVoiceId = route.voice;
    this.#speakingLang = mark.language;

    // Ensure sentence highlight draws cleanly when the routed session reports
    // wordBoundaries capability from another configured buffered engine.
    this.controller?.dispatchSpeakMark(mark, false, false);
    this.controller?.prepareSpeakWords([]);

    try {
      const overrideClient = route.client as DirectOverrideClient;
      if (typeof overrideClient.speakMarkOverride === 'function') {
        for await (const ev of overrideClient.speakMarkOverride(mark, signal, {
          voiceId: route.voice || undefined,
          rate: route.rate,
          pitch: this.#pitch,
        })) {
          if (ev.code === 'end') continue;
          yield ev;
          if (ev.code === 'error') return;
        }
      } else {
        const escaped = mark.text
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        const singleSsml = `<speak xmlns="http://www.w3.org/2001/10/synthesis" xml:lang="${mark.language}"><mark name="${mark.name}"/>${escaped}</speak>`;
        for await (const ev of route.client.speak(singleSsml, signal, false)) {
          if (ev.code === 'end') continue;
          yield ev;
          if (ev.code === 'error') return;
        }
      }
    } finally {
      if (this.#activeDirectClient === route.client) {
        this.#activeDirectClient = null;
      }
    }
  }

  async *#speakBufferedRun(
    items: ResolvedItem[],
    allMarks: TTSMark[],
    signal: AbortSignal,
    isFirstRun: boolean,
    runRate: number,
  ): AsyncGenerator<TTSMessageEvent> {
    const queue = new AsyncQueue<SpeakQueueEvent>();
    const chunkMeta: ChunkMeta[] = [];
    this.#activeQueue = queue;
    this.#chunkMeta = chunkMeta;

    const generation = this.#player.startSession(
      (event: WebAudioPlayerEvent) => {
        if (event.type === 'chunk-start') {
          queue.push({ kind: 'chunk-start', index: event.chunkIndex });
        } else if (event.type === 'session-end') {
          queue.push({ kind: 'session-end' });
        } else {
          queue.push({ kind: 'error', message: event.message });
        }
      },
      { startAfterPreviousSec: isFirstRun ? this.#paragraphGapSec : this.#sentenceGapSec },
    );
    this.#activeGeneration = generation;
    this.#isPlaying = true;
    await this.#player.ensureContext();

    if (this.#player instanceof NativeAudioPlayer) {
      await this.#player.setRate(runRate);
    }

    void this.#runBufferedScheduler(items, signal, generation, queue, chunkMeta, isFirstRun);

    let abortHandler: (() => void) | null = null;
    try {
      if (signal.aborted) {
        yield { code: 'error', message: 'Aborted' };
        return;
      }
      abortHandler = () => queue.push({ kind: 'error', message: 'Aborted' });
      signal.addEventListener('abort', abortHandler);

      for (;;) {
        const event = await queue.next();
        if (event.kind === 'chunk-start') {
          const meta = chunkMeta[event.index];
          if (!meta) continue;
          this.#currentVoiceId = meta.route.voice;
          this.#speakingLang = meta.mark.language;
          const hasWords = meta.boundaries.length > 0;
          const located = this.controller?.dispatchSpeakMark(meta.mark, false, hasWords);
          const provider = meta.route.bufferedProvider;
          const parts = allMarks.filter((m) => m.name === meta.mark.name);
          const played = chunkMeta.filter((c) => c.mark.name === meta.mark.name);
          if (
            located &&
            meta.mark === parts.at(-1) &&
            played.length === parts.length &&
            provider instanceof CachingProvider
          ) {
            void provider.recordMark(
              located.sectionIndex,
              located.ordinal,
              played.map((c) => c.req),
            );
          }
          this.#startWordTracking(generation, event.index, meta);
          yield {
            code: 'boundary',
            message: `Start chunk: ${meta.mark.name}`,
            mark: meta.mark.name,
          };
        } else if (event.kind === 'chunk-skip') {
          // Skipped chunk within the run; keep going until session-end.
          continue;
        } else if (event.kind === 'session-end') {
          return;
        } else {
          yield { code: 'error', message: event.message };
          return;
        }
      }
    } finally {
      if (abortHandler) signal.removeEventListener('abort', abortHandler);
      this.#stopWordTracking();
      if (this.#activeGeneration === generation) {
        this.#isPlaying = false;
        this.#activeGeneration = null;
        this.#activeQueue = null;
        this.#player.abortSession();
      }
    }
  }

  async #runBufferedScheduler(
    items: ResolvedItem[],
    signal: AbortSignal,
    generation: number,
    queue: AsyncQueue<SpeakQueueEvent>,
    chunkMeta: ChunkMeta[],
    isFirstRun: boolean,
  ): Promise<void> {
    try {
      for (let i = 0; i < items.length; i++) {
        if (signal.aborted || this.#activeGeneration !== generation) return;
        const { mark, route } = items[i]!;
        const provider = route.bufferedProvider;
        if (!provider) continue;

        const req: SpeechSynthesisRequest = {
          lang: route.lang,
          text: mark.text,
          voice: route.voice,
          pitch: this.#pitch,
        };
        if (isFirstRun && i === 0) {
          this.#playingParagraphKey = this.#preparedKey(provider, req, route.rate);
        }

        let result: SpeechSynthesisResult | undefined;
        try {
          result = await this.#synthesizeWithRetry(provider, req, signal);
        } catch (error) {
          if (error instanceof SpeechSynthesisFatalError) {
            queue.push({ kind: 'error', message: error.message });
            return;
          }
          if (error instanceof SpeechSynthesisPermanentError) {
            console.warn('Routed TTS: no audio for:', mark.text);
            queue.push({ kind: 'chunk-skip', markName: mark.name });
            continue;
          }
          const message = error instanceof Error ? error.message : String(error);
          this.#consecutiveSkips += 1;
          if (this.#consecutiveSkips > MAX_CONSECUTIVE_SKIPS) {
            queue.push({ kind: 'error', message });
            return;
          }
          queue.push({ kind: 'chunk-skip', markName: mark.name });
          continue;
        }
        if (!result || signal.aborted || this.#activeGeneration !== generation) return;
        this.#consecutiveSkips = 0;
        this.#recordDurations(route.voice, mark.text, result.boundaries);

        if (this.#player instanceof NativeAudioPlayer) {
          const ready = await this.#player.waitUntilReady(generation);
          if (!ready || signal.aborted) return;
          const idx = chunkMeta.length;
          const meta: ChunkMeta = {
            mark,
            route,
            boundaries: result.boundaries,
            trimStartSec: 0,
            trimmedDurationSec: 0,
            req,
          };
          chunkMeta.push(meta);
          try {
            const durationSec = await this.#player.scheduleRawChunk(generation, idx, result.audio, {
              gapSec: gapAfterSentence(this.#sentenceGapSec, mark.text),
            });
            meta.trimmedDurationSec = durationSec;
            this.#recordDurations(route.voice, mark.text, result.boundaries, durationSec);
          } catch (error) {
            console.warn('Routed TTS: failed to enqueue native audio:', mark.text, error);
            queue.push({ kind: 'chunk-skip', markName: mark.name });
          }
          continue;
        }

        const webPlayer = this.#player;
        let prepared: PreparedChunk;
        try {
          const ahead =
            isFirstRun && i === 0 ? this.#takePrepared(provider, req, route.rate) : null;
          prepared = await (ahead ?? this.#prepareChunkBuffer(webPlayer, result.audio, route.rate));
        } catch (error) {
          console.warn('Routed TTS: failed to decode audio:', mark.text, error);
          queue.push({ kind: 'chunk-skip', markName: mark.name });
          continue;
        }
        this.#recordDurations(
          route.voice,
          mark.text,
          result.boundaries,
          prepared.trimmedDurationSec,
        );

        const ready = await this.#player.waitUntilReady(generation);
        if (!ready || signal.aborted) return;
        chunkMeta.push({
          mark,
          route,
          boundaries: alignBoundariesToSpeech(result.boundaries, prepared.trimStartSec),
          trimStartSec: prepared.trimStartSec,
          trimmedDurationSec: prepared.trimmedDurationSec,
          req,
        });
        this.#player.scheduleChunk(generation, prepared.buffer, {
          trimStartSec: prepared.trimStartSec,
          mediaScale: prepared.trimmedDurationSec / prepared.buffer.duration,
          gapSec: gapAfterSentence(this.#sentenceGapSec, mark.text),
        });
      }

      if (!signal.aborted && this.#activeGeneration === generation) {
        this.#player.endSession(generation);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      queue.push({ kind: 'error', message });
    }
  }

  #prepareAhead(
    provider: SpeechProvider,
    req: SpeechSynthesisRequest,
    rate: number,
    data: ArrayBuffer,
  ): void {
    const player = this.#player;
    if (!(player instanceof WebAudioPlayer)) return;
    if (this.#preparedChunks.size >= MAX_PREPARED_CHUNKS) return;
    const key = this.#preparedKey(provider, req, rate);
    if (key === this.#playingParagraphKey || this.#preparedChunks.has(key)) return;
    const prepared = this.#prepareChunkBuffer(player, data.slice(0), rate);
    this.#preparedChunks.set(key, prepared);
    prepared.catch(() => {
      if (this.#preparedChunks.get(key) === prepared) this.#preparedChunks.delete(key);
    });
  }

  #takePrepared(
    provider: SpeechProvider,
    req: SpeechSynthesisRequest,
    rate: number,
  ): Promise<PreparedChunk> | null {
    const key = this.#preparedKey(provider, req, rate);
    const prepared = this.#preparedChunks.get(key);
    if (!prepared) return null;
    for (const passed of this.#preparedChunks.keys()) {
      this.#preparedChunks.delete(passed);
      if (passed === key) break;
    }
    return prepared;
  }

  async #prepareChunkBuffer(
    player: WebAudioPlayer,
    data: ArrayBuffer,
    rate: number,
  ): Promise<PreparedChunk> {
    const decoded = await player.decode(data);
    const sampleRate = decoded.sampleRate;
    const channel = decoded.getChannelData(0);
    const bounds = findSpeechBounds(channel, sampleRate);
    const startSample = Math.floor(bounds.startSec * sampleRate);
    const endSample = Math.min(channel.length, Math.ceil(bounds.endSec * sampleRate));
    const trimmed = channel.subarray(startSample, endSample);
    const trimmedDurationSec = trimmed.length / sampleRate;
    const samples = rate !== 1 ? await timeStretchInWorker(trimmed, sampleRate, rate) : trimmed;
    const buffer = await player.createMonoBuffer(samples, sampleRate);
    applyEdgeFade(buffer.getChannelData(0), sampleRate);
    return { buffer, trimStartSec: startSample / sampleRate, trimmedDurationSec };
  }

  #startWordTracking(generation: number, chunkIndex: number, meta: ChunkMeta): void {
    this.#stopWordTracking();
    const controller = this.controller;
    if (!controller) return;
    controller.prepareSpeakWords(meta.boundaries.map((b) => b.text));
    if (!meta.boundaries.length) return;
    let lastIndex = -1;
    const tick = () => {
      const pos = this.#player.getPlaybackPosition(generation);
      if (pos && pos.chunkIndex === chunkIndex) {
        const index = findBoundaryIndexAtTime(meta.boundaries, pos.mediaTimeSec);
        if (index !== lastIndex && index >= 0) {
          lastIndex = index;
          controller.dispatchSpeakWord(index);
        }
      }
      this.#wordTrackingRafId = requestAnimationFrame(tick);
    };
    this.#wordTrackingRafId = requestAnimationFrame(tick);
  }

  #stopWordTracking(): void {
    if (this.#wordTrackingRafId !== null) {
      cancelAnimationFrame(this.#wordTrackingRafId);
      this.#wordTrackingRafId = null;
    }
  }

  async pause(): Promise<boolean> {
    if (this.#activeDirectClient) {
      return await this.#activeDirectClient.pause();
    }
    if (!this.#isPlaying) return true;
    await this.#player.pauseContext();
    return true;
  }

  async resume(): Promise<boolean> {
    if (this.#activeDirectClient) {
      return await this.#activeDirectClient.resume();
    }
    await this.#player.resumeContext();
    return true;
  }

  async stop(handover = false): Promise<void> {
    if (!handover) {
      this.#preparedChunks.clear();
      this.#playingParagraphKey = null;
    }
    await this.stopInternal();
  }

  protected async stopInternal(): Promise<void> {
    this.#stopWordTracking();
    this.#isPlaying = false;
    if (this.#activeDirectClient) {
      const direct = this.#activeDirectClient;
      this.#activeDirectClient = null;
      await direct.stop().catch(() => {});
    }
    if (this.#activeGeneration !== null) {
      this.#activeGeneration = null;
      this.#activeQueue?.push({ kind: 'error', message: 'Aborted' });
      this.#activeQueue = null;
      this.#player.abortSession();
    }
  }

  getChunkPosition(): number | null {
    const generation = this.#activeGeneration;
    if (generation === null) return null;
    const pos = this.#player.getPlaybackPosition(generation);
    if (!pos) return null;
    const meta = this.#chunkMeta[pos.chunkIndex];
    if (!meta) return null;
    return Math.min(Math.max(pos.mediaTimeSec - meta.trimStartSec, 0), meta.trimmedDurationSec);
  }

  setPrimaryLang(lang: string): void {
    this.#primaryLang = lang;
    this.#deps.getFallbackClient().setPrimaryLang(lang);
  }

  syncPrimaryLang(lang: string): void {
    this.#primaryLang = lang;
  }

  async setRate(rate: number): Promise<void> {
    this.#rate = rate;
    if (this.#player instanceof NativeAudioPlayer) {
      await this.#player.setRate(rate);
    }
    await this.#deps.getFallbackClient().setRate(rate).catch(() => {});
  }

  syncRate(rate: number): void {
    this.#rate = rate;
    if (this.#player instanceof NativeAudioPlayer) {
      void this.#player.setRate(rate);
    }
  }

  async setPitch(pitch: number): Promise<void> {
    this.#pitch = pitch;
    await this.#deps.getFallbackClient().setPitch(pitch).catch(() => {});
  }

  async setVoice(voice: string): Promise<void> {
    this.#currentVoiceId = voice;
    await this.#deps.getFallbackClient().setVoice(voice).catch(() => {});
  }

  setSentenceGap(sec: number): void {
    this.#sentenceGapSec = sec;
  }

  setParagraphGap(sec: number): void {
    this.#paragraphGapSec = sec;
  }

  async getAllVoices(): Promise<TTSVoice[]> {
    return this.#deps.getFallbackClient().getAllVoices();
  }

  async getVoices(lang: string): Promise<TTSVoicesGroup[]> {
    return this.#deps.getFallbackClient().getVoices(lang);
  }

  getGranularities(): TTSGranularity[] {
    return ['sentence'];
  }

  getCapabilities(): TTSCapabilities {
    const config = this.#deps.getConfig();
    const fallback = this.#deps.getFallbackClient();
    const activeClients: TTSClient[] = [fallback];
    if (config.enabled) {
      for (const route of Object.values(config.routes)) {
        if (!route?.provider) continue;
        const client = this.#deps.getClientByProvider(route.provider);
        if (client?.initialized && !activeClients.includes(client)) {
          activeClients.push(client);
        }
      }
    }
    const anyBuffered = activeClients.some((c) => isBufferedClient(c));
    const allBuffered = activeClients.every((c) => isBufferedClient(c));
    return {
      wordBoundaries: anyBuffered,
      mediaClock: allBuffered,
      gapControl: allBuffered,
      liveRateChange: allBuffered && this.#player instanceof NativeAudioPlayer,
      scheduledGaps: allBuffered && !(this.#player instanceof NativeAudioPlayer),
      preloadsAudio: anyBuffered,
    };
  }

  getVoiceId(): string {
    return this.#currentVoiceId || this.#deps.getFallbackClient().getVoiceId();
  }

  getSpeakingLang(): string {
    return this.#speakingLang || this.#deps.getFallbackClient().getSpeakingLang();
  }

  clearPreparedChunks(): void {
    this.#preparedChunks.clear();
    this.#playingParagraphKey = null;
  }

  async shutdown(): Promise<void> {
    await this.stopInternal();
    this.#preparedChunks.clear();
    this.#playingParagraphKey = null;
    await this.#player.shutdown();
  }
}
