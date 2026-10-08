# Delphi

A private, single-user Perplexity-style Q&A app powered by Exa's `/answer` endpoint. Light-only sepia UI, streaming answers, clickable citations, saved threads, and a clean money-free GUI.

## Run locally

```bash
cp .env.example .env
# set EXA_API_KEY
npm install
npm run dev
```

Open http://127.0.0.1:8585.

## Deploy on the home server

```bash
docker compose up -d --build
tailscale serve --bg --set-path / http://127.0.0.1:8585
```

## Tests

```bash
npm test
```

Integration tests use a fake Exa SSE server, so they make no real API requests.
