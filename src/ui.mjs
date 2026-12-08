/**
 * Standalone Dark-Mode Web Console for Hippocampus (/).
 * Supports both Cloudflare Access sessions (when HIPPO_TRUST_CF_ACCESS=1) and
 * standalone Bearer token login (kept in sessionStorage only — never persisted to disk).
 */

function escapeHtml(str = '') {
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function renderConsoleHtml({ name = 'Hippocampus', trustCfAccess = false } = {}) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(name)} — Context, Ideas &amp; Work Orders Hub</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: #0d1117;
      color: #e6edf3;
      line-height: 1.45;
    }
    .wrap { max-width: 1180px; margin: 0 auto; padding: 18px 16px 48px; }
    header {
      display: flex; align-items: center; justify-content: space-between;
      gap: 12px; flex-wrap: wrap;
      border-bottom: 1px solid #21262d; padding-bottom: 12px; margin-bottom: 14px;
    }
    h1 { margin: 0; font-size: 20px; display: flex; align-items: center; gap: 8px; }
    .pill {
      display: inline-flex; align-items: center; gap: 6px;
      padding: 3px 10px; border-radius: 999px;
      background: #161b22; border: 1px solid #30363d; color: #c9d1d9; font-size: 12px;
    }
    .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 14px; align-items: center; }
    button, input, select, textarea {
      font: inherit; color: #e6edf3; background: #161b22;
      border: 1px solid #30363d; border-radius: 8px; padding: 7px 11px;
    }
    button { cursor: pointer; }
    button:hover { border-color: #58a6ff; }
    button.primary { background: #1f6feb; border-color: #388bfd; color: #fff; font-weight: 600; }
    button.tab.active { background: #1f6feb33; border-color: #58a6ff; color: #79c0ff; font-weight: 600; }
    .toolbar { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; margin-bottom: 12px; }
    .toolbar input[type="search"] { flex: 1; min-width: 220px; }
    .list { display: flex; flex-direction: column; gap: 10px; }
    .card {
      background: #161b22; border: 1px solid #30363d; border-radius: 10px;
      padding: 12px 14px; display: flex; flex-direction: column; gap: 6px;
    }
    .card-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
    .card-title { font-weight: 600; font-size: 14.5px; color: #f0f6fc; }
    .meta { display: flex; gap: 6px; flex-wrap: wrap; align-items: center; font-size: 11.5px; color: #8b949e; }
    .tag {
      font-size: 11px; padding: 1px 7px; border-radius: 999px;
      background: #0d1117; border: 1px solid #30363d; color: #9ecbff;
    }
    .kind-badge {
      font-size: 11px; padding: 1px 8px; border-radius: 999px;
      background: #1f2937; border: 1px solid #4b5563; color: #e5e7eb; font-weight: 600;
    }
    .body { font-size: 13px; color: #c9d1d9; white-space: pre-wrap; word-break: break-word; }
    .empty {
      padding: 28px; text-align: center; color: #8b949e;
      border: 1px dashed #30363d; border-radius: 10px; font-size: 13px;
    }
    .banner {
      padding: 9px 12px; border-radius: 8px; margin-bottom: 12px; font-size: 12.5px; display: none;
    }
    .banner.err { display: block; background: #2c1215; border: 1px solid #f85149; color: #ffb4ae; }
    .banner.ok { display: block; background: #0f291a; border: 1px solid #2ea043; color: #86efac; }
    .auth-box {
      max-width: 460px; margin: 48px auto; padding: 20px;
      background: #161b22; border: 1px solid #30363d; border-radius: 12px;
      display: none; flex-direction: column; gap: 10px;
    }
    .auth-box.open { display: flex; }
    .modal-bg {
      position: fixed; inset: 0; background: rgba(1,4,9,0.72);
      display: none; align-items: center; justify-content: center; padding: 16px; z-index: 50;
    }
    .modal-bg.open { display: flex; }
    .modal {
      width: 100%; max-width: 560px; background: #161b22;
      border: 1px solid #30363d; border-radius: 12px; padding: 16px;
      display: flex; flex-direction: column; gap: 10px;
    }
    .modal label { display: flex; flex-direction: column; gap: 4px; font-size: 12px; color: #8b949e; }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: #79c0ff; }
    a { color: #58a6ff; text-decoration: none; }
    a:hover { text-decoration: underline; }
  </style>
</head>
<body>
  <div class="wrap">
    <header>
      <div>
        <h1>🧠 ${escapeHtml(name)}</h1>
        <div class="meta" style="margin-top:4px">
          <span class="pill" id="stat-entries">Entries: —</span>
          <span class="pill" id="stat-ideas">Ideas: —</span>
          <span class="pill" id="stat-orders">Orders: —</span>
          <span class="pill">MCP: <code>/mcp</code></span>
        </div>
      </div>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button id="refresh-btn" type="button">🔄 Refresh</button>
        <button id="auth-btn" type="button" style="display:none">🔑 Set Token</button>
      </div>
    </header>

    <div id="banner" class="banner"></div>

    <div id="auth-box" class="auth-box">
      <strong style="font-size:15px">🔑 Sign in with Hippocampus Bearer Token</strong>
      <div style="font-size:12.5px;color:#8b949e">
        Paste your <code>HIPPO_ADMIN_TOKEN</code>, <code>HIPPO_AGENT_TOKEN</code>, or <code>HIPPO_READ_TOKEN</code>. Stored only in this tab's <code>sessionStorage</code>.
      </div>
      <input id="token-input" type="password" placeholder="hippo_..." autocomplete="off" />
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <button id="token-save-btn" class="primary" type="button">Connect</button>
      </div>
    </div>

    <main id="app" style="display:none">
      <div class="tabs">
        <button class="tab active" data-tab="entries" type="button">📰 Context &amp; News</button>
        <button class="tab" data-tab="ideas" type="button">💡 Ideas</button>
        <button class="tab" data-tab="orders" type="button">📋 Work Orders</button>
        <button id="new-item-btn" class="primary" type="button" style="margin-left:auto">＋ New Entry</button>
      </div>

      <section id="panel-entries">
        <div class="toolbar">
          <input id="entries-q" type="search" placeholder="Full-text search context, news, tags, sources..." />
          <select id="entries-kind">
            <option value="">All kinds</option>
            <option value="context">context</option>
            <option value="news">news</option>
            <option value="note">note</option>
            <option value="signal">signal</option>
            <option value="reference">reference</option>
          </select>
          <input id="entries-ns" type="text" placeholder="Namespace (optional)" style="width:160px" />
          <button id="entries-search-btn" type="button">Search</button>
        </div>
        <div id="entries-list" class="list"></div>
      </section>

      <section id="panel-ideas" style="display:none">
        <div class="toolbar">
          <select id="ideas-status">
            <option value="inbox">Inbox</option>
            <option value="routed">Routed</option>
            <option value="archived">Archived</option>
            <option value="all">All</option>
          </select>
        </div>
        <div id="ideas-list" class="list"></div>
      </section>

      <section id="panel-orders" style="display:none">
        <div class="toolbar">
          <input id="orders-worker" type="text" placeholder="Filter by worker_slug..." style="width:200px" />
          <select id="orders-status">
            <option value="all">All statuses</option>
            <option value="queued,claimed,in_progress,waiting_operator">Open</option>
            <option value="queued">Queued</option>
            <option value="in_progress">In Progress</option>
            <option value="completed">Completed</option>
          </select>
          <button id="orders-filter-btn" type="button">Filter</button>
        </div>
        <div id="orders-list" class="list"></div>
      </section>
    </main>
  </div>

  <div id="create-modal" class="modal-bg">
    <form id="create-form" class="modal">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <strong id="modal-title" style="font-size:15px">New Entry</strong>
        <button id="modal-close" type="button">✕</button>
      </div>
      <div id="modal-fields" style="display:flex;flex-direction:column;gap:8px"></div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:4px">
        <button id="modal-cancel" type="button">Cancel</button>
        <button class="primary" type="submit">Save</button>
      </div>
    </form>
  </div>

  <script>
    const TRUST_CF = ${trustCfAccess ? 'true' : 'false'};
    let activeTab = 'entries';

    function esc(s) {
      return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
    }
    function getToken() { return sessionStorage.getItem('hippo_token') || ''; }
    function setBanner(kind, msg) {
      const el = document.getElementById('banner');
      if (!msg) { el.className = 'banner'; el.textContent = ''; return; }
      el.className = 'banner ' + kind;
      el.textContent = msg;
    }
    async function api(path, opts = {}) {
      const headers = { Accept: 'application/json', ...(opts.headers || {}) };
      const tok = getToken();
      if (tok) headers.Authorization = 'Bearer ' + tok;
      if (opts.body && !headers['Content-Type']) headers['Content-Type'] = 'application/json';
      const res = await fetch(path, { ...opts, headers });
      if (res.status === 401 || res.status === 403) {
        document.getElementById('app').style.display = 'none';
        document.getElementById('auth-box').classList.add('open');
        throw new Error('Authentication required (HTTP ' + res.status + ')');
      }
      const data = await res.json().catch(() => ({ ok: false, error: 'HTTP ' + res.status }));
      if (!res.ok || data.ok === false) throw new Error(data.error || ('HTTP ' + res.status));
      return data;
    }

    async function loadSummary() {
      const s = await api('/api/summary');
      document.getElementById('stat-entries').textContent = 'Entries: ' + (s.entries?.total ?? 0);
      document.getElementById('stat-ideas').textContent = 'Ideas inbox: ' + (s.ideas?.inboxCount ?? 0);
      document.getElementById('stat-orders').textContent = 'Orders: ' + (s.orderbook?.totalActive ?? 0) + ' active · ' + (s.orderbook?.totalQueued ?? 0) + ' queued';
    }

    async function loadEntries() {
      const q = document.getElementById('entries-q').value.trim();
      const kind = document.getElementById('entries-kind').value;
      const ns = document.getElementById('entries-ns').value.trim();
      const qs = new URLSearchParams();
      if (q) qs.set('q', q);
      if (kind) qs.set('kind', kind);
      if (ns) qs.set('namespace', ns);
      const data = await api('/api/entries?' + qs.toString());
      const box = document.getElementById('entries-list');
      if (!data.entries.length) {
        box.innerHTML = '<div class="empty">No entries matched. Post via <code>POST /api/entries/ingest</code>, <code>/mcp</code>, or <strong>＋ New Entry</strong>.</div>';
        return;
      }
      box.innerHTML = data.entries.map((e) => {
        const tags = (e.tags || []).map((t) => '<span class="tag">' + esc(t) + '</span>').join('');
        const link = e.url ? '<a href="' + esc(e.url) + '" target="_blank" rel="noopener noreferrer">↗ source</a>' : '';
        return '<div class="card">'
          + '<div class="card-head"><div class="card-title">' + esc(e.title) + '</div><div class="meta"><span class="kind-badge">' + esc(e.kind) + '</span><span>' + esc(e.namespace) + '</span></div></div>'
          + (e.body ? '<div class="body">' + esc(e.body) + '</div>' : '')
          + '<div class="meta"><span>' + esc(e.id) + '</span><span>source: ' + esc(e.source) + '</span><span>' + esc(e.created_at) + '</span>' + link + tags + '</div>'
          + '</div>';
      }).join('');
    }

    async function loadIdeas() {
      const st = document.getElementById('ideas-status').value;
      const data = await api('/api/ideas?status=' + encodeURIComponent(st));
      const box = document.getElementById('ideas-list');
      if (!data.ideas.length) {
        box.innerHTML = '<div class="empty">No ideas in this view.</div>';
        return;
      }
      box.innerHTML = data.ideas.map((i) => '<div class="card">'
        + '<div class="card-head"><div class="card-title">' + esc(i.title) + '</div><span class="kind-badge">' + esc(i.status) + '</span></div>'
        + (i.notes ? '<div class="body">' + esc(i.notes) + '</div>' : '')
        + '<div class="meta"><span>' + esc(i.id) + '</span><span>source: ' + esc(i.source) + '</span>' + (i.routed_worker_slug ? '<span>→ ' + esc(i.routed_worker_slug) + '</span>' : '') + '<span>' + esc(i.created_at) + '</span></div>'
        + '</div>').join('');
    }

    async function loadOrders() {
      const w = document.getElementById('orders-worker').value.trim();
      const st = document.getElementById('orders-status').value;
      const qs = new URLSearchParams();
      if (w) qs.set('worker_slug', w);
      if (st) qs.set('status', st);
      const data = await api('/api/orders?' + qs.toString());
      const box = document.getElementById('orders-list');
      if (!data.orders.length) {
        box.innerHTML = '<div class="empty">No work orders matched.</div>';
        return;
      }
      box.innerHTML = data.orders.map((o) => '<div class="card">'
        + '<div class="card-head"><div class="card-title">P' + esc(o.priority) + ' · ' + esc(o.title) + '</div><div class="meta"><span class="kind-badge">' + esc(o.status) + '</span><code>' + esc(o.worker_slug) + '</code></div></div>'
        + (o.result_summary ? '<div class="body">' + esc(o.result_summary) + '</div>' : '')
        + '<div class="meta"><span>' + esc(o.id) + '</span><span>' + esc(o.created_at) + '</span>' + (o.external_ref ? '<span>ref: ' + esc(o.external_ref) + '</span>' : '') + '</div>'
        + '</div>').join('');
    }

    async function refreshAll() {
      setBanner('', '');
      try {
        await loadSummary();
        document.getElementById('auth-box').classList.remove('open');
        document.getElementById('app').style.display = 'block';
        if (!TRUST_CF) document.getElementById('auth-btn').style.display = 'inline-block';
        if (activeTab === 'entries') await loadEntries();
        else if (activeTab === 'ideas') await loadIdeas();
        else await loadOrders();
      } catch (err) {
        if (!document.getElementById('auth-box').classList.contains('open')) {
          setBanner('err', err.message || String(err));
        }
      }
    }

    function openCreateModal() {
      const titleEl = document.getElementById('modal-title');
      const fieldsEl = document.getElementById('modal-fields');
      if (activeTab === 'entries') {
        titleEl.textContent = 'New Context / News Entry';
        fieldsEl.innerHTML = '<label>Kind<input name="kind" value="context" placeholder="news, context, note, signal" /></label>'
          + '<label>Title<input name="title" required /></label>'
          + '<label>Body<textarea name="body" rows="4"></textarea></label>'
          + '<label>URL (optional)<input name="url" placeholder="https://..." /></label>'
          + '<label>Tags (comma-separated)<input name="tags" placeholder="ai, infra" /></label>'
          + '<label>Namespace<input name="namespace" value="default" /></label>';
      } else if (activeTab === 'ideas') {
        titleEl.textContent = 'New Idea';
        fieldsEl.innerHTML = '<label>Title<input name="title" required /></label>'
          + '<label>Notes<textarea name="notes" rows="4"></textarea></label>'
          + '<label>Tags (comma-separated)<input name="tags" /></label>';
      } else {
        titleEl.textContent = 'New Work Order';
        fieldsEl.innerHTML = '<label>Worker Slug<input name="worker_slug" required placeholder="e.g. api-core" /></label>'
          + '<label>Title<input name="title" required /></label>'
          + '<label>Priority (0-3)<input name="priority" type="number" min="0" max="3" value="2" /></label>';
      }
      document.getElementById('create-modal').classList.add('open');
    }

    document.querySelectorAll('.tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.dataset.tab;
        document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b === btn));
        document.getElementById('panel-entries').style.display = activeTab === 'entries' ? 'block' : 'none';
        document.getElementById('panel-ideas').style.display = activeTab === 'ideas' ? 'block' : 'none';
        document.getElementById('panel-orders').style.display = activeTab === 'orders' ? 'block' : 'none';
        document.getElementById('new-item-btn').textContent = activeTab === 'entries' ? '＋ New Entry' : (activeTab === 'ideas' ? '＋ New Idea' : '＋ New Order');
        refreshAll();
      });
    });

    document.getElementById('refresh-btn').addEventListener('click', refreshAll);
    document.getElementById('entries-search-btn').addEventListener('click', loadEntries);
    document.getElementById('entries-q').addEventListener('keydown', (e) => { if (e.key === 'Enter') loadEntries(); });
    document.getElementById('ideas-status').addEventListener('change', loadIdeas);
    document.getElementById('orders-filter-btn').addEventListener('click', loadOrders);
    document.getElementById('new-item-btn').addEventListener('click', openCreateModal);
    document.getElementById('modal-close').addEventListener('click', () => document.getElementById('create-modal').classList.remove('open'));
    document.getElementById('modal-cancel').addEventListener('click', () => document.getElementById('create-modal').classList.remove('open'));
    document.getElementById('auth-btn').addEventListener('click', () => {
      document.getElementById('auth-box').classList.add('open');
      document.getElementById('token-input').focus();
    });
    document.getElementById('token-save-btn').addEventListener('click', () => {
      const val = document.getElementById('token-input').value.trim();
      if (val) sessionStorage.setItem('hippo_token', val);
      document.getElementById('token-input').value = '';
      refreshAll();
    });

    document.getElementById('create-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const fd = new FormData(e.target);
      const body = Object.fromEntries(fd.entries());
      try {
        if (activeTab === 'entries') await api('/api/entries', { method: 'POST', body: JSON.stringify(body) });
        else if (activeTab === 'ideas') await api('/api/ideas', { method: 'POST', body: JSON.stringify(body) });
        else await api('/api/orders', { method: 'POST', body: JSON.stringify(body) });
        document.getElementById('create-modal').classList.remove('open');
        setBanner('ok', 'Saved.');
        await refreshAll();
      } catch (err) {
        setBanner('err', err.message || String(err));
      }
    });

    if (TRUST_CF || getToken()) {
      refreshAll();
    } else {
      document.getElementById('auth-box').classList.add('open');
    }
  </script>
</body>
</html>`;
}
