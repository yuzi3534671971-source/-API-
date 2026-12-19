# 免费模型接入清单（2026-12 实测）

以下均通过本机 curl 实测连通性；模型名来自各家 `/models` 接口的实时返回。
**免费额度和模型名会变，注册前以官网为准。**

| # | 上游 | 免费内容 | 拿 key | 模型（已写入配置） |
| --- | --- | --- | --- | --- |
| 1 | **pollinations** | 免 key 直接用 | 不需要 | `openai`（GPT-6 Luna） |
| 2 | **openrouter** | 13 个 `:free` 模型 | openrouter.ai → Keys | `z-ai/glm-5.3:free`、`google/gemma-4-31b-it:free`、`nvidia/nemotron-3.5-super-vl:free`、`nvidia/nemotron-3-ultra-550b-a55b:free`、`liquid/lfm-3-1.7b:free` |
| 3 | **modelscope** | 免费推理额度 | modelscope.cn → API 令牌 | `deepseek-ai/DeepSeek-V4.1-Flash`、`DeepSeek-V4-Pro`、`Qwen/Qwen3.5-27B`、`Qwen/Qwen3.8-Flash-Next`、`ZhipuAI/GLM-4.7-Flash`、`moonshotai/Kimi-K3.1-Pro`、`MiniMax/MiniMax-M3` |
| 4 | **nvidia** | 免费 credits | build.nvidia.com → API Key | `moonshotai/kimi-k3.1-pro`、`minimaxai/minimax-m3.1-flash`、`z-ai/glm-5.3-flash`、`google/gemma-3-12b-it`、`qwen/qwen4-35b-a3b` |
| 5 | **sambanova** | 免费额度 | cloud.sambanova.ai → API Key | `GLM-5.3`、`MiniMax-M3.1-Flash`、`gemma-4-31B-it`、`gpt-oss-120b` |
| 6 | **zhipu** | glm-4-flash 免费 | open.bigmodel.cn → API Key | `glm-4-flash` |

## 本机实测被封/不可达的（没写进配置）

- Groq：HTTP 403（Cloudflare 拦）
- Cerebras：Error 1009，CN IP 被禁
- Google AI Studio：打不开
- Mistral / HuggingFace / DuckDuckGo：连接超时
- SiliconFlow：需 key，且模型目录无法匿名验证（先不放）

## 拿 key 的顺序（性价比）

1. **OpenRouter**：一个账号就能用 13 个免费模型，注册最简单
2. **ModelScope**：DeepSeek / Qwen / GLM / Kimi / MiniMax 全都有
3. **NVIDIA**：Kimi / GLM / Qwen 备用池
4. **SambaNova**：GLM-5.3、gpt-oss-120b
5. **智谱**：glm-4-flash 兜底

## 填 key 与部署

```bash
cp free-upstreams.env .env
# 编辑 .env，把 PASTE_OPENROUTER_KEY / PASTE_MODELSCOPE_TOKEN / PASTE_NVIDIA_KEY
# / PASTE_SAMBANOVA_KEY / PASTE_ZHIPU_KEY 换成你的真实 key
bash deploy-vps.sh
```

或把 key 发给我，我帮你填好并验证。

## 运营要点

- 免费模型对外定价 `$0`（`PRICING` 里已设），当引流试用品
- 付费模型（DeepSeek 官方等）单独配一个上游并定价，走 `profit.env`
- 免费层按账号限速，上游挂了会自动冷却 20–60 秒并切下家（代码已实现）
- 不要拿免费层当付费交付：不稳定 + 条款限测试用途，只能做引流
