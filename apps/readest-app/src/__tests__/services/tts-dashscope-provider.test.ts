// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { fetchMock, wsConnectMock } = vi.hoisted(() => ({
  fetchMock: vi.fn(),
  wsConnectMock: vi.fn(),
}));

vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));
vi.mock('@tauri-apps/plugin-websocket', () => ({
  default: { connect: wsConnectMock },
}));

import {
  discoverServiceVoices,
  isDashScopeQwenTTSModel,
  isDashScopeService,
  OpenAICompatibleSpeechProvider,
  speechEndpoint,
} from '@/services/tts/providers/openaiCompatible';
import { SpeechSynthesisFatalError } from '@/services/tts/providers/types';
import type { CustomTTSService } from '@/types/customTTS';

const makeService = (overrides: Partial<CustomTTSService> = {}): CustomTTSService => ({
  id: 'ds1',
  name: 'DashScope',
  baseUrl: 'https://dashscope.aliyuncs.com',
  apiKey: 'sk-dash',
  model: 'cosyvoice-v3-flash',
  addedAt: 1,
  updatedAt: 1,
  ...overrides,
});

const req = (voice: string, text = '你好，世界。', lang = 'zh-CN') => ({
  lang,
  text,
  voice,
  pitch: 1,
});

describe('DashScope (Aliyun Model Studio) support', () => {
  const originalPlatform = process.env['NEXT_PUBLIC_APP_PLATFORM'];

  beforeEach(() => {
    fetchMock.mockReset();
    wsConnectMock.mockReset();
    delete process.env['NEXT_PUBLIC_APP_PLATFORM'];
  });

  afterEach(() => {
    if (originalPlatform === undefined) delete process.env['NEXT_PUBLIC_APP_PLATFORM'];
    else process.env['NEXT_PUBLIC_APP_PLATFORM'] = originalPlatform;
  });

  it('detects DashScope hosts and Qwen-TTS models', () => {
    expect(isDashScopeService({ baseUrl: 'https://dashscope.aliyuncs.com' })).toBe(true);
    expect(isDashScopeService({ baseUrl: 'https://dashscope-intl.aliyuncs.com/v1' })).toBe(true);
    expect(isDashScopeService({ baseUrl: 'https://ws1.cn-beijing.maas.aliyuncs.com' })).toBe(true);
    expect(isDashScopeService({ baseUrl: 'https://api.openai.com/v1' })).toBe(false);
    expect(isDashScopeQwenTTSModel('qwen3-tts-flash')).toBe(true);
    expect(isDashScopeQwenTTSModel('cosyvoice-v3-flash')).toBe(false);
  });

  it('exposes curated built-in preset voices per model without calling the network', async () => {
    const v3 = makeService({ model: 'cosyvoice-v3-flash' });
    const v2 = makeService({ id: 'ds2', model: 'cosyvoice-v2' });
    const qwen = makeService({ id: 'ds3', model: 'qwen3-tts-flash' });
    const provider = new OpenAICompatibleSpeechProvider(
      () => [v3, v2, qwen],
      async () => true,
    );

    const voices = await provider.getAllVoices();
    expect(voices.some((v) => v.id === 'ds1:longanyang')).toBe(true);
    expect(voices.some((v) => v.id === 'ds1:longanhuan_v3')).toBe(true);
    expect(voices.some((v) => v.id === 'ds1:longxiaochun_v3')).toBe(true);
    expect(voices.some((v) => v.id === 'ds2:longxiaochun_v2')).toBe(true);
    expect(voices.some((v) => v.id === 'ds3:Cherry')).toBe(true);
    expect(voices.some((v) => v.id === 'ds3:Ethan')).toBe(true);
    expect(voices.some((v) => v.id === 'ds3:Serena')).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();

    const discovered = await discoverServiceVoices(qwen);
    expect(discovered.some((v) => v.voice === 'Cherry')).toBe(true);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('synthesizes Qwen-TTS over HTTP and decodes both audio.url and base64 audio.data', async () => {
    const qwen = makeService({ model: 'qwen3-tts-flash' });
    const provider = new OpenAICompatibleSpeechProvider(
      () => [qwen],
      async () => true,
    );

    // 1. output.audio.url flow
    fetchMock
      .mockResolvedValueOnce(
        Response.json({
          output: { audio: { url: 'https://oss.example.com/audio.wav' } },
        }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'Content-Type': 'audio/wav' },
        }),
      );

    const urlRes = await provider.synthesize(req('ds1:Cherry'), new AbortController().signal);
    expect(new Uint8Array(urlRes.audio)).toEqual(new Uint8Array([1, 2, 3, 4]));
    const [endpoint, init] = fetchMock.mock.calls[0]!;
    expect(endpoint).toBe(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    );
    expect(init.headers.Authorization).toBe('Bearer sk-dash');
    expect(JSON.parse(init.body)).toEqual({
      model: 'qwen3-tts-flash',
      input: { text: '你好，世界。', voice: 'Cherry', language_type: 'Chinese' },
    });
    expect(fetchMock.mock.calls[1]![0]).toBe('https://oss.example.com/audio.wav');

    // 2. base64 output.audio.data flow
    const b64 = Buffer.from([5, 6, 7]).toString('base64');
    fetchMock.mockResolvedValueOnce(Response.json({ output: { audio: { data: b64 } } }));
    const dataRes = await provider.synthesize(
      req('ds1:Ethan', 'Hello!', 'en-US'),
      new AbortController().signal,
    );
    expect(new Uint8Array(dataRes.audio)).toEqual(new Uint8Array([5, 6, 7]));
    expect(JSON.parse(fetchMock.mock.calls[2]![1].body).input.language_type).toBe('English');
  });

  it('synthesizes CosyVoice over HTTP on non-Tauri runtimes', async () => {
    const cosy = makeService({
      baseUrl: 'https://ws1.cn-beijing.maas.aliyuncs.com',
      model: 'cosyvoice-v3-flash',
      instructions: '请用开心的语气表达。',
      responseFormat: 'wav',
    });
    const provider = new OpenAICompatibleSpeechProvider(
      () => [cosy],
      async () => true,
    );

    fetchMock
      .mockResolvedValueOnce(
        Response.json({ output: { audio: { url: 'https://oss.example.com/cosy.wav' } } }),
      )
      .mockResolvedValueOnce(new Response(new Uint8Array([9, 8, 7]), { status: 200 }));

    const result = await provider.synthesize(req('ds1:longanyang'), new AbortController().signal);
    expect(new Uint8Array(result.audio)).toEqual(new Uint8Array([9, 8, 7]));
    const [endpoint, init] = fetchMock.mock.calls[0]!;
    expect(endpoint).toBe(
      'https://ws1.cn-beijing.maas.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
    );
    expect(JSON.parse(init.body)).toEqual({
      model: 'cosyvoice-v3-flash',
      input: {
        text: '你好，世界。',
        voice: 'longanyang',
        format: 'wav',
        sample_rate: 22050,
        instruction: '请用开心的语气表达。',
      },
    });

    // Direct binary audio response
    fetchMock.mockResolvedValueOnce(
      new Response(new Uint8Array([10, 11]), {
        status: 200,
        headers: { 'Content-Type': 'audio/mpeg' },
      }),
    );
    const binRes = await provider.synthesize(req('ds1:longanyang'), new AbortController().signal);
    expect(new Uint8Array(binRes.audio)).toEqual(new Uint8Array([10, 11]));
  });

  it('synthesizes CosyVoice over Tauri WebSocket and classifies task-failed errors', async () => {
    process.env['NEXT_PUBLIC_APP_PLATFORM'] = 'tauri';
    const cosy = makeService({
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'cosyvoice-v3-flash',
    });
    expect(speechEndpoint(cosy)).toBe('wss://dashscope.aliyuncs.com/api-ws/v1/inference');

    const sent: string[] = [];
    let listener: ((msg: unknown) => void) | null = null;
    const disconnect = vi.fn().mockResolvedValue(undefined);
    wsConnectMock.mockResolvedValueOnce({
      addListener: (cb: (msg: unknown) => void) => {
        listener = cb;
        return () => {};
      },
      send: async (msg: string) => {
        sent.push(msg);
        const parsed = JSON.parse(msg);
        if (parsed.header.action === 'run-task') {
          queueMicrotask(() =>
            listener?.({
              type: 'Text',
              data: JSON.stringify({ header: { event: 'task-started' } }),
            }),
          );
        } else if (parsed.header.action === 'finish-task') {
          queueMicrotask(() => {
            listener?.({ type: 'Binary', data: new Uint8Array([1, 2]) });
            listener?.({ type: 'Binary', data: [3, 4] });
            listener?.({
              type: 'Text',
              data: JSON.stringify({ header: { event: 'task-finished' } }),
            });
          });
        }
      },
      disconnect,
    });

    const provider = new OpenAICompatibleSpeechProvider(
      () => [cosy],
      async () => true,
    );
    const res = await provider.synthesize(req('ds1:longanyang'), new AbortController().signal);
    expect(new Uint8Array(res.audio)).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(wsConnectMock).toHaveBeenCalledWith('wss://dashscope.aliyuncs.com/api-ws/v1/inference', {
      headers: { Authorization: 'Bearer sk-dash' },
    });
    expect(sent.map((s) => JSON.parse(s).header.action)).toEqual([
      'run-task',
      'continue-task',
      'finish-task',
    ]);
    expect(disconnect).toHaveBeenCalled();

    // Error classification on task-failed
    wsConnectMock.mockResolvedValueOnce({
      addListener: (cb: (msg: unknown) => void) => {
        listener = cb;
        return () => {};
      },
      send: async () => {
        queueMicrotask(() =>
          listener?.({
            type: 'Text',
            data: JSON.stringify({
              header: {
                event: 'task-failed',
                error_code: 'InvalidApiKey',
                error_message: 'bad key',
              },
            }),
          }),
        );
      },
      disconnect,
    });
    await expect(
      provider.synthesize(req('ds1:longanyang'), new AbortController().signal),
    ).rejects.toBeInstanceOf(SpeechSynthesisFatalError);
  });

  it('mixes CosyVoice and Qwen-TTS voices under one DashScope service via model overrides', async () => {
    const mixed = makeService({
      model: 'cosyvoice-v3-flash',
      voiceProfiles: [
        { voice: 'longanyang', label: '龙安洋' },
        { voice: 'Cherry', label: 'Cherry', model: 'qwen3-tts-flash' },
      ],
    });
    const provider = new OpenAICompatibleSpeechProvider(
      () => [mixed],
      async () => true,
    );

    expect(provider.cacheScope(req('ds1:longanyang'))).not.toBe(
      provider.cacheScope(req('ds1:Cherry')),
    );

    fetchMock
      .mockResolvedValueOnce(
        new Response(new Uint8Array([1]), { headers: { 'Content-Type': 'audio/mpeg' } }),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([2]), { headers: { 'Content-Type': 'audio/wav' } }),
      );

    await provider.synthesize(req('ds1:longanyang'), new AbortController().signal);
    await provider.synthesize(req('ds1:Cherry'), new AbortController().signal);
    expect(fetchMock.mock.calls[0]![0]).toBe(
      'https://dashscope.aliyuncs.com/api/v1/services/audio/tts/SpeechSynthesizer',
    );
    expect(fetchMock.mock.calls[1]![0]).toBe(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    );
  });
});
