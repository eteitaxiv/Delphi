import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ExaError, classifyExaChunk, normalizeCitation, parseSseLine } from './exa.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, '..', 'public');

const MAX_QUESTION_LENGTH = 2000;
const UPSTREAM_TIMEOUT_MS = 90_000;

function serializeThread(thread) {
  return { ...thread };
}

function threadHistoryQuery(db, threadId, question) {
  const history = db.threadHistoryForContext(threadId);
  if (!history.length) return question;
  const previousQuestion = history.find(message => message.role === 'question')?.content?.slice(0, 500);
  const previousAnswer = history.find(message => message.role === 'answer')?.content?.slice(0, 1500);
  if (!previousQuestion && !previousAnswer) return question;
  return `[Conversation context]
Previous question: ${previousQuestion || ''}

Previous answer: ${previousAnswer || ''}

[Follow-up question]
${question}`;
}

export function registerRoutes(app, { db, config, exa, logger, version = 'dev' }) {
  let activeStream = null;
  let keyVerified = false;

  const setKeyState = (valid) => {
    if (valid) {
      keyVerified = true;
      db.setMeta('key_valid', '1');
    } else {
      db.setMeta('key_valid', '0');
    }
  };

  app.get('/api/health', async () => {
    let databaseOk = false;
    try {
      db.db.prepare('SELECT 1').get();
      databaseOk = true;
    } catch {}
    return {
      status: config.exaApiKey && databaseOk ? 'ok' : 'unhealthy',
      database: databaseOk ? 'ok' : 'error',
      apiKey: config.exaApiKey ? (keyVerified ? 'verified' : 'unverified') : 'missing',
      version
    };
  });

  app.get('/api/status', async () => {
    return {
      keyValid: config.exaApiKey ? keyVerified : false,
      model: config.model,
      followupsEnabled: config.followupSuggestions,
      version
    };
  });

  app.get('/manifest.webmanifest', async (request, reply) => {
    reply.type('application/manifest+json; charset=utf-8');
    return fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8');
  });

  app.get('/opensearch.xml', async (request, reply) => {
    const escape = value => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
    const host = escape(request.headers.host || `127.0.0.1:${config.port}`);
    const base = `${escape(request.protocol)}://${host}`;
    reply.type('application/opensearchdescription+xml; charset=utf-8');
    return `<?xml version="1.0" encoding="UTF-8"?>
<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/">
  <ShortName>Delphi</ShortName>
  <LongName>Delphi — cited answers</LongName>
  <Description>Ask Delphi anything and get a cited answer.</Description>
  <InputEncoding>UTF-8</InputEncoding>
  <Image width="192" height="192" type="image/png">${base}/icons/icon-192.png</Image>
  <Url type="text/html" method="get" template="${base}/?ask={searchTerms}"/>
</OpenSearchDescription>
`;
  });

  app.get('/api/threads', async (request) => {
    const query = typeof request.query?.q === 'string' ? request.query.q.trim() : '';
    const threads = query ? db.searchThreads(query) : db.listThreads();
    return { threads: threads.map(serializeThread) };
  });

  app.get('/api/threads/:id', async (request, reply) => {
    const detail = db.getThreadDetail(request.params.id);
    if (!detail) return reply.code(404).send({ error: 'Thread not found' });
    return detail;
  });

  app.delete('/api/threads/:id', async (request, reply) => {
    if (!db.deleteThread(request.params.id)) return reply.code(404).send({ error: 'Thread not found' });
    return { ok: true };
  });

  app.post('/api/threads', { config: { bodyLimit: 8192 } }, async (request, reply) => {
    const question = typeof request.body?.question === 'string' ? request.body.question.trim() : '';
    if (!question) return reply.code(400).send({ error: 'Question is required' });
    const thread = db.createThread(question.replace(/\s+/g, ' ').slice(0, 60));
    return reply.code(201).send({ thread: serializeThread({ ...thread, message_count: 0 }) });
  });

  app.post('/api/threads/:id/messages', { config: { bodyLimit: 8192 } }, async (request, reply) => {
    const thread = db.getThread(request.params.id);
    if (!thread) return reply.code(404).send({ error: 'Thread not found' });
    const question = typeof request.body?.question === 'string' ? request.body.question.trim() : '';
    if (!question) return reply.code(400).send({ error: 'Question is required' });
    if (question.length > MAX_QUESTION_LENGTH) {
      return reply.code(400).send({ error: `Question must be at most ${MAX_QUESTION_LENGTH} characters` });
    }
    if (!config.exaApiKey) return reply.code(503).send({ error: 'EXA_API_KEY is not configured', tag: 'INVALID_API_KEY' });
    if (activeStream) return reply.code(409).send({ error: 'One question at a time — Delphi is still answering.', tag: 'BUSY' });

    const started = Date.now();
    const questionMessage = db.insertQuestion(thread.id, question);
    db.updateThreadTitleIfFirstQuestion(thread.id, questionMessage.id);

    reply.hijack();
    reply.raw.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
      'x-accel-buffering': 'no'
    });

    const writable = () => !reply.raw.destroyed && !reply.raw.writableEnded;
    const send = (event, data) => {
      if (writable()) reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };
    const keepAlive = setInterval(() => {
      if (writable()) reply.raw.write(': keep-alive\n\n');
    }, 15000);

    send('question', {
      id: questionMessage.id,
      content: question,
      createdAt: questionMessage.created_at,
      threadId: thread.id
    });

    const streamState = { finished: false, threadId: thread.id };
    activeStream = streamState;
    const abortController = new AbortController();
    const upstreamTimeout = setTimeout(() => abortController.abort(), UPSTREAM_TIMEOUT_MS);
    streamState.abort = () => abortController.abort();

    request.raw.on('close', () => {
      clearInterval(keepAlive);
      if (!streamState.finished && !abortController.signal.aborted) abortController.abort();
    });

    const finish = (event, data) => {
      if (streamState.finished || reply.raw.writableEnded) return;
      streamState.finished = true;
      clearInterval(keepAlive);
      clearTimeout(upstreamTimeout);
      if (activeStream === streamState) activeStream = null;
      send(event, data);
      reply.raw.end();
    };

    let answerText = '';
    let citations = [];
    let requestId = null;
    let answerMessage = null;

    try {
      const query = threadHistoryQuery(db, thread.id, question);
      const upstream = await exa.askStream(query, { signal: abortController.signal });
      setKeyState(true);
      const decoder = new TextDecoder();
      let buffer = '';
      let upstreamError = null;

      for await (const chunk of upstream.body) {
        buffer += decoder.decode(chunk, { stream: true });
        let newlineIndex;
        while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newlineIndex).trim();
          buffer = buffer.slice(newlineIndex + 1);
          const parsed = parseSseLine(line);
          const classified = parsed ? classifyExaChunk(parsed) : null;
          if (!classified) continue;

          if (classified.type === 'delta') {
            answerText += classified.text;
            send('delta', { text: classified.text });
          } else if (classified.type === 'citations') {
            citations = classified.citations.map(c => normalizeCitation(c, config.includeSourceText)).filter(Boolean);
            send('citations', { items: citations });
          } else if (classified.type === 'error') {
            if (Number(classified.error.code) === 401) setKeyState(false);
            upstreamError = classified.error;
            send('error', upstreamError);
            break;
          }
        }
        if (upstreamError) break;
      }

      if (!upstreamError) {
        answerMessage = db.insertAnswer({
          threadId: thread.id,
          content: answerText,
          requestId,
          model: config.model
        });
        if (citations.length) db.insertCitations(answerMessage.id, citations);
      }
    } catch (error) {
      const aborted = error.name === 'AbortError' || request.raw.destroyed;
      if (Number(error.code) === 401) setKeyState(false);
      if (aborted) {
        db.markQuestionInterrupted(questionMessage.id);
        finish('interrupted', { messageId: questionMessage.id, partial: answerText });
        return;
      }
      send('error', {
        code: error instanceof ExaError ? error.code : 502,
        tag: error instanceof ExaError ? error.tag : 'NETWORK',
        message: error instanceof ExaError ? error.message : 'Could not reach Exa. Try again in a moment.'
      });
    } finally {
      clearTimeout(upstreamTimeout);
    }

    if (config.followupSuggestions && answerMessage && writable()) {
      try {
        const { items } = await exa.followups(question, answerText);
        if (items.length) send('followups', { items });
      } catch {
        // Follow-ups are a nice-to-have; never surface an error for them.
      }
    }

    finish('done', {
      messageId: answerMessage?.id || questionMessage.id,
      elapsedMs: Date.now() - started,
      citations: citations.length,
      interrupted: !answerMessage
    });
  });

  app.register(async (instance) => {
    await instance.register(import('@fastify/static'), {
      root: publicDir,
      prefix: '/',
      decorateReply: true
    });
    instance.setNotFoundHandler((request, reply) => {
      if (request.raw.url?.startsWith('/api/')) return reply.code(404).send({ error: 'Not found' });
      return reply.sendFile('index.html');
    });
  });
}

export default registerRoutes;
