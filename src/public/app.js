const state = {
  threads: [],
  threadId: null,
  messages: [],
  streaming: false,
  abortController: null,
  status: null,
  searchQuery: ''
};

const els = {
  app: document.querySelector('#app'),
  sidebar: document.querySelector('#sidebar'),
  sidebarOpen: document.querySelector('#sidebar-open'),
  sidebarClose: document.querySelector('#sidebar-close'),
  backdrop: document.querySelector('#sidebar-backdrop'),
  threadList: document.querySelector('#thread-list'),
  search: document.querySelector('#thread-search'),
  newThread: document.querySelector('#new-thread'),
  homeForm: document.querySelector('#home-form'),
  homeInput: document.querySelector('#home-input'),
  homeAsk: document.querySelector('#home-ask'),
  messages: document.querySelector('#messages'),
  empty: document.querySelector('#empty'),
  composer: document.querySelector('#composer'),
  input: document.querySelector('#ask-input'),
  askButton: document.querySelector('#ask-button'),
  threadTitle: document.querySelector('#thread-title'),
};

const template = document.querySelector('#message-template');
const citePattern = /\[(\d{1,2})\]/g;

const domain = (url) => {
  try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; }
};
const shortDate = (value) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleDateString(undefined, { month: 'short', year: 'numeric' });
};
const relativeTime = (value) => {
  const date = new Date(value);
  const diff = Date.now() - date.getTime();
  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'now';
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return shortDate(value) || date.toLocaleDateString();
};
const esc = (value) => String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

function route(question = null) {
  const params = new URLSearchParams(location.search);
  if (question) params.set('q', question);
  else params.delete('q');
  const search = params.toString();
  history.replaceState(null, '', search ? `?${search}` : location.pathname);
}

function shouldAutoScroll() {
  return window.innerHeight + window.scrollY + 120 >= document.documentElement.scrollHeight ||
    els.messages.scrollTop + els.messages.clientHeight + 140 >= els.messages.scrollHeight;
}

function scrollMessagesBottom(force = false) {
  if (!force && !shouldAutoScroll()) return;
  els.messages.scrollTop = els.messages.scrollHeight;
}

function renderAnswerText(text) {
  const paragraphs = text.split(/\n{2,}/);
  return paragraphs.map(paragraph => {
    const lines = paragraph.split('\n').map(esc).join('<br>');
    return `<p>${lines.replace(citePattern, (match, number) => `<a class="cite" data-n="${number}" href="#source-${number}">${number}</a>`) || '<br>'}</p>`;
  }).join('');
}

function sourceCard(citation, ordinal) {
  const host = domain(citation.url);
  const titleText = citation.title || host;
  const favicon = citation.favicon ? `<img class="source-favicon" src="${esc(citation.favicon)}" alt="" loading="lazy" onerror="this.remove()">` : '';
  const date = citation.published ? `<span class="source-date">${esc(shortDate(citation.published))}</span>` : '';
  const footDomain = titleText === host ? '' : `<span class="source-domain">${esc(host)}</span>`;
  const sep = footDomain && date ? '<span class="source-sep">·</span>' : '';
  const foot = favicon || footDomain || date ? `<span class="source-foot">${favicon}${footDomain}${sep}${date}</span>` : '';
  return `<a class="source" id="source-${ordinal}" href="${esc(citation.url)}" target="_blank" rel="noopener noreferrer" style="animation-delay:${Math.min(ordinal * 25, 150)}ms">
    <span class="source-num">${ordinal}</span>
    <span class="source-title">${esc(titleText)}</span>
    ${foot}
  </a>`;
}

function renderSources(container, citations) {
  container.innerHTML = citations.map((citation, index) => sourceCard(citation, index + 1)).join('');
  const block = container.closest('.answer-block');
  if (block) {
    for (const chip of block.querySelectorAll('.cite')) {
      const citation = citations[Number(chip.dataset.n) - 1];
      if (citation?.url) {
        chip.href = citation.url;
        chip.target = '_blank';
        chip.rel = 'noopener noreferrer';
      }
    }
  }
  if (citations.length > 4) {
    const hidden = citations.length - 4;
    const button = document.createElement('button');
    button.className = 'ghost source-toggle';
    button.textContent = `+${hidden} more sources`;
    button.addEventListener('click', () => {
      const expanded = container.classList.toggle('expanded');
      button.textContent = expanded ? 'Show fewer sources' : `+${hidden} more sources`;
    });
    container.appendChild(button);
  }
}

