# Open WebUI Setup for FreeQwenApi

> 🌐 **English** is the only documentation language.

## 1. Connecting to API

### Step 1: Administration
1. Open Open WebUI
2. Log in as administrator
3. Go to **Settings** → **Connections**

### Step 2: Adding API Endpoint
- **Base URL**: `http://host.docker.internal:3264/api` (for Docker)
  - Or: `http://localhost:3264/api` (for local run)
- **API Key**: any (if `Authorization.txt` file is empty)

## 2. Image Generation Setup

### Step 1: Enable Generation
1. Go to **Settings** → **Images**
2. Enable **Enable Image Generation**

### Step 2: Configure Parameters
- **Engine**: OpenAI Compatible
- **Base URL**: `http://host.docker.internal:3264/api`
- **API Key**: any (if authorization is disabled)
- **Model**: `qwen3.7-plus` (generated via Qwen Chat)

### Step 3: Test Connection
Click **Test Connection** - should show success.

## 3. Using Image Generation

### In Chat:
1. Open any chat
2. Click the 🎨 icon (Image Generation)
3. Enter prompt: *"Space station orbiting Mars, realistic"*
4. Click **Generate**

### Via Command:
```
/imagine spaceship in cyberpunk style
```

## 4. Available Chat Models

Open WebUI shows the synced list from `src/AvailableModels.txt` (also `GET /api/models`). Run `npm run models:sync` to refresh it. At the time of writing:

| Model | Capabilities reported by Qwen Chat |
|-------|------------------------------------|
| `qwen3.7-plus` | audio, documents, search, thinking, video, vision |
| `qwen4-max` | audio, documents, search, thinking, video, vision |
| `qwen3.8-max` | audio, documents, search, thinking, video, vision |
| `qwen3.8-omni-flash` | audio, citations, documents, thinking, video, vision |
| `qwen3.7-max` | documents, thinking |
| `qwen3.5-omni-plus` | audio, citations, documents, video, vision |
| `qwen3.6-plus` | not reported |
| `qwen3.5-plus` | not reported |

## 5. Docker Setup

If Open WebUI is running in Docker, use:

```yaml
# docker-compose.yml for Open WebUI
services:
  open-webui:
    image: ghcr.io/open-webui/open-webui:main
    ports:
      - "3000:8080"
    environment:
      - OPENAI_API_BASE_URLS=http://host.docker.internal:3264/api
      - OPENAI_API_KEYS=dummy-key
    extra_hosts:
      - "host.docker.internal:host-gateway"
```

## 6. Testing

### Chat Test:
```
1. Select model: qwen3.7-plus
2. Message: "Hello! Tell me about yourself"
3. Should receive response from Qwen
```

### Image Generation Test:
```
1. Go to Images section
2. Prompt: "Beautiful sunset over mountains"
3. Model: qwen3.7-plus
4. Click Generate
5. Image should be generated
```

## 7. Troubleshooting

### "Connection refused"
- Make sure FreeQwenApi is running
- Check port (default 3264)

### "API key required"
- Add any API key in Open WebUI settings
- Or leave `Authorization.txt` file empty

### "Model not found"
- Refresh model list in Open WebUI
- Check that model exists in `src/AvailableModels.txt`

### Image Generation Not Working
- Check: `GET http://localhost:3264/api/images/status`
- Make sure the Qwen Chat session is logged in (`DASHSCOPE_API_KEY` is only needed for `provider: "dashscope"`)

## 8. Open WebUI Commands

| Command | Description |
|---------|----------|
| `/imagine <prompt>` | Generate image |
| `/model <name>` | Select model |
| `/chat` | New chat |
| `/settings` | Settings |
