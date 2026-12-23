// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';

const { fetchMock } = vi.hoisted(() => ({ fetchMock: vi.fn() }));
vi.mock('@/services/ai/utils/httpFetch', () => ({ getAIFetch: () => fetchMock }));

const store = vi.hoisted(() => ({
  updateService: vi.fn(),
  addService: vi.fn(),
  saveCustomTTSServices: vi.fn(),
}));
vi.mock('@/store/customTTSStore', () => ({
  useCustomTTSStore: { getState: () => store },
}));
vi.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => (s: string) => s,
}));
vi.mock('@/context/EnvContext', () => ({ useEnv: () => ({ envConfig: {} }) }));

import CustomTTSServiceEditor from '@/components/settings/CustomTTSServiceEditor';
import type { CustomTTSService } from '@/types/customTTS';

const service: CustomTTSService = {
  id: 's1',
  name: 'OpenAI',
  baseUrl: 'https://api.openai.com/v1',
  apiKey: 'sk-old',
  model: 'tts-1',
  addedAt: 1,
  updatedAt: 1,
};

beforeEach(() => {
  fetchMock.mockReset();
  store.updateService.mockReset();
  store.addService.mockReset();
  store.saveCustomTTSServices.mockReset();
});

afterEach(cleanup);

describe('CustomTTSServiceEditor', () => {
  it('saves a cleared API key as empty, so other devices drop it too', () => {
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: '' } });
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith('s1', expect.objectContaining({ apiKey: '' }));
  });

  it('saves MP3 and cleared voices explicitly, so other devices change too', () => {
    render(
      <CustomTTSServiceEditor
        service={{ ...service, responseFormat: 'wav', voices: 'Kore' }}
        onBack={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByLabelText('Format'), { target: { value: 'mp3' } });
    fireEvent.click(screen.getByLabelText('Remove voice'));
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({ responseFormat: 'mp3', voices: '' }),
    );
  });

  it('offers no format for MiMo, which always answers in MP3', () => {
    const mimo = { ...service, baseUrl: 'https://api.xiaomimimo.com', model: 'mimo-v2.5-tts' };
    render(<CustomTTSServiceEditor service={mimo} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Format')).toBeNull();
  });

  it('offers no format or instructions for Fish Audio, which takes neither', () => {
    const fish = { ...service, baseUrl: 'https://api.fish.audio/compat/v1', model: 's2.1-pro' };
    render(<CustomTTSServiceEditor service={fish} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Format')).toBeNull();
    expect(screen.queryByLabelText('Instructions')).toBeNull();
  });

  it('offers no format or instructions for ElevenLabs, which takes neither', () => {
    const eleven = {
      ...service,
      baseUrl: 'https://api.elevenlabs.io/v1',
      model: 'eleven_multilingual_v2',
    };
    render(<CustomTTSServiceEditor service={eleven} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Format')).toBeNull();
    expect(screen.queryByLabelText('Instructions')).toBeNull();
  });

  it('names the URL it tried when the test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.openai.com/v1/audio/speech',
    );
  });

  it('names the MiMo chat completions URL when its test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    const mimo = { ...service, baseUrl: 'https://api.xiaomimimo.com', model: 'mimo-v2.5-tts' };
    render(<CustomTTSServiceEditor service={mimo} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.xiaomimimo.com/v1/chat/completions',
    );
  });

  it('names the Fish Audio timestamped URL when its test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    const fish = { ...service, baseUrl: 'https://api.fish.audio/compat/v1', model: 's2.1-pro' };
    render(<CustomTTSServiceEditor service={fish} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.fish.audio/v1/tts/stream/with-timestamp',
    );
  });

  it('names the ElevenLabs timestamped URL when its test fails', async () => {
    fetchMock.mockImplementation(async () => new Response('Not found', { status: 404 }));
    const eleven = {
      ...service,
      baseUrl: 'https://api.elevenlabs.io/v1',
      model: 'eleven_multilingual_v2',
    };
    render(<CustomTTSServiceEditor service={eleven} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 404/)).textContent).toContain(
      'https://api.elevenlabs.io/v1/text-to-speech/{voice_id}/with-timestamps',
    );
  });

  it('adds multiple voices with aliases and per-voice model/instructions overrides', () => {
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Add Voice'));
    fireEvent.click(screen.getByText('Add Voice'));

    const idInputs = screen.getAllByLabelText('Voice ID');
    const nameInputs = screen.getAllByLabelText('Display Name');
    fireEvent.change(idInputs[0]!, { target: { value: 'alloy' } });
    fireEvent.change(nameInputs[0]!, { target: { value: 'Narrator' } });
    fireEvent.change(idInputs[1]!, { target: { value: 'nova' } });
    fireEvent.change(nameInputs[1]!, { target: { value: 'Dialogue' } });

    fireEvent.click(screen.getAllByLabelText('Voice options')[1]!);
    fireEvent.change(screen.getByLabelText('Voice language'), { target: { value: 'zh-CN' } });
    fireEvent.change(screen.getByLabelText('Model override'), {
      target: { value: 'gpt-4o-mini-tts' },
    });
    fireEvent.change(screen.getByLabelText('Instructions override'), {
      target: { value: 'Warm tone.' },
    });

    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        voices: 'alloy, nova',
        voiceProfiles: [
          { voice: 'alloy', label: 'Narrator' },
          {
            voice: 'nova',
            label: 'Dialogue',
            lang: 'zh-CN',
            model: 'gpt-4o-mini-tts',
            instructions: 'Warm tone.',
          },
        ],
      }),
    );
  });

  it('batch imports voices with id=alias, Chinese commas, and newlines', () => {
    render(<CustomTTSServiceEditor service={service} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Batch Import'));
    fireEvent.change(screen.getByRole('textbox', { name: 'Batch Import' }), {
      target: { value: 'v1=中文男声，v2=English Female\nv3' },
    });
    fireEvent.click(screen.getByText('Import'));
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        voices: 'v1, v2, v3',
        voiceProfiles: [
          { voice: 'v1', label: '中文男声' },
          { voice: 'v2', label: 'English Female' },
          { voice: 'v3' },
        ],
      }),
    );
  });

  it('fetches SiliconFlow voices and imports selected entries', async () => {
    fetchMock.mockImplementation(async (url: string) => {
      if (url === 'https://api.siliconflow.cn/v1/audio/voice/list') {
        return Response.json({
          results: [
            {
              model: 'fishaudio/fish-speech-1.4',
              customName: 'Custom Clone',
              uri: 'speech:custom:1:2',
            },
          ],
        });
      }
      return new Response('Not found', { status: 404 });
    });
    const sf: CustomTTSService = {
      ...service,
      baseUrl: 'https://api.siliconflow.cn/v1',
      model: 'FunAudioLLM/CosyVoice2-0.5B',
    };
    render(<CustomTTSServiceEditor service={sf} onBack={vi.fn()} />);
    fireEvent.click(screen.getByText('Fetch Voices'));
    expect(await screen.findByText('Custom Clone')).toBeTruthy();
    fireEvent.click(screen.getByText('Import Selected'));
    fireEvent.click(screen.getByText('Save'));
    expect(store.updateService).toHaveBeenCalledWith(
      's1',
      expect.objectContaining({
        voiceProfiles: expect.arrayContaining([
          {
            voice: 'speech:custom:1:2',
            label: 'Custom Clone',
            model: 'fishaudio/fish-speech-1.4',
          },
          expect.objectContaining({ voice: 'FunAudioLLM/CosyVoice2-0.5B:alex' }),
        ]),
      }),
    );
  });

  it('previews a single voice using its own model override', async () => {
    const playSpy = vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockResolvedValue();
    vi.stubGlobal('URL', {
      ...URL,
      createObjectURL: vi.fn(() => 'blob:mock'),
      revokeObjectURL: vi.fn(),
    });
    fetchMock.mockResolvedValue(new Response(new Uint8Array([1, 2, 3]), { status: 200 }));

    render(
      <CustomTTSServiceEditor
        service={{
          ...service,
          voiceProfiles: [
            { voice: 'alloy', label: 'Default' },
            { voice: 'zh-v1', label: '中文', lang: 'zh-CN', model: 'gpt-4o-mini-tts' },
          ],
        }}
        onBack={vi.fn()}
      />,
    );

    const previewButtons = screen.getAllByLabelText('Test voice');
    fireEvent.click(previewButtons[1]!);
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [, init] = fetchMock.mock.calls[0]!;
    expect(JSON.parse(init.body)).toMatchObject({
      model: 'gpt-4o-mini-tts',
      voice: 'zh-v1',
    });

    playSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it('hides Format for Qwen-TTS, keeps it for CosyVoice, and fetches DashScope presets', async () => {
    const qwen: CustomTTSService = {
      ...service,
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'qwen3-tts-flash',
    };
    const { unmount } = render(<CustomTTSServiceEditor service={qwen} onBack={vi.fn()} />);
    expect(screen.queryByLabelText('Format')).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response('Bad request', { status: 400 }));
    fireEvent.click(screen.getByText('Test'));
    expect((await screen.findByText(/HTTP 400/)).textContent).toContain(
      'https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation',
    );
    unmount();

    const cosy: CustomTTSService = {
      ...service,
      baseUrl: 'https://dashscope.aliyuncs.com',
      model: 'cosyvoice-v3-flash',
    };
    render(<CustomTTSServiceEditor service={cosy} onBack={vi.fn()} />);
    expect(screen.getByLabelText('Format')).toBeTruthy();
    expect(screen.getByLabelText('Instructions')).toBeTruthy();
    fireEvent.click(screen.getByText('Fetch Voices'));
    expect(await screen.findByText('龙安洋 · 阳光青年男')).toBeTruthy();
  });
});