function makeTurn({ question, answer = '', citations = [], meta = '', followups = [], status = null }) {
  const node = template.content.firstElementChild.cloneNode(true);
  node.querySelector('.question').textContent = question;
  const answerEl = node.querySelector('.answer');
  answerEl.innerHTML = answer ? renderAnswerText(answer) : '<p><span class="caret"></span></p>';
  node.querySelector('.answer-meta').innerHTML = status === 'interrupted' ? '<span class="interrupted-note">stream interrupted</span>' : esc(meta);
  renderSources(node.querySelector('.sources'), citations);
  const followupsEl = node.querySelector('.followups');
  if (followups.length) {
    followupsEl.innerHTML = followups.map(item => `<button class="ghost" type="button">${esc(item)}</button>`).join('');
    followupsEl.addEventListener('click', event => {
      if (event.target.matches('.ghost')) {
        els.input.value = event.target.textContent;
        autoGrow();
        els.input.focus();
      }
    });
  }
  return node;
}

function addCopyButton(answerEl, text, citations) {
  const button = document.createElement('button');
  button.className = 'copy-answer';
  button.type = 'button';
  button.textContent = 'Copy';
  button.addEventListener('click', async () => {
    const sources = citations.map((citation, index) => `${index + 1}. ${citation.title || domain(citation.url)} — ${citation.url}`).join('\n');
    const markdown = `${text.trim()}${sources ? `\n\nSources:\n${sources}` : ''}`;
    await navigator.clipboard.writeText(markdown);
    button.textContent = 'Copied';
    setTimeout(() => { button.textContent = 'Copy'; }, 1400);
  });
  return button;
}

function clearConversation() {
  document.body.classList.remove('has-thread');
  state.threadId = null;
  state.messages = [];
  els.messages.innerHTML = '';
  els.messages.appendChild(els.empty);
  els.empty.hidden = false;
  els.threadTitle.textContent = 'New question';
  route();
}

function messageContainer() {
  let inner = els.messages.querySelector('.messages-inner');
  if (!inner) {
    document.body.classList.add('has-thread');
  els.empty.hidden = true;
    inner = document.createElement('div');
    inner.className = 'messages-inner';
    els.messages.appendChild(inner);
  }
  return inner;
}

function renderThreadList() {
  const query = state.searchQuery.trim().toLowerCase();
  const threads = query ? state.threads.filter(thread => thread.title.toLowerCase().includes(query)) : state.threads;
  const groups = [
    ['Today', thread => new Date(thread.updated_at).toDateString() === new Date().toDateString()],
    ['Yesterday', thread => {
      const yesterday = new Date(Date.now() - 86400000).toDateString();
      return new Date(thread.updated_at).toDateString() === yesterday;
    }],
    ['This week', thread => Date.now() - Date.parse(thread.updated_at) < 7 * 86400000],
    ['Older', () => true]
  ];
  const html = [];
  const used = new Set();
  for (const [label, matcher] of groups) {
    const items = threads.filter(thread => !used.has(thread.id) && matcher(thread));
    if (!items.length) continue;
    items.forEach(thread => used.add(thread.id));
    html.push(`<div class="thread-group-label">${label}</div>`);
    for (const thread of items) {
      html.push(`<button class="thread-item${thread.id === state.threadId ? ' active' : ''}" data-id="${esc(thread.id)}">
        <span class="thread-item-title">${esc(thread.title)}</span>
        <span class="thread-item-meta">${relativeTime(thread.updated_at)}</span>
        <span class="thread-item-delete" role="button" tabindex="0" data-delete="${esc(thread.id)}">delete</span>
        <span class="thread-item-confirm" hidden data-confirm="${esc(thread.id)}">Delete? <span class="confirm-yes" data-yes="${esc(thread.id)}">yes</span> / <span data-no="${esc(thread.id)}">no</span></span>
      </button>`);
    }
  }
  els.threadList.innerHTML = threads.length ? html.join('') : '<div class="thread-empty">No questions yet.</div>';
}

async function loadThreads() {
  const response = await fetch('/api/threads');
  const data = await response.json();
  state.threads = data.threads || [];
  renderThreadList();
}

async function loadStatus() {
  const response = await fetch('/api/status');
  state.status = await response.json();
}

