/**
 * [layer: shell-linux] 多设备分类模型库（6 大类：LLM / 语音[ASR+TTS] / 图像生成 / 视频生成 / 向量 / 重排）。
 *
 * 设计要点（对齐 2026-12-03 24 题问答 Q3-1 ~ Q3-6、Q4-3）：
 * - 每台设备维护独立模型库（`<WHALE_HOME>/model-library.json`），API Key 加密存本机 CredentialVault，永不明文落盘；
 * - 支持云端供应商、本地模型服务（Ollama / LM Studio / llama.cpp / vLLM）与本地云端账号池（CLIProxyAPI 8317 / NewAPI / OneAPI / LiteLLM）；
 * - 提供一键探测本机服务、拉取 `/v1/models` 自动分类、各类型连通性测试；
 * - 为向量（Embedding）与重排（Rerank）内置国内加速优先（HF-Mirror / ModelScope + HuggingFace）的轻量本地模型下载清单与流式下载器；
 * - 支持跨设备双向同步（合并/全量覆盖、按渠道勾选、含/不含 Key、127.0.0.1 本地端点检测与局域网地址替换）；
 * - 支持旧机器人配置一键归集与向后兼容写回（保留旧 `api/asr/tts/imageGen/memory` 字段，不破坏 Android 端）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MODEL_CATEGORIES = Object.freeze([
  { id: 'llm', label: '大语言模型 (LLM)', shortLabel: 'LLM', icon: '🧠', desc: '对话、思考推理、多模态视觉与工具调用' },
  { id: 'audio', label: '语音模型 (ASR / TTS)', shortLabel: '语音', icon: '🎙️', desc: '语音转文字 (ASR) 与语音合成 (TTS)' },
  { id: 'image', label: '图像生成', shortLabel: '图像生成', icon: '🎨', desc: '文生图、配图与表情创作' },
  { id: 'video', label: '视频生成', shortLabel: '视频生成', icon: '🎬', desc: '文生视频 / 图生视频异步生成' },
  { id: 'embedding', label: '向量模型 (Embedding)', shortLabel: '向量', icon: '🧭', desc: '记忆与知识库语义检索向量化（支持本地轻量模型）' },
  { id: 'rerank', label: '重排模型 (Rerank)', shortLabel: '重排', icon: '⚖️', desc: '多路召回结果精排打分（支持本地轻量模型）' }
]);

export const CHANNEL_KINDS = Object.freeze([
  { id: 'cloud', label: '云端 API 供应商' },
  { id: 'local', label: '本机模型服务' },
  { id: 'local-pool', label: '本地云端账号池 / 聚合代理' }
]);

export const PROVIDER_PRESETS = Object.freeze([
  // 云端 LLM / 多模态
  { id: 'deepseek', name: 'DeepSeek', kind: 'cloud', protocol: 'openai', baseUrl: 'https://api.deepseek.com/v1', categories: ['llm'], sampleModels: [{ id: 'deepseek-chat', category: 'llm', tags: ['tools'] }, { id: 'deepseek-reasoner', category: 'llm', tags: ['reasoning'] }] },
  { id: 'siliconflow', name: '硅基流动 SiliconFlow', kind: 'cloud', protocol: 'openai', baseUrl: 'https://api.siliconflow.cn/v1', categories: ['llm', 'image', 'video', 'embedding', 'rerank', 'audio'], sampleModels: [{ id: 'Qwen/Qwen2.5-72B-Instruct', category: 'llm', tags: ['tools'] }, { id: 'BAAI/bge-m3', category: 'embedding' }, { id: 'BAAI/bge-reranker-v2-m3', category: 'rerank' }, { id: 'Kwai-Kolors/Kolors', category: 'image' }, { id: 'FunAudioLLM/CosyVoice2-0.5B', category: 'audio', subtype: 'tts' }, { id: 'FunAudioLLM/SenseVoiceSmall', category: 'audio', subtype: 'asr' }] },
  { id: 'dashscope', name: '阿里百炼 DashScope', kind: 'cloud', protocol: 'openai', baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', categories: ['llm', 'audio', 'image', 'video', 'embedding', 'rerank'], sampleModels: [{ id: 'qwen-plus', category: 'llm', tags: ['tools'] }, { id: 'qwen-vl-max', category: 'llm', tags: ['vision'] }, { id: 'text-embedding-v3', category: 'embedding' }, { id: 'wanx2.1-t2v-turbo', category: 'video', adapter: 'dashscope' }, { id: 'wanx2.1-t2i-turbo', category: 'image' }] },
  { id: 'volcengine', name: '火山方舟 / 即梦', kind: 'cloud', protocol: 'openai', baseUrl: 'https://ark.cn-beijing.volces.com/api/v3', categories: ['llm', 'image', 'video', 'embedding'], sampleModels: [{ id: 'doubao-1-5-pro-32k-250115', category: 'llm', tags: ['tools'] }, { id: 'doubao-seedance-1-0-lite-t2v-250428', category: 'video', adapter: 'volcengine' }, { id: 'doubao-seedream-3-0-t2i-250415', category: 'image' }] },
  { id: 'zhipu', name: '智谱 BigModel', kind: 'cloud', protocol: 'openai', baseUrl: 'https://open.bigmodel.cn/api/paas/v4', categories: ['llm', 'image', 'video', 'embedding'], sampleModels: [{ id: 'glm-4-plus', category: 'llm', tags: ['tools'] }, { id: 'cogview-4', category: 'image' }, { id: 'cogvideox-2', category: 'video', adapter: 'openai' }, { id: 'embedding-3', category: 'embedding' }] },
  { id: 'kimi', name: '月之暗面 Kimi', kind: 'cloud', protocol: 'openai', baseUrl: 'https://api.moonshot.cn/v1', categories: ['llm'], sampleModels: [{ id: 'moonshot-v1-8k', category: 'llm', tags: ['tools'] }] },
  { id: 'kling', name: '可灵 Kling AI', kind: 'cloud', protocol: 'kling', baseUrl: 'https://api.klingai.com', categories: ['video', 'image'], sampleModels: [{ id: 'kling-v1-6', category: 'video', adapter: 'kling' }] },
  { id: 'openai', name: 'OpenAI', kind: 'cloud', protocol: 'openai', baseUrl: 'https://api.openai.com/v1', categories: ['llm', 'audio', 'image', 'video', 'embedding'], sampleModels: [{ id: 'gpt-4o-mini', category: 'llm', tags: ['vision', 'tools'] }, { id: 'gpt-image-1', category: 'image' }, { id: 'whisper-1', category: 'audio', subtype: 'asr' }, { id: 'gpt-4o-mini-tts', category: 'audio', subtype: 'tts' }, { id: 'text-embedding-3-small', category: 'embedding' }] },
  { id: 'gemini', name: 'Google Gemini / Veo', kind: 'cloud', protocol: 'openai', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', categories: ['llm', 'image', 'video', 'embedding'], sampleModels: [{ id: 'gemini-2.5-flash', category: 'llm', tags: ['vision', 'reasoning', 'tools'] }, { id: 'veo-2.0-generate-001', category: 'video', adapter: 'veo' }] },
  { id: 'openrouter', name: 'OpenRouter', kind: 'cloud', protocol: 'openai', baseUrl: 'https://openrouter.ai/api/v1', categories: ['llm', 'embedding'], sampleModels: [{ id: 'anthropic/claude-sonnet-4', category: 'llm', tags: ['vision', 'reasoning', 'tools'] }] },
  { id: 'edge-tts', name: 'Edge-TTS（微软免费免 Key 语音）', kind: 'cloud', protocol: 'edge-tts', baseUrl: '', categories: ['audio'], sampleModels: [{ id: 'zh-CN-XiaoxiaoNeural', category: 'audio', subtype: 'tts' }, { id: 'zh-CN-YunxiNeural', category: 'audio', subtype: 'tts' }, { id: 'zh-CN-XiaoyiNeural', category: 'audio', subtype: 'tts' }] },
  // 本地模型与本地云端账号池
  { id: 'cliproxyapi', name: 'CLIProxyAPI / EasyCLIProxyAPI（本地云端账号池）', kind: 'local-pool', protocol: 'openai', baseUrl: 'http://127.0.0.1:8317/v1', categories: ['llm', 'image', 'video', 'embedding', 'audio'], sampleModels: [] },
  { id: 'newapi', name: 'NewAPI / OneAPI（本地聚合池）', kind: 'local-pool', protocol: 'openai', baseUrl: 'http://127.0.0.1:3000/v1', categories: ['llm', 'audio', 'image', 'video', 'embedding', 'rerank'], sampleModels: [] },
  { id: 'ollama', name: 'Ollama（本机模型服务）', kind: 'local', protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', categories: ['llm', 'embedding', 'rerank'], sampleModels: [] },
  { id: 'lmstudio', name: 'LM Studio（本机模型服务）', kind: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:1234/v1', categories: ['llm', 'embedding'], sampleModels: [] },
  { id: 'llamacpp', name: 'llama.cpp Server（本机服务）', kind: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:8080/v1', categories: ['llm', 'embedding', 'rerank'], sampleModels: [] },
  { id: 'vllm', name: 'vLLM（本机/内网推理服务）', kind: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', categories: ['llm', 'embedding', 'rerank'], sampleModels: [] }
]);

/** 本地轻量向量 & 重排模型下载源清单（国内加速源优先：HF-Mirror / ModelScope + HuggingFace 官方）。 */
export const LOCAL_LIGHTWEIGHT_MODELS = Object.freeze([
  {
    id: 'bge-small-zh-v1.5-onnx-int8',
    name: 'BGE-Small-ZH v1.5 (ONNX INT8)',
    category: 'embedding',
    runtime: 'onnx',
    dim: 512,
    sizeMB: 24,
    lang: '中文优化',
    recommended: true,
    ollamaModel: 'quentinz/bge-small-zh-v1.5',
    desc: '超轻量中文语义向量模型，内存占用 < 80MB，适合笔记本与普通主机常驻。',
    files: [
      { rel: 'onnx/model_quantized.onnx', hfRepo: 'Xenova/bge-small-zh-v1.5', hfPath: 'onnx/model_quantized.onnx', msRepo: 'BAAI/bge-small-zh-v1.5', msPath: 'onnx/model.onnx' },
      { rel: 'tokenizer.json', hfRepo: 'Xenova/bge-small-zh-v1.5', hfPath: 'tokenizer.json', msRepo: 'BAAI/bge-small-zh-v1.5', msPath: 'tokenizer.json' },
      { rel: 'tokenizer_config.json', hfRepo: 'Xenova/bge-small-zh-v1.5', hfPath: 'tokenizer_config.json', msRepo: 'BAAI/bge-small-zh-v1.5', msPath: 'tokenizer_config.json' },
      { rel: 'config.json', hfRepo: 'Xenova/bge-small-zh-v1.5', hfPath: 'config.json', msRepo: 'BAAI/bge-small-zh-v1.5', msPath: 'config.json' }
    ]
  },
  {
    id: 'bge-base-zh-v1.5-onnx-int8',
    name: 'BGE-Base-ZH v1.5 (ONNX INT8)',
    category: 'embedding',
    runtime: 'onnx',
    dim: 768,
    sizeMB: 98,
    lang: '中文均衡',
    recommended: false,
    ollamaModel: 'quentinz/bge-base-zh-v1.5',
    desc: '中文精度更高的均衡版向量模型，适合中大型知识库与长期记忆检索。',
    files: [
      { rel: 'onnx/model_quantized.onnx', hfRepo: 'Xenova/bge-base-zh-v1.5', hfPath: 'onnx/model_quantized.onnx', msRepo: 'BAAI/bge-base-zh-v1.5', msPath: 'onnx/model.onnx' },
      { rel: 'tokenizer.json', hfRepo: 'Xenova/bge-base-zh-v1.5', hfPath: 'tokenizer.json', msRepo: 'BAAI/bge-base-zh-v1.5', msPath: 'tokenizer.json' },
      { rel: 'tokenizer_config.json', hfRepo: 'Xenova/bge-base-zh-v1.5', hfPath: 'tokenizer_config.json', msRepo: 'BAAI/bge-base-zh-v1.5', msPath: 'tokenizer_config.json' },
      { rel: 'config.json', hfRepo: 'Xenova/bge-base-zh-v1.5', hfPath: 'config.json', msRepo: 'BAAI/bge-base-zh-v1.5', msPath: 'config.json' }
    ]
  },
  {
    id: 'bge-m3-onnx-int8',
    name: 'BGE-M3 (多语 ONNX INT8)',
    category: 'embedding',
    runtime: 'onnx',
    dim: 1024,
    sizeMB: 560,
    lang: '中英多语 · 长文本',
    recommended: false,
    ollamaModel: 'bge-m3',
    desc: '支持 8192 Token 长上下文与 100+ 语种的高精度向量模型（也可通过本机 Ollama 拉取）。',
    files: [
      { rel: 'onnx/model_quantized.onnx', hfRepo: 'Xenova/bge-m3', hfPath: 'onnx/model_quantized.onnx', msRepo: 'BAAI/bge-m3', msPath: 'onnx/model.onnx' },
      { rel: 'tokenizer.json', hfRepo: 'Xenova/bge-m3', hfPath: 'tokenizer.json', msRepo: 'BAAI/bge-m3', msPath: 'tokenizer.json' },
      { rel: 'tokenizer_config.json', hfRepo: 'Xenova/bge-m3', hfPath: 'tokenizer_config.json', msRepo: 'BAAI/bge-m3', msPath: 'tokenizer_config.json' },
      { rel: 'config.json', hfRepo: 'Xenova/bge-m3', hfPath: 'config.json', msRepo: 'BAAI/bge-m3', msPath: 'config.json' }
    ]
  },
  {
    id: 'bge-reranker-base-onnx-int8',
    name: 'BGE-Reranker-Base (ONNX INT8)',
    category: 'rerank',
    runtime: 'onnx',
    dim: 0,
    sizeMB: 112,
    lang: '中英双语精排',
    recommended: true,
    ollamaModel: 'dengcao/bge-reranker-base',
    desc: '轻量跨编码器重排模型，显著提升知识库与记忆召回 Top-K 精准度。',
    files: [
      { rel: 'onnx/model_quantized.onnx', hfRepo: 'Xenova/bge-reranker-base', hfPath: 'onnx/model_quantized.onnx', msRepo: 'BAAI/bge-reranker-base', msPath: 'onnx/model.onnx' },
      { rel: 'tokenizer.json', hfRepo: 'Xenova/bge-reranker-base', hfPath: 'tokenizer.json', msRepo: 'BAAI/bge-reranker-base', msPath: 'tokenizer.json' },
      { rel: 'tokenizer_config.json', hfRepo: 'Xenova/bge-reranker-base', hfPath: 'tokenizer_config.json', msRepo: 'BAAI/bge-reranker-base', msPath: 'tokenizer_config.json' },
      { rel: 'config.json', hfRepo: 'Xenova/bge-reranker-base', hfPath: 'config.json', msRepo: 'BAAI/bge-reranker-base', msPath: 'config.json' }
    ]
  },
  {
    id: 'bge-reranker-v2-m3-onnx-int8',
    name: 'BGE-Reranker-v2-M3 (多语 ONNX INT8)',
    category: 'rerank',
    runtime: 'onnx',
    dim: 0,
    sizeMB: 565,
    lang: '中英多语高精排',
    recommended: false,
    ollamaModel: 'dengcao/bge-reranker-v2-m3',
    desc: '旗舰级多语重排模型量化版，适合高要求 RAG 与多轮长记忆精排。',
    files: [
      { rel: 'onnx/model_quantized.onnx', hfRepo: 'onnx-community/bge-reranker-v2-m3-ONNX', hfPath: 'onnx/model_quantized.onnx', msRepo: 'BAAI/bge-reranker-v2-m3', msPath: 'onnx/model.onnx' },
      { rel: 'tokenizer.json', hfRepo: 'onnx-community/bge-reranker-v2-m3-ONNX', hfPath: 'tokenizer.json', msRepo: 'BAAI/bge-reranker-v2-m3', msPath: 'tokenizer.json' },
      { rel: 'tokenizer_config.json', hfRepo: 'onnx-community/bge-reranker-v2-m3-ONNX', hfPath: 'tokenizer_config.json', msRepo: 'BAAI/bge-reranker-v2-m3', msPath: 'tokenizer_config.json' },
      { rel: 'config.json', hfRepo: 'onnx-community/bge-reranker-v2-m3-ONNX', hfPath: 'config.json', msRepo: 'BAAI/bge-reranker-v2-m3', msPath: 'config.json' }
    ]
  },
  // 开源免费语音转写 (STT)：whisper.cpp + sherpa-onnx (SenseVoiceSmall)
  {
    id: 'whisper-cpp-tiny',
    name: 'Whisper.cpp Tiny (GGML 多语 STT)',
    category: 'audio',
    subtype: 'asr',
    runtime: 'whisper.cpp',
    dim: 0,
    sizeMB: 75,
    lang: '超轻量 STT',
    recommended: false,
    ollamaModel: '',
    desc: '极速轻量本地离线语音转写模型，适合低配主机或手机端离线转写。',
    files: [
      { rel: 'ggml-tiny.bin', hfRepo: 'ggerganov/whisper.cpp', hfPath: 'ggml-tiny.bin', msRepo: 'AI-ModelScope/whisper.cpp', msPath: 'ggml-tiny.bin' }
    ]
  },
  {
    id: 'whisper-cpp-base',
    name: 'Whisper.cpp Base (GGML 多语 STT)',
    category: 'audio',
    subtype: 'asr',
    runtime: 'whisper.cpp',
    dim: 0,
    sizeMB: 142,
    lang: '轻量 STT',
    recommended: true,
    ollamaModel: '',
    desc: '均衡入门级离线 Whisper 模型，下载后自动绑定 asr.provider=local。',
    files: [
      { rel: 'ggml-base.bin', hfRepo: 'ggerganov/whisper.cpp', hfPath: 'ggml-base.bin', msRepo: 'AI-ModelScope/whisper.cpp', msPath: 'ggml-base.bin' }
    ]
  },
  {
    id: 'whisper-cpp-small',
    name: 'Whisper.cpp Small (GGML 中文增强 STT)',
    category: 'audio',
    subtype: 'asr',
    runtime: 'whisper.cpp',
    dim: 0,
    sizeMB: 466,
    lang: '高准 STT',
    recommended: false,
    ollamaModel: '',
    desc: '中文识别准确率显著提升的本地离线 Whisper 模型。',
    files: [
      { rel: 'ggml-small.bin', hfRepo: 'ggerganov/whisper.cpp', hfPath: 'ggml-small.bin', msRepo: 'AI-ModelScope/whisper.cpp', msPath: 'ggml-small.bin' }
    ]
  },
  {
    id: 'whisper-cpp-large-v3-turbo-q5',
    name: 'Whisper.cpp Large-v3-Turbo Q5 (GGML)',
    category: 'audio',
    subtype: 'asr',
    runtime: 'whisper.cpp',
    dim: 0,
    sizeMB: 574,
    heavyWarning: true,
    lang: '旗舰 STT',
    recommended: false,
    ollamaModel: '',
    desc: 'Whisper v3 Turbo 量化旗舰版（>500MB，推荐 PC/高内存设备）。',
    files: [
      { rel: 'ggml-large-v3-turbo-q5_0.bin', hfRepo: 'ggerganov/whisper.cpp', hfPath: 'ggml-large-v3-turbo-q5_0.bin', msRepo: 'AI-ModelScope/whisper.cpp', msPath: 'ggml-large-v3-turbo-q5_0.bin' }
    ]
  },
  {
    id: 'sherpa-onnx-sensevoice-small-int8',
    name: 'Sherpa-ONNX SenseVoiceSmall (INT8 STT)',
    category: 'audio',
    subtype: 'asr',
    runtime: 'sherpa-onnx',
    dim: 0,
    sizeMB: 228,
    lang: '中英日韩粤',
    recommended: true,
    ollamaModel: '',
    desc: '阿里达摩院开源 SenseVoiceSmall 量化版，中文精度极高且 ARM64 手机与 PC 均轻量离线可跑。',
    files: [
      { rel: 'model.int8.onnx', hfRepo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17', hfPath: 'model.int8.onnx', msRepo: 'iic/SenseVoiceSmall', msPath: 'model.int8.onnx' },
      { rel: 'tokens.txt', hfRepo: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17', hfPath: 'tokens.txt', msRepo: 'iic/SenseVoiceSmall', msPath: 'tokens.txt' }
    ]
  },
  // 开源免费语音输出 (TTS)：edge-tts + sherpa-onnx + kokoro-onnx
  {
    id: 'edge-tts-free',
    name: 'Edge-TTS（微软免费神经网络语音）',
    category: 'audio',
    subtype: 'tts',
    runtime: 'edge-tts',
    dim: 0,
    sizeMB: 0,
    lang: '免 Key 零占用',
    recommended: true,
    ollamaModel: '',
    desc: '免 API Key、零本地存储与算力占用，内置晓晓/云希/晓伊等多款自然中文音色，手机与 PC 均推荐首选。',
    files: []
  },
  {
    id: 'sherpa-onnx-vits-zh-fanchen',
    name: 'Sherpa-ONNX VITS 中文离线语音 (TTS)',
    category: 'audio',
    subtype: 'tts',
    runtime: 'sherpa-onnx',
    dim: 0,
    sizeMB: 78,
    lang: '离线中文 TTS',
    recommended: false,
    ollamaModel: '',
    desc: '轻量开源离线中文语音合成（ONNX），手机 ARM64 与 PC 无网可跑。',
    files: [
      { rel: 'vits-zh-hf-fanchen-C.onnx', hfRepo: 'csukuangfj/vits-zh-hf-fanchen-C', hfPath: 'vits-zh-hf-fanchen-C.onnx', msRepo: '', msPath: '' },
      { rel: 'tokens.txt', hfRepo: 'csukuangfj/vits-zh-hf-fanchen-C', hfPath: 'tokens.txt', msRepo: '', msPath: '' },
      { rel: 'lexicon.txt', hfRepo: 'csukuangfj/vits-zh-hf-fanchen-C', hfPath: 'lexicon.txt', msRepo: '', msPath: '' }
    ]
  },
  {
    id: 'kokoro-onnx-v1-int8',
    name: 'Kokoro-ONNX v1.0 (INT8 多语 TTS)',
    category: 'audio',
    subtype: 'tts',
    runtime: 'kokoro-onnx',
    dim: 0,
    sizeMB: 92,
    lang: '自然拟人 TTS',
    recommended: false,
    ollamaModel: '',
    desc: '高自然度开源轻量 TTS（82M 参数 INT8 量化），支持中英文离线合成。',
    files: [
      { rel: 'kokoro-v1.0.int8.onnx', hfRepo: 'onnx-community/Kokoro-82M-v1.0-ONNX', hfPath: 'onnx/model_quantized.onnx', msRepo: '', msPath: '' },
      { rel: 'voices-v1.0.bin', hfRepo: 'onnx-community/Kokoro-82M-v1.0-ONNX', hfPath: 'voices/zf_xiaoxiao.bin', msRepo: '', msPath: '' }
    ]
  }
]);

export const LOCAL_PROBE_TARGETS = Object.freeze([
  { id: 'cliproxyapi', name: 'CLIProxyAPI / EasyCLIProxyAPI', kind: 'local-pool', protocol: 'openai', baseUrl: 'http://127.0.0.1:8317/v1', probeUrl: 'http://127.0.0.1:8317/v1/models', port: 8317 },
  { id: 'ollama', name: 'Ollama 本机服务', kind: 'local', protocol: 'ollama', baseUrl: 'http://127.0.0.1:11434/v1', probeUrl: 'http://127.0.0.1:11434/api/tags', port: 11434 },
  { id: 'lmstudio', name: 'LM Studio 本机服务', kind: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:1234/v1', probeUrl: 'http://127.0.0.1:1234/v1/models', port: 1234 },
  { id: 'newapi', name: 'NewAPI / OneAPI 本地池', kind: 'local-pool', protocol: 'openai', baseUrl: 'http://127.0.0.1:3000/v1', probeUrl: 'http://127.0.0.1:3000/v1/models', port: 3000 },
  { id: 'litellm', name: 'LiteLLM 本地代理池', kind: 'local-pool', protocol: 'openai', baseUrl: 'http://127.0.0.1:4000/v1', probeUrl: 'http://127.0.0.1:4000/v1/models', port: 4000 },
  { id: 'vllm', name: 'vLLM 本机服务', kind: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:8000/v1', probeUrl: 'http://127.0.0.1:8000/v1/models', port: 8000 },
  { id: 'llamacpp', name: 'llama.cpp 本机服务', kind: 'local', protocol: 'openai', baseUrl: 'http://127.0.0.1:8080/v1', probeUrl: 'http://127.0.0.1:8080/v1/models', port: 8080 }
]);

/** 根据模型 ID 自动推断所属 6 大类与能力标签。 */
export function classifyModelId(rawId, hintCategory = '') {
  const id = String(rawId || '').trim();
  const low = id.toLowerCase();
  if (hintCategory && MODEL_CATEGORIES.some((c) => c.id === hintCategory)) {
    return { id, name: id, category: hintCategory, subtype: hintCategory === 'audio' ? inferAudioSubtype(low) : '', tags: inferLlmTags(low, hintCategory) };
  }
  if (/rerank|bge-reranker|bce-reranker|gte-rerank|jina-reranker/i.test(low)) {
    return { id, name: id, category: 'rerank', subtype: '', tags: [] };
  }
  if (/embed|bge-(small|base|large|m3)|m3e-|gte-(small|base|large|qwen)|nomic-embed|text-embedding|snowflake-arctic-embed/i.test(low)) {
    return { id, name: id, category: 'embedding', subtype: '', tags: [] };
  }
  if (/sora|veo|kling|seedance|wanx?2|wan2|runway|luma|cogvideo|t2v|i2v|video-gen|hailuo|minimax-video|vidu|pixverse/i.test(low)) {
    return { id, name: id, category: 'video', subtype: '', tags: [] };
  }
  if (/dall-e|gpt-image|flux|sdxl|stable-diffusion|imagen|kolors|cogview|seedream|wanx.*t2i|t2i|midjourney|ideogram|recraft|qwen-image/i.test(low)) {
    return { id, name: id, category: 'image', subtype: '', tags: [] };
  }
  if (/whisper|paraformer|sensevoice|funasr|asr|transcribe|stt/i.test(low)) {
    return { id, name: id, category: 'audio', subtype: 'asr', tags: [] };
  }
  if (/(^|[-_/])tts([-_/]|$)|cosyvoice|fish-speech|kokoro|eleven|speech-|f5-tts|chattts|sambert|edge-tts|minimax-tts/i.test(low)) {
    return { id, name: id, category: 'audio', subtype: 'tts', tags: [] };
  }
  return { id, name: id, category: 'llm', subtype: '', tags: inferLlmTags(low, 'llm') };
}

function inferAudioSubtype(low) {
  if (/whisper|paraformer|sensevoice|asr|stt|transcribe/i.test(low)) return 'asr';
  return 'tts';
}

function inferLlmTags(low, category) {
  if (category !== 'llm') return [];
  const tags = [];
  if (/vision|-vl|gpt-4o|gpt-4\.1|gpt-5|gemini|claude-3|claude-4|claude-sonnet|claude-opus|qvq|glm-4v|kimi-vl|pixtral|llava/i.test(low)) {
    tags.push('vision');
  }
  if (/reasoner|thinking|-r1\b|o1\b|o3\b|o4\b|qwq|qvq|gemini-2\.5|claude-3\.7|claude-4|opus/i.test(low)) {
    tags.push('reasoning');
  }
  if (/gpt-|claude|gemini|deepseek|qwen|glm-4|moonshot|kimi|doubao|llama-3|mistral/i.test(low)) {
    tags.push('tools');
  }
  return tags;
}

export function isLoopbackUrl(rawUrl) {
  try {
    const h = new URL(String(rawUrl || '').trim()).hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || h === '0.0.0.0';
  } catch {
    return false;
  }
}

export function rewriteLoopbackHost(rawUrl, targetHost) {
  const host = String(targetHost || '').trim();
  if (!host || !isLoopbackUrl(rawUrl)) return rawUrl;
  try {
    const u = new URL(String(rawUrl).trim());
    u.hostname = host;
    return u.toString().replace(/\/+$/, '');
  } catch {
    return rawUrl;
  }
}

export function buildMirrorDownloadUrl(fileSpec, mirror = 'hf-mirror', customMirror = '') {
  if (mirror === 'modelscope' && fileSpec.msRepo && fileSpec.msPath) {
    return `https://modelscope.cn/models/${fileSpec.msRepo}/resolve/master/${fileSpec.msPath}`;
  }
  const base = mirror === 'huggingface'
    ? 'https://huggingface.co'
    : (mirror === 'custom' && customMirror ? customMirror.replace(/\/+$/, '') : 'https://hf-mirror.com');
  return `${base}/${fileSpec.hfRepo}/resolve/main/${fileSpec.hfPath}`;
}

function normalizeBaseUrl(raw) {
  return String(raw || '').trim().replace(/\/+$/, '');
}

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

export class ModelLibraryStore {
  constructor({ whaleHome, vault, fetchImpl = globalThis.fetch }) {
    this.whaleHome = path.resolve(whaleHome);
    this.vault = vault;
    this.fetch = fetchImpl;
    this.storePath = path.join(this.whaleHome, 'model-library.json');
    this.modelsDir = path.join(this.whaleHome, 'models');
    this.downloads = new Map(); // modelId -> { id, status, bytesDone, bytesTotal, mirror, error, startedAt, finishedAt }
    fs.mkdirSync(this.modelsDir, { recursive: true });
  }

  _keySlot(channelId) {
    return `model-lib:key:${channelId}`;
  }

  _loadRaw() {
    const doc = readJsonSafe(this.storePath, null);
    if (doc && typeof doc === 'object' && Array.isArray(doc.channels)) {
      return {
        schemaVersion: 1,
        revision: Number(doc.revision || 1),
        updatedAt: Number(doc.updatedAt || Date.now()),
        mirrorPreference: doc.mirrorPreference || 'hf-mirror',
        customMirror: doc.customMirror || '',
        channels: doc.channels,
        localModels: Array.isArray(doc.localModels) ? doc.localModels : []
      };
    }
    return {
      schemaVersion: 1,
      revision: 1,
      updatedAt: Date.now(),
      mirrorPreference: 'hf-mirror',
      customMirror: '',
      channels: [],
      localModels: []
    };
  }

  _saveRaw(doc) {
    const next = {
      schemaVersion: 1,
      revision: Number(doc.revision || 0) + 1,
      updatedAt: Date.now(),
      mirrorPreference: doc.mirrorPreference || 'hf-mirror',
      customMirror: doc.customMirror || '',
      channels: Array.isArray(doc.channels) ? doc.channels : [],
      localModels: Array.isArray(doc.localModels) ? doc.localModels : []
    };
    writeJsonAtomic(this.storePath, next);
    return next;
  }

  getChannelSecret(channelId) {
    if (!this.vault || !channelId) return '';
    const v = this.vault.get(this._keySlot(channelId));
    return typeof v === 'string' ? v.trim() : String(v?.apiKey || '').trim();
  }

  setChannelSecret(channelId, apiKey) {
    if (!this.vault || !channelId) return;
    const clean = String(apiKey ?? '').trim();
    if (clean === '******') return; // 掩码代表不修改
    if (clean) this.vault.set(this._keySlot(channelId), { apiKey: clean });
    else this.vault.delete(this._keySlot(channelId));
  }

  /** 返回对外脱敏视图（永远不回显明文 apiKey，仅给 hasKey 标记）。 */
  getLibrary({ includeSecrets = false } = {}) {
    const raw = this._loadRaw();
    const channels = raw.channels.map((ch) => {
      const secret = this.getChannelSecret(ch.id);
      const copy = {
        ...ch,
        hasKey: Boolean(secret),
        isLoopback: isLoopbackUrl(ch.baseUrl),
        models: Array.isArray(ch.models) ? ch.models : []
      };
      delete copy.apiKey;
      if (includeSecrets && secret) copy.apiKey = secret;
      return copy;
    });
    const localCatalog = this.getLocalCatalog();
    return {
      ...raw,
      channels,
      localCatalog,
      categories: MODEL_CATEGORIES,
      presets: PROVIDER_PRESETS
    };
  }

  upsertChannel(input = {}) {
    const doc = this._loadRaw();
    const id = String(input.id || `ch-${crypto.randomBytes(4).toString('hex')}`).trim();
    const existingIdx = doc.channels.findIndex((c) => c.id === id);
    const prev = existingIdx >= 0 ? doc.channels[existingIdx] : {};

    const normalizedModels = (Array.isArray(input.models) ? input.models : (prev.models || []))
      .map((m) => {
        if (typeof m === 'string') return classifyModelId(m);
        if (!m || typeof m !== 'object') return null;
        const mid = String(m.id || m.model || '').trim();
        if (!mid) return null;
        const base = classifyModelId(mid, m.category || '');
        return {
          id: mid,
          name: String(m.name || mid).trim(),
          category: MODEL_CATEGORIES.some((c) => c.id === m.category) ? m.category : base.category,
          subtype: m.subtype || base.subtype || '',
          tags: Array.isArray(m.tags) ? [...new Set(m.tags)] : base.tags,
          adapter: m.adapter || '',
          localPath: m.localPath || '',
          enabled: m.enabled !== false
        };
      })
      .filter(Boolean);

    const record = {
      id,
      name: String(input.name || prev.name || '自定义模型渠道').trim(),
      kind: ['cloud', 'local', 'local-pool'].includes(input.kind) ? input.kind : (prev.kind || 'cloud'),
      protocol: String(input.protocol || prev.protocol || 'openai').trim(),
      presetId: String(input.presetId ?? prev.presetId ?? '').trim(),
      baseUrl: normalizeBaseUrl(input.baseUrl ?? prev.baseUrl ?? ''),
      lanBaseUrl: normalizeBaseUrl(input.lanBaseUrl ?? prev.lanBaseUrl ?? ''),
      note: String(input.note ?? prev.note ?? '').trim(),
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (prev.enabled !== false),
      models: normalizedModels,
      updatedAt: Date.now()
    };

    if (input.apiKey !== undefined) {
      this.setChannelSecret(id, input.apiKey);
    }

    if (existingIdx >= 0) doc.channels[existingIdx] = record;
    else doc.channels.push(record);
    this._saveRaw(doc);
    return this.getLibrary().channels.find((c) => c.id === id);
  }

  deleteChannel(channelId) {
    const doc = this._loadRaw();
    const before = doc.channels.length;
    doc.channels = doc.channels.filter((c) => c.id !== channelId);
    if (this.vault) this.vault.delete(this._keySlot(channelId));
    if (doc.channels.length !== before) this._saveRaw(doc);
    return { deleted: doc.channels.length !== before, id: channelId };
  }

  updatePreferences({ mirrorPreference, customMirror } = {}) {
    const doc = this._loadRaw();
    if (typeof mirrorPreference === 'string') doc.mirrorPreference = mirrorPreference;
    if (typeof customMirror === 'string') doc.customMirror = customMirror.trim();
    return this._saveRaw(doc);
  }

  /** 一键探测本机常见本地模型与本地云端账号池（Ollama / LM Studio / CLIProxyAPI 8317 / NewAPI / vLLM 等）。 */
  async probeLocalServices({ timeoutMs = 1500 } = {}) {
    const results = await Promise.all(LOCAL_PROBE_TARGETS.map(async (t) => {
      const started = Date.now();
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        let res;
        try {
          res = await this.fetch(t.probeUrl, { method: 'GET', signal: ctl.signal });
        } finally {
          clearTimeout(timer);
        }
        const latencyMs = Date.now() - started;
        if (res.status === 401 || res.status === 403) {
          return { ...t, online: true, needsKey: true, latencyMs, models: [], note: `检测到服务（需填 API Key · HTTP ${res.status}）` };
        }
        if (!res.ok) return { ...t, online: false, latencyMs, models: [] };
        const data = await res.json().catch(() => ({}));
        let rawIds = [];
        if (t.protocol === 'ollama' && Array.isArray(data?.models)) {
          rawIds = data.models.map((m) => String(m?.name || m?.model || '').trim()).filter(Boolean);
        } else if (Array.isArray(data?.data)) {
          rawIds = data.data.map((m) => String(m?.id || m?.model || '').trim()).filter(Boolean);
        } else if (Array.isArray(data)) {
          rawIds = data.map((m) => String(m?.id || m?.model || m || '').trim()).filter(Boolean);
        }
        const models = [...new Set(rawIds)].map((mid) => classifyModelId(mid));
        return {
          ...t,
          online: true,
          needsKey: false,
          latencyMs,
          models,
          note: `在线 · 发现 ${models.length} 个模型 (${latencyMs}ms)`
        };
      } catch {
        return { ...t, online: false, latencyMs: null, models: [] };
      }
    }));
    return {
      ok: true,
      discovered: results.filter((r) => r.online),
      allProbed: results
    };
  }

  /** 拉取指定渠道的模型列表并自动按 6 大类归类。 */
  async fetchModels({ channelId = '', baseUrl = '', apiKey = '', protocol = 'openai', timeoutMs = 15000 } = {}) {
    const lib = this._loadRaw();
    const ch = channelId ? lib.channels.find((c) => c.id === channelId) : null;
    const base = normalizeBaseUrl(baseUrl || ch?.baseUrl || '');
    if (!base) throw new Error('请先填写服务 Base URL');
    const resolvedKey = (apiKey && apiKey !== '******')
      ? String(apiKey).trim()
      : (ch ? this.getChannelSecret(ch.id) : '');

    const candidates = [];
    if (protocol === 'ollama' || /:11434(\/|$)/.test(base)) {
      const root = base.replace(/\/v1$/i, '');
      candidates.push({ url: `${root}/api/tags`, ollama: true });
    }
    candidates.push({ url: `${base}/models`, ollama: false });
    if (!/\/v\d+$/i.test(base)) candidates.push({ url: `${base}/v1/models`, ollama: false });

    let lastErr = null;
    for (const c of candidates) {
      try {
        const ctl = new AbortController();
        const timer = setTimeout(() => ctl.abort(), timeoutMs);
        let res;
        try {
          res = await this.fetch(c.url, {
            headers: {
              Accept: 'application/json',
              ...(resolvedKey ? { Authorization: `Bearer ${resolvedKey}` } : {})
            },
            signal: ctl.signal
          });
        } finally {
          clearTimeout(timer);
        }
        if (!res.ok) {
          lastErr = new Error(`拉取模型列表失败：HTTP ${res.status}`);
          continue;
        }
        const data = await res.json().catch(() => ({}));
        let rawIds = [];
        if (c.ollama && Array.isArray(data?.models)) {
          rawIds = data.models.map((m) => String(m?.name || m?.model || '').trim()).filter(Boolean);
        } else if (Array.isArray(data?.data)) {
          rawIds = data.data.map((m) => String(m?.id || m?.model || '').trim()).filter(Boolean);
        } else if (Array.isArray(data)) {
          rawIds = data.map((m) => String(m?.id || m?.model || m || '').trim()).filter(Boolean);
        }
        const models = [...new Set(rawIds)].map((mid) => classifyModelId(mid));
        if (models.length) return { ok: true, count: models.length, models, endpoint: c.url };
        lastErr = new Error('接口返回的模型列表为空');
      } catch (err) {
        lastErr = err;
      }
    }
    throw lastErr || new Error('拉取模型列表失败');
  }

  /** 按分类做最小连通性探测（LLM / Embedding / Rerank / Image / Video / Audio）。 */
  async testModel({ channelId = '', baseUrl = '', apiKey = '', model = '', category = 'llm', timeoutMs = 15000 } = {}) {
    const lib = this._loadRaw();
    const ch = channelId ? lib.channels.find((c) => c.id === channelId) : null;
    const base = normalizeBaseUrl(baseUrl || ch?.baseUrl || '');
    if (!base) throw new Error('请先填写 Base URL');
    const resolvedKey = (apiKey && apiKey !== '******')
      ? String(apiKey).trim()
      : (ch ? this.getChannelSecret(ch.id) : '');
    const headers = {
      'Content-Type': 'application/json',
      ...(resolvedKey ? { Authorization: `Bearer ${resolvedKey}` } : {})
    };
    const started = Date.now();
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      let url = `${base}/chat/completions`;
      let payload = { model, messages: [{ role: 'user', content: 'pong' }], max_tokens: 8, stream: false };
      let method = 'POST';

      if (category === 'embedding') {
        url = `${base}/embeddings`;
        payload = { model, input: ['hello'] };
      } else if (category === 'rerank') {
        url = `${base}/rerank`;
        payload = { model, query: '你好', documents: ['你好世界', '今天天气不错'], top_n: 1 };
      } else if (category === 'image' || category === 'video' || category === 'audio') {
        // 避免消耗高额生图/生视频费用：先用 /models 探测鉴权与连通性
        url = `${base}/models`;
        method = 'GET';
        payload = null;
      }

      const res = await this.fetch(url, {
        method,
        headers,
        ...(payload ? { body: JSON.stringify(payload) } : {}),
        signal: ctl.signal
      });
      const latencyMs = Date.now() - started;
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        const msg = body?.error?.message || body?.message || `HTTP ${res.status}`;
        return { ok: false, latencyMs, httpStatus: res.status, message: `测试失败：${msg}` };
      }
      if (category === 'embedding') {
        const dim = body?.data?.[0]?.embedding?.length || 0;
        return { ok: true, latencyMs, message: `向量接口连通（${dim} 维 · ${latencyMs}ms）` };
      }
      if (category === 'rerank') {
        const n = (body?.results || body?.data || []).length;
        return { ok: true, latencyMs, message: `重排接口连通（返回 ${n} 条打分 · ${latencyMs}ms）` };
      }
      if (category === 'llm') {
        const reply = String(body?.choices?.[0]?.message?.content || '').trim().slice(0, 40);
        return { ok: true, latencyMs, message: `对话连通（回复「${reply || 'OK'}」· ${latencyMs}ms）` };
      }
      return { ok: true, latencyMs, message: `鉴权与端点连通（${latencyMs}ms，未产生生成扣费）` };
    } catch (err) {
      return { ok: false, latencyMs: Date.now() - started, message: `连接异常：${err?.message || err}` };
    } finally {
      clearTimeout(timer);
    }
  }

  /** 返回向量/重排/语音本地轻量模型清单及本地安装状态。 */
  getLocalCatalog() {
    const doc = this._loadRaw();
    return LOCAL_LIGHTWEIGHT_MODELS.map((item) => {
      const dir = path.join(this.modelsDir, item.category, item.id);
      const isZeroDownload = item.runtime === 'edge-tts' || !item.files.length;
      const installedFiles = item.files.filter((f) => fs.existsSync(path.join(dir, f.rel)));
      const installed = isZeroDownload ? true : installedFiles.length === item.files.length;
      const activeDownload = this.downloads.get(item.id) || null;
      return {
        ...item,
        heavyWarning: Boolean(item.heavyWarning || item.sizeMB > 500),
        localDir: isZeroDownload ? '' : dir,
        installed,
        download: activeDownload,
        mirrors: item.files.length ? [
          { id: 'hf-mirror', label: 'HF-Mirror 国内加速（推荐）', url: buildMirrorDownloadUrl(item.files[0], 'hf-mirror') },
          { id: 'modelscope', label: 'ModelScope 魔搭社区', url: buildMirrorDownloadUrl(item.files[0], 'modelscope') },
          { id: 'huggingface', label: 'HuggingFace 官方源', url: buildMirrorDownloadUrl(item.files[0], 'huggingface') }
        ] : [],
        preferredMirror: doc.mirrorPreference || 'hf-mirror'
      };
    });
  }

  /** 流式下载轻量向量/重排/开源语音模型到 `<WHALE_HOME>/models/<category>/<id>/`，记录真实字节进度（防并发重入 + 提前挂流错误处理）。 */
  async downloadLocalModel({ modelId, mirror = '', customMirror = '' } = {}) {
    const spec = LOCAL_LIGHTWEIGHT_MODELS.find((m) => m.id === modelId);
    if (!spec) throw new Error(`未知的轻量模型：${modelId}`);
    if (spec.runtime === 'edge-tts' || !spec.files.length) {
      this._registerLocalDownloadedModel(spec, '');
      const done = { id: spec.id, name: spec.name, category: spec.category, status: 'completed', fileIndex: 0, fileCount: 0, bytesDone: 0, bytesTotal: 0, error: '', startedAt: Date.now(), finishedAt: Date.now() };
      this.downloads.set(spec.id, done);
      return { ok: true, download: done };
    }
    const existing = this.downloads.get(spec.id);
    if (existing && existing.status === 'downloading') {
      return { ok: true, alreadyDownloading: true, download: existing };
    }
    const doc = this._loadRaw();
    const useMirror = mirror || doc.mirrorPreference || 'hf-mirror';
    const useCustom = customMirror || doc.customMirror || '';
    const destDir = path.join(this.modelsDir, spec.category, spec.id);
    fs.mkdirSync(destDir, { recursive: true });

    const progress = {
      id: spec.id,
      name: spec.name,
      category: spec.category,
      status: 'downloading',
      mirror: useMirror,
      fileIndex: 0,
      fileCount: spec.files.length,
      currentFile: '',
      bytesDone: 0,
      bytesTotal: 0,
      error: '',
      startedAt: Date.now(),
      finishedAt: 0
    };
    this.downloads.set(spec.id, progress);

    const run = async () => {
      try {
        for (let i = 0; i < spec.files.length; i++) {
          const f = spec.files[i];
          progress.fileIndex = i + 1;
          progress.currentFile = f.rel;
          const outPath = path.join(destDir, f.rel);
          fs.mkdirSync(path.dirname(outPath), { recursive: true });
          const url = buildMirrorDownloadUrl(f, useMirror, useCustom);
          const res = await this.fetch(url, { redirect: 'follow' });
          if (!res.ok) throw new Error(`下载 ${f.rel} 失败（HTTP ${res.status} · 源：${useMirror}）`);
          const len = Number(res.headers.get('content-length') || 0);
          if (len > 0) progress.bytesTotal += len;

          const partPath = `${outPath}.part`;
          const ws = fs.createWriteStream(partPath);
          let wsErr = null;
          const onWsError = (e) => { wsErr = e; };
          ws.on('error', onWsError);
          try {
            if (res.body && typeof res.body.getReader === 'function') {
              const reader = res.body.getReader();
              while (true) {
                if (wsErr) throw wsErr;
                const { done, value } = await reader.read();
                if (done) break;
                const buf = Buffer.from(value);
                progress.bytesDone += buf.length;
                if (!ws.write(buf)) {
                  await new Promise((resolve, reject) => {
                    const cleanup = () => { ws.off('drain', onDrain); ws.off('error', onErr); };
                    const onDrain = () => { cleanup(); resolve(); };
                    const onErr = (e) => { cleanup(); reject(e); };
                    ws.once('drain', onDrain);
                    ws.once('error', onErr);
                  });
                }
              }
            } else {
              const buf = Buffer.from(await res.arrayBuffer());
              progress.bytesDone += buf.length;
              ws.write(buf);
            }
            if (wsErr) throw wsErr;
            await new Promise((resolve, reject) => {
              ws.once('finish', resolve);
              ws.once('error', reject);
              ws.end();
            });
            fs.renameSync(partPath, outPath);
          } catch (err) {
            try { ws.destroy(); } catch {}
            try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch {}
            throw err;
          }
        }
        progress.status = 'completed';
        progress.finishedAt = Date.now();
        // 自动将该本地模型注册到「本机轻量 ONNX 模型」渠道，供全站模型选择器直接点选
        this._registerLocalDownloadedModel(spec, destDir);
      } catch (err) {
        progress.status = 'error';
        progress.error = err?.message || String(err);
        progress.finishedAt = Date.now();
      }
    };

    run(); // 后台流式执行，前端轮询 /api/model-library/downloads
    return { ok: true, download: progress };
  }

  _registerLocalDownloadedModel(spec, destDir) {
    const doc = this._loadRaw();
    const isEdge = spec.runtime === 'edge-tts';
    const localChId = isEdge ? 'edge-tts-free' : 'local-onnx-builtin';
    let ch = doc.channels.find((c) => c.id === localChId);
    if (!ch) {
      ch = {
        id: localChId,
        name: isEdge ? 'Edge-TTS（微软免费神经网络语音）' : '本机轻量本地模型 (ONNX / 语音)',
        kind: isEdge ? 'cloud' : 'local',
        protocol: isEdge ? 'edge-tts' : 'local-onnx',
        presetId: isEdge ? 'edge-tts' : 'local-onnx',
        baseUrl: '',
        note: isEdge ? '免 Key 零本地占用的免费微软神经网络语音' : '由模型库从国内镜像下载的本地轻量向量、重排与开源语音模型',
        enabled: true,
        models: [],
        updatedAt: Date.now()
      };
      doc.channels.push(ch);
    }
    const entry = {
      id: spec.id,
      name: spec.name,
      category: spec.category,
      subtype: spec.subtype || '',
      runtime: spec.runtime || 'onnx',
      tags: [spec.runtime || 'local-onnx'],
      localPath: destDir,
      dim: spec.dim || 0,
      enabled: true
    };
    const idx = ch.models.findIndex((m) => m.id === spec.id);
    if (idx >= 0) ch.models[idx] = entry;
    else ch.models.push(entry);
    ch.updatedAt = Date.now();
    this._saveRaw(doc);
  }

  deleteLocalModel(modelId) {
    const spec = LOCAL_LIGHTWEIGHT_MODELS.find((m) => m.id === modelId);
    if (!spec) throw new Error(`未知的轻量模型：${modelId}`);
    const dir = path.join(this.modelsDir, spec.category, spec.id);
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    this.downloads.delete(modelId);
    const doc = this._loadRaw();
    const ch = doc.channels.find((c) => c.id === 'local-onnx-builtin');
    if (ch) {
      ch.models = (ch.models || []).filter((m) => m.id !== modelId);
      this._saveRaw(doc);
    }
    return { ok: true, id: modelId };
  }

  /** 导出同步载荷（支持按渠道勾选、含/不含 Key、127.0.0.1 地址改写）。 */
  exportSyncPayload({ channelIds = null, includeKeys = true, loopbackReplacementHost = '', skipLoopback = false } = {}) {
    const full = this.getLibrary({ includeSecrets: Boolean(includeKeys) });
    const picked = Array.isArray(channelIds) && channelIds.length
      ? full.channels.filter((c) => channelIds.includes(c.id))
      : full.channels;

    const skippedLoopback = [];
    const outChannels = [];
    for (const ch of picked) {
      if (ch.protocol === 'local-onnx') continue; // 本地二进制模型文件不通过 JSON 同步
      const copy = { ...ch };
      if (isLoopbackUrl(copy.baseUrl)) {
        if (skipLoopback && !copy.lanBaseUrl && !loopbackReplacementHost) {
          skippedLoopback.push({ id: copy.id, name: copy.name, baseUrl: copy.baseUrl });
          continue;
        }
        if (copy.lanBaseUrl) copy.baseUrl = copy.lanBaseUrl;
        else if (loopbackReplacementHost) copy.baseUrl = rewriteLoopbackHost(copy.baseUrl, loopbackReplacementHost);
      }
      if (!includeKeys) delete copy.apiKey;
      outChannels.push(copy);
    }

    return {
      schemaVersion: 1,
      exportedAt: Date.now(),
      mirrorPreference: full.mirrorPreference,
      customMirror: full.customMirror,
      channels: outChannels,
      skippedLoopback
    };
  }

  /** 应用同步载荷（支持 merge 合并或 replace 全量覆盖）。 */
  applySyncPayload(payload, { mode = 'merge', includeKeys = true } = {}) {
    if (!payload || !Array.isArray(payload.channels)) throw new Error('无效的模型库同步载荷');
    const doc = this._loadRaw();
    if (mode === 'replace') {
      // 保留本机已下载的 local-onnx 渠道，不误删本机权重记录
      const localOnnx = doc.channels.filter((c) => c.protocol === 'local-onnx');
      for (const old of doc.channels) {
        if (old.protocol !== 'local-onnx' && this.vault) this.vault.delete(this._keySlot(old.id));
      }
      doc.channels = [...localOnnx];
    }

    let added = 0;
    let updated = 0;
    for (const incoming of payload.channels) {
      if (!incoming?.id) continue;
      const idx = doc.channels.findIndex((c) => c.id === incoming.id);
      const record = {
        id: String(incoming.id),
        name: String(incoming.name || incoming.id),
        kind: ['cloud', 'local', 'local-pool'].includes(incoming.kind) ? incoming.kind : 'cloud',
        protocol: String(incoming.protocol || 'openai'),
        presetId: String(incoming.presetId || ''),
        baseUrl: normalizeBaseUrl(incoming.baseUrl || ''),
        lanBaseUrl: normalizeBaseUrl(incoming.lanBaseUrl || ''),
        note: String(incoming.note || ''),
        enabled: incoming.enabled !== false,
        models: Array.isArray(incoming.models) ? incoming.models : [],
        updatedAt: Date.now()
      };
      if (includeKeys && incoming.apiKey) {
        this.setChannelSecret(record.id, incoming.apiKey);
      }
      if (idx >= 0) {
        doc.channels[idx] = record;
        updated++;
      } else {
        doc.channels.push(record);
        added++;
      }
    }
    if (payload.mirrorPreference) doc.mirrorPreference = payload.mirrorPreference;
    if (typeof payload.customMirror === 'string') doc.customMirror = payload.customMirror;
    const saved = this._saveRaw(doc);
    return { ok: true, mode, added, updated, total: saved.channels.length, revision: saved.revision };
  }

  /** 从旧版机器人 config.json 自动提取手填的 providers/api/asr/tts/imageGen 归集入模型库。 */
  migrateFromBotConfig(botCfg = {}) {
    if (!botCfg || typeof botCfg !== 'object') return { imported: 0, channels: [] };
    const imported = [];
    const providers = Array.isArray(botCfg.providers) ? botCfg.providers : [];
    for (const p of providers) {
      const baseUrl = normalizeBaseUrl(p.baseURL || p.baseUrl || '');
      if (!baseUrl) continue;
      const pid = String(p.id || `migrated-${crypto.randomBytes(3).toString('hex')}`);
      const key = String(botCfg.providerKeys?.[pid] || p.apiKey || '').trim();
      const models = (Array.isArray(p.models) ? p.models : []).map((m) => classifyModelId(typeof m === 'string' ? m : (m?.id || m?.model || '')));
      imported.push(this.upsertChannel({
        id: pid,
        name: p.displayName || p.name || pid,
        kind: isLoopbackUrl(baseUrl) ? 'local' : 'cloud',
        baseUrl,
        apiKey: key && key !== '******' ? key : undefined,
        models
      }));
    }
    if (botCfg.api?.baseUrl && botCfg.api?.model) {
      const baseUrl = normalizeBaseUrl(botCfg.api.baseUrl);
      const existing = this._loadRaw().channels.find((c) => c.baseUrl === baseUrl);
      const modelEntry = classifyModelId(botCfg.api.model, 'llm');
      if (!existing) {
        let hostLabel = baseUrl;
        try { hostLabel = new URL(baseUrl).hostname || baseUrl; } catch {}
        imported.push(this.upsertChannel({
          name: `已迁移聊天接口 (${hostLabel})`,
          kind: isLoopbackUrl(baseUrl) ? 'local' : 'cloud',
          baseUrl,
          apiKey: botCfg.api.apiKey && botCfg.api.apiKey !== '******' ? botCfg.api.apiKey : undefined,
          models: [modelEntry]
        }));
      }
    }
    if (botCfg.imageGen?.baseUrl && botCfg.imageGen?.model) {
      const baseUrl = normalizeBaseUrl(botCfg.imageGen.baseUrl);
      imported.push(this.upsertChannel({
        id: `migrated-image-${crypto.createHash('sha1').update(baseUrl).digest('hex').slice(0, 6)}`,
        name: `已迁移生图渠道`,
        kind: isLoopbackUrl(baseUrl) ? 'local' : 'cloud',
        baseUrl,
        apiKey: botCfg.imageGen.apiKey && botCfg.imageGen.apiKey !== '******' ? botCfg.imageGen.apiKey : undefined,
        models: [classifyModelId(botCfg.imageGen.model, 'image')]
      }));
    }
    return { ok: true, imported: imported.length, channels: imported };
  }

  /** 将模型库里的选定模型（channelId + modelId）解析成向后兼容的 config.json 字段补丁。 */
  resolveSelectionPatch(slot, { channelId, modelId } = {}) {
    const raw = this._loadRaw();
    const ch = raw.channels.find((c) => c.id === channelId);
    if (!ch || !modelId) return null;
    const key = this.getChannelSecret(ch.id);
    const modelObj = (ch.models || []).find((m) => m.id === modelId) || classifyModelId(modelId);

    const providerPatch = {
      providers: [{
        id: ch.id,
        name: ch.name || ch.id,
        displayName: ch.name || ch.id,
        protocol: ch.protocol || 'openai',
        api: ch.protocol || 'openai',
        baseURL: ch.baseUrl,
        baseUrl: ch.baseUrl
      }],
      ...(key ? { providerKeys: { [ch.id]: key } } : {})
    };
    switch (slot) {
      case 'chat':
        return {
          api: { baseUrl: ch.baseUrl, model: modelId, provider: ch.id, ...(key ? { apiKey: key } : {}) },
          llm: { baseUrl: ch.baseUrl, model: modelId, ...(key ? { apiKey: key } : {}) },
          ...providerPatch,
          modelAssignments: { chat: { channelId: ch.id, modelId } }
        };
      case 'memory':
        return {
          memory: { useChatModel: false, provider: ch.id, model: modelId },
          ...providerPatch,
          modelAssignments: { memory: { channelId: ch.id, modelId } }
        };
      case 'vision':
        return {
          api: { vision: true, visionModel: modelId },
          vision: { enabled: true, baseUrl: ch.baseUrl, model: modelId, ...(key ? { apiKey: key } : {}) },
          modelAssignments: { vision: { channelId: ch.id, modelId } }
        };
      case 'asr': {
        const rt = modelObj.runtime || '';
        if (rt === 'whisper.cpp') {
          const binFile = modelObj.localPath ? path.join(modelObj.localPath, (LOCAL_LIGHTWEIGHT_MODELS.find((x) => x.id === modelId)?.files?.[0]?.rel || '')) : '';
          return {
            asr: { enabled: true, provider: 'local', localModel: binFile || modelObj.localPath || '', model: modelId },
            modelAssignments: { asr: { channelId: ch.id, modelId } }
          };
        }
        if (rt === 'sherpa-onnx') {
          return {
            asr: { enabled: true, provider: 'sherpa-onnx', localModel: modelObj.localPath || '', model: modelId },
            modelAssignments: { asr: { channelId: ch.id, modelId } }
          };
        }
        return {
          asr: { enabled: true, provider: ch.protocol === 'local' ? 'local' : 'openai', baseUrl: ch.baseUrl, model: modelId, ...(key ? { apiKey: key } : {}) },
          modelAssignments: { asr: { channelId: ch.id, modelId } }
        };
      }
      case 'tts': {
        const rt = modelObj.runtime || '';
        if (ch.protocol === 'edge-tts' || rt === 'edge-tts') {
          return {
            tts: { enabled: true, provider: 'edge-tts', voice: /Neural$/i.test(modelId) ? modelId : 'zh-CN-XiaoxiaoNeural' },
            modelAssignments: { tts: { channelId: ch.id, modelId } }
          };
        }
        if (rt === 'sherpa-onnx' || rt === 'kokoro-onnx') {
          return {
            tts: { enabled: true, provider: rt, localModelPath: modelObj.localPath || '', model: modelId },
            modelAssignments: { tts: { channelId: ch.id, modelId } }
          };
        }
        return {
          tts: { enabled: true, provider: 'openai', baseUrl: ch.baseUrl, model: modelId, ...(key ? { apiKey: key } : {}) },
          modelAssignments: { tts: { channelId: ch.id, modelId } }
        };
      }
      case 'image':
        return {
          imageGen: { enabled: true, baseUrl: ch.baseUrl, model: modelId, ...(key ? { apiKey: key } : {}) },
          modelAssignments: { image: { channelId: ch.id, modelId } }
        };
      case 'video':
        return {
          videoGen: { enabled: true, adapter: modelObj.adapter || 'auto', baseUrl: ch.baseUrl, model: modelId, ...(key ? { apiKey: key } : {}) },
          modelAssignments: { video: { channelId: ch.id, modelId } }
        };
      case 'embedding':
        return {
          embedding: {
            enabled: true,
            mode: ch.protocol === 'local-onnx' ? 'local-onnx' : 'api',
            baseUrl: ch.baseUrl,
            model: modelId,
            localPath: modelObj.localPath || '',
            ...(key ? { apiKey: key } : {})
          },
          memory: { embeddingProvider: ch.id, embeddingModel: modelId },
          ...providerPatch,
          modelAssignments: { embedding: { channelId: ch.id, modelId } }
        };
      case 'rerank':
        return {
          rerank: {
            enabled: true,
            mode: ch.protocol === 'local-onnx' ? 'local-onnx' : 'api',
            baseUrl: ch.baseUrl,
            model: modelId,
            localPath: modelObj.localPath || '',
            ...(key ? { apiKey: key } : {})
          },
          modelAssignments: { rerank: { channelId: ch.id, modelId } }
        };
      default:
        return { modelAssignments: { [slot]: { channelId: ch.id, modelId } } };
    }
  }
}
