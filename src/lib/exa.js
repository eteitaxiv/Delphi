export class ExaError extends Error {
  constructor(message, { code = 502, tag = 'EXA_ERROR', retryable = false } = {}) {
    super(message);
    this.name = 'ExaError';
    this.code = code;
    this.tag = tag;
    this.retryable = retryable;
  }
}

function tagForStatus(status) {
  if (status === 401) return 'INVALID_API_KEY';
  if (status === 402) return 'EXA_ACCOUNT_ERROR';
  if (status === 429) return 'RATE_LIMIT_EXCEEDED';
  if (status === 503) return 'SERVICE_OVERLOADED';
  return 'EXA_ERROR';
}

function isRetryable(status) {
  return status === 429 || status === 503 || status >= 500;
}

async function readError(response) {
  try {
    const body = await response.text();
    try {
      const json = JSON.parse(body);
      return { tag: json.tag || json.error?.tag || tagForStatus(response.status), message: json.error?.message || json.message || `Exa returned ${response.status}`, retryAfter: json.retryAfter || json.error?.retryAfter };
    } catch {
      return { tag: tagForStatus(response.status), message: body.slice(0, 300) || `Exa returned ${response.status}` };
    }
  } catch {
    return { tag: tagForStatus(response.status), message: `Exa returned ${response.status}` };
  }
}

export function normalizeCitation(citation, includeText = false) {
  if (!citation || typeof citation.url !== 'string' || !/^https?:\/\//i.test(citation.url)) return null;
  const published = citation.publishedDate ? String(citation.publishedDate).slice(0, 10) : null;
  const snippet = citation.text ? String(citation.text).replace(/\s+/g, ' ').trim().slice(0, 220) : null;
  return {
    title: citation.title || null,
    url: citation.url,
    author: citation.author || null,
    published,
    favicon: citation.favicon || null,
    snippet: includeText ? snippet : null
  };
}

export class ExaClient {
  constructor(config, fetchImpl = fetch) {
    this.config = config;
    this.fetch = fetchImpl;
    this.endpoint = 'https://api.exa.ai/answer';
  }

  headers(extra = {}) {
    return {
      'x-api-key': this.config.exaApiKey,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...extra
    };
  }

  buildAskRequest(query, { stream = false, model = null, outputSchema = null } = {}) {
    const body = {
      query,
      stream,
      model: model || this.config.model,
      userLocation: this.config.userLocation
    };
    if (this.config.systemPrompt) body.systemPrompt = this.config.systemPrompt;
    if (this.config.includeSourceText) body.text = true;
    if (outputSchema) body.outputSchema = outputSchema;
    return body;
  }

  async askStream(query, { signal = null } = {}) {
    const response = await this.postWithRetries(this.buildAskRequest(query, { stream: true }), { signal });
    if (!response.body) throw new ExaError('Exa returned no response body', { code: 502, tag: 'EMPTY_STREAM' });
    return response;
  }

  async postWithRetries(body, { signal = null } = {}) {
    let response;
    let lastError;
    for (let attempt = 0; attempt <= 2; attempt++) {
      try {
        response = await this.fetch(this.endpoint, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(body),
          signal
        });
        if (response.ok) return response;
        const err = await readError(response);
        const retryable = isRetryable(response.status) || ['RATE_LIMIT_EXCEEDED', 'SERVICE_OVERLOADED'].includes(err.tag);
        if (!retryable || attempt === 2) throw new ExaError(err.message, { code: response.status, tag: err.tag, retryable });
        lastError = new ExaError(err.message, { code: response.status, tag: err.tag, retryable });
        const retryAfter = Number.parseInt(err.retryAfter || response.headers.get('retry-after') || '0', 10);
        await new Promise(resolve => setTimeout(resolve, retryAfter ? retryAfter * 1000 : 500 * 2 ** attempt));
      } catch (error) {
        if (error instanceof ExaError) {
          if (!error.retryable || attempt === 2) throw error;
          lastError = error;
          await new Promise(resolve => setTimeout(resolve, 500 * 2 ** attempt));
          continue;
        }
        if (error.name === 'AbortError') throw error;
        throw new ExaError('Could not reach Exa. Check the network or try again.', { code: 502, tag: 'NETWORK', retryable: true });
      }
    }
    throw lastError || new ExaError('Exa request failed', { code: 502 });
  }

  async followups(question, answer) {
    const query = `Given this question and answer, what are the 3 most natural follow-up questions a curious reader would ask? Reply only with the questions.\n\nQ: ${question.slice(0, 800)}\nA: ${answer.slice(0, 1200)}`;
    const outputSchema = {
      type: 'object',
      properties: { followUps: { type: 'array', items: { type: 'string' }, maxItems: 3 } },
      required: ['followUps']
    };
    const response = await this.postWithRetries(this.buildAskRequest(query, { stream: false, model: this.config.followupModel, outputSchema }));
    const json = await response.json();
    let items = json.followUps || json.answer?.followUps || [];
    if (typeof items === 'string') {
      items = items.split(/\n+/).map(s => s.replace(/^\s*(?:\d+[.)]|[-*])\s*/, '').trim()).filter(Boolean);
    }
    return { items: items.slice(0, 3).map(String) };
  }
}

export function parseSseLine(line) {
  if (!line.startsWith('data:')) return null;
  const raw = line.slice(5).trim();
  if (!raw || raw === '[DONE]') return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function classifyExaChunk(chunk) {
  if (chunk?.error) return { type: 'error', error: chunk.error };
  if (chunk?.tag === 'ERROR' || chunk?.tag === 'error') {
    const payload = chunk.payload || {};
    const error = payload.error || payload;
    return { type: 'error', error: { code: Number(error.code) || 502, tag: error.tag || 'EXA_ERROR', message: error.message || 'Exa reported an error' } };
  }
  const delta = chunk?.choices?.[0]?.delta?.content;
  if (typeof delta === 'string') return { type: 'delta', text: delta };
  if (Array.isArray(chunk?.citations)) return { type: 'citations', citations: chunk.citations };
  if (typeof chunk?.answer === 'string' && typeof delta !== 'string') {
    return { type: 'delta', text: chunk.answer };
  }
  return null;
}

export default ExaClient;