async function openThread(id, { push = false } = {}) {
  const response = await fetch(`/api/threads/${encodeURIComponent(id)}`);
  if (!response.ok) { clearConversation(); return; }
  const { thread, messages } = await response.json();
  state.threadId = id;
  state.messages = messages;
  document.body.classList.add('has-thread');
  els.empty.hidden = true;
  els.messages.innerHTML = '';
  const inner = document.createElement('div');
  inner.className = 'messages-inner';
  for (let i = 0; i < messages.length; i += 2) {
    const question = messages[i];
    const answer = messages[i + 1];
    if (question.role !== 'question') continue;
    if (answer && answer.role === 'answer') {
      const turn = makeTurn({
        question: question.content,
        answer: answer.content,
        citations: answer.citations || [],
        meta: `${esc(answer.model || 'exa')} · ${(answer.citations || []).length} sources`,
        status: question.status
      });
      const metaEl = turn.querySelector('.answer-meta');
      metaEl.appendChild(addCopyButton(turn.querySelector('.answer'), answer.content, answer.citations || []));
      inner.appendChild(turn);
    } else {
      inner.appendChild(makeTurn({ question: question.content, answer: '', status: question.status }));
    }
  }
  els.messages.appendChild(inner);
  els.threadTitle.textContent = thread.title;
  if (push) history.pushState({ threadId: id }, '', `/t/${id}`);
  else history.replaceState({ threadId: id }, '', `/t/${id}`);
  renderThreadList();
  closeSidebar();
  els.messages.scrollTop = 0;
}

async function createThread(question) {
  const response = await fetch('/api/threads', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ question }) });
  if (!response.ok) throw new Error('Could not create thread');
  const data = await response.json();
  state.threads.unshift(data.thread);
  return data.thread.id;
}

async function ask(question) {
  if (state.streaming || !question.trim()) return;
  const threadId = state.threadId || await createThread(question);
  state.streaming = true;
  state.abortController = new AbortController();
  els.composer?.classList.add('streaming');
  els.askButton.setAttribute('aria-label', 'Stop answering');
  document.body.classList.add('has-thread');
  els.empty.hidden = true;
  if (els.homeInput) els.homeInput.value = '';
  route(question);

  const inner = messageContainer();
  const turn = makeTurn({ question });
  inner.appendChild(turn);
  const answerEl = turn.querySelector('.answer');
  const metaEl = turn.querySelector('.answer-meta');
  const sourcesEl = turn.querySelector('.sources');
  const followupsEl = turn.querySelector('.followups');
  const started = performance.now();
  let text = '';
  let citations = [];
  let sawError = false;
  scrollMessagesBottom(true);

  const appendText = (chunk) => {
    text += chunk;
    answerEl.innerHTML = `${renderAnswerText(text)}<span class="caret"></span>`;
    scrollMessagesBottom();
  };

  try {
    const response = await fetch(`/api/threads/${encodeURIComponent(threadId)}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ question }),
      signal: state.abortController.signal
    });
    if (!response.ok || !response.body) {
      const data = await response.json().catch(() => ({}));
      throw Object.assign(new Error(data.error || 'Delphi could not start the answer'), { data });
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let boundary;
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const event = block.match(/^event: (.*)$/m)?.[1];
        const raw = block.match(/^data: (.*)$/m)?.[1];
        if (!event || !raw) continue;
        const data = JSON.parse(raw);
        if (event === 'delta') appendText(data.text || '');
        else if (event === 'citations') {
          citations = data.items || [];
          renderSources(sourcesEl, citations);
        } else if (event === 'followups') {
          followupsEl.innerHTML = (data.items || []).map(item => `<button class="ghost" type="button">${esc(item)}</button>`).join('');
          followupsEl.addEventListener('click', event => {
            if (event.target.matches('.ghost')) {
              els.input.value = event.target.textContent;
              autoGrow();
              els.input.focus();
            }
          });
        } else if (event === 'error') {
          sawError = true;
          const card = document.createElement('div');
          card.className = 'error-card';
          card.innerHTML = `<strong>Delphi couldn’t finish this answer</strong>${esc(data.message || 'Exa could not complete this request. Try again in a moment.')}`;
          answerEl.after(card);
        } else if (event === 'interrupted') {
          const note = document.createElement('span');
          note.className = 'interrupted-note';
          note.textContent = 'stream interrupted';
          metaEl.prepend(note);
        }
      }
    }
    answerEl.innerHTML = renderAnswerText(text);
    const elapsed = ((performance.now() - started) / 1000).toFixed(1);
    metaEl.textContent = `exa · ${citations.length} sources · ${elapsed}s`;
    metaEl.appendChild(addCopyButton(answerEl, text, citations));
    state.threadId = threadId;
    await Promise.all([loadThreads(), loadStatus()]);
    const thread = state.threads.find(item => item.id === threadId);
    els.threadTitle.textContent = thread?.title || question.slice(0, 60);

    history.replaceState({ threadId }, '', `/t/${threadId}`);
    renderThreadList();
  } catch (error) {
    if (error.name === 'AbortError') {
      answerEl.innerHTML = renderAnswerText(text);
      metaEl.innerHTML = '<span class="interrupted-note">stream interrupted</span>';
    } else {
      const card = document.createElement('div');
      card.className = 'error-card';
      card.innerHTML = `<strong>Delphi couldn’t answer</strong>${esc(error.message)}`;
      answerEl.after(card);
      els.input.value = question;
      autoGrow();
    }
  } finally {
    state.streaming = false;
    state.abortController = null;
    els.composer?.classList.remove('streaming');
    els.askButton.setAttribute('aria-label', 'Ask');
    els.input.value = '';
    autoGrow();
    els.input.focus();
  }
}

function autoGrow() {
  if (els.input) {
    els.input.style.height = 'auto';
    els.input.style.height = `${Math.min(els.input.scrollHeight, 160)}px`;
  }
  homeAutoGrow();
}

function openSidebar() {
  document.body.classList.add('sidebar-open');
  els.backdrop.hidden = false;
  els.search.focus();
}
function closeSidebar() {
  document.body.classList.remove('sidebar-open');
  els.backdrop.hidden = true;
}

const homeAutoGrow = () => {
  if (!els.homeInput) return;
  els.homeInput.style.height = 'auto';
  els.homeInput.style.height = `${Math.min(els.homeInput.scrollHeight, 220)}px`;
};
if (els.homeForm) {
  els.homeInput.addEventListener('input', homeAutoGrow);
  els.homeInput.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      const question = els.homeInput.value.trim();
      if (question) ask(question);
    }
  });
  els.homeForm.addEventListener('submit', event => {
    event.preventDefault();
    const question = els.homeInput.value.trim();
    if (question) ask(question);
  });
}

els.composer.addEventListener('submit', event => {
  event.preventDefault();
  const question = els.input.value.trim();
  if (question) ask(question);
});
els.input.addEventListener('input', autoGrow);
els.input.addEventListener('keydown', event => {
  if (event.key === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    const question = els.input.value.trim();
    if (question) ask(question);
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && state.streaming) {
    event.preventDefault();
    state.abortController?.abort();
  }
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
    event.preventDefault();
    clearConversation();
    els.input.focus();
  }
  const activeTag = document.activeElement?.tagName || '';
  if (event.key === '/' && activeTag !== 'INPUT' && activeTag !== 'TEXTAREA') {
    event.preventDefault();
    els.input.focus();
  }
});
els.newThread.addEventListener('click', () => {
  clearConversation();
  els.input.focus();
  closeSidebar();
});
els.sidebarOpen.addEventListener('click', openSidebar);
els.sidebarClose.addEventListener('click', closeSidebar);
els.backdrop.addEventListener('click', closeSidebar);
els.search.addEventListener('input', () => {
  state.searchQuery = els.search.value;
  renderThreadList();
});
els.search.form?.addEventListener('submit', event => event.preventDefault());
els.threadList.addEventListener('click', async event => {
  const yes = event.target.closest('[data-yes]');
  const del = event.target.closest('[data-delete]');
  const no = event.target.closest('[data-no]');
  if (yes) {
    const id = yes.dataset.yes;
    await fetch(`/api/threads/${encodeURIComponent(id)}`, { method: 'DELETE' });
    state.threads = state.threads.filter(thread => thread.id !== id);
    if (state.threadId === id) clearConversation();
    renderThreadList();
    loadStatus();
    return;
  }
  if (no) {
    els.threadList.querySelector(`[data-confirm="${CSS.escape(no.dataset.no)}"]`).hidden = true;
    return;
  }
  if (del) {
    if (del.tagName === 'SPAN') {
      els.threadList.querySelector(`[data-confirm="${CSS.escape(del.dataset.delete)}"]`).hidden = false;
    }
    return;
  }
  const item = event.target.closest('.thread-item');
  if (item) openThread(item.dataset.id, { push: true });
});
els.threadList.addEventListener('keydown', event => {
  if ((event.key === 'Enter' || event.key === ' ') && event.target.dataset.delete) {
    event.preventDefault();
    els.threadList.querySelector(`[data-confirm="${CSS.escape(event.target.dataset.delete)}"]`).hidden = false;
  }
});

window.addEventListener('popstate', () => {
  const id = location.pathname.match(/^\/t\/([^/]+)$/)?.[1];
  if (id) openThread(id);
  else clearConversation();
});

(async function boot() {
  await Promise.all([loadThreads(), loadStatus()]);
  const id = location.pathname.match(/^\/t\/([^/]+)$/)?.[1];
  if (id) await openThread(id);
  const params = new URLSearchParams(location.search);
  const askNow = (params.get('ask') || '').trim();
  const question = params.get('q');
  if (askNow) {
    history.replaceState(null, '', location.pathname);
    await ask(askNow);
  } else if (question) {
    els.input.value = question;
    autoGrow();
    els.input.focus();
  }
  setInterval(loadStatus, 60_000);
})();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    Promise.resolve(navigator.serviceWorker.register('/sw.js')).catch(() => {});
  });
}
