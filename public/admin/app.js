const state = {
  tab: 'overview',
  visibility: 'all',
  search: '',
  publicBaseUrl: window.location.origin,
  availableScopes: [],
  revealedKeys: new Map(),
};

const $ = (id) => document.getElementById(id);

function fmtBytes(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return `${(bytes / 1024 ** i).toFixed(i === 0 ? 0 : 2)} ${units[i]}`;
}

function fmtUptime(sec) {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  return `${d}d ${h}h ${m}m`;
}

function showToast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(showToast.timer);
  showToast.timer = setTimeout(() => el.classList.add('hidden'), 2400);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'same-origin',
    ...opts,
  });
  if (res.status === 401 && !url.endsWith('/login')) {
    showLogin();
    throw new Error('Session expired');
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

function showLogin() {
  $('app-view').classList.add('hidden');
  $('login-view').classList.remove('hidden');
}

function showApp(username) {
  $('admin-user-label').textContent = username;
  $('login-view').classList.add('hidden');
  $('app-view').classList.remove('hidden');
}

async function copyText(text, label = 'Copied') {
  await navigator.clipboard.writeText(text);
  showToast(label);
}

async function loadOverview() {
  const data = await api('/admin/api/stats');
  state.publicBaseUrl = data.publicBaseUrl;
  const { server, media, activeKeys, daily } = data;
  const diskPct = server.disk.totalBytes
    ? Math.round((server.disk.usedBytes / server.disk.totalBytes) * 100)
    : 0;
  const memPct = server.memory.totalBytes
    ? Math.round((server.memory.usedBytes / server.memory.totalBytes) * 100)
    : 0;

  $('stats-grid').innerHTML = `
    <div class="stat-card">
      <div class="stat-label">Total Assets</div>
      <div class="stat-value">${media.totalAssets}</div>
      <div class="stat-sub">${media.publicCount} public (${fmtBytes(media.publicBytes)}) &bull; ${media.privateCount} private (${fmtBytes(media.privateBytes)})</div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Disk Storage (${diskPct}%)</div>
      <div class="stat-value">${fmtBytes(server.disk.freeBytes)} free</div>
      <div class="stat-sub">${fmtBytes(server.disk.usedBytes)} / ${fmtBytes(server.disk.totalBytes)}</div>
      <div class="bar-track"><div class="bar-fill" style="width:${diskPct}%"></div></div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Server Memory (${memPct}%)</div>
      <div class="stat-value">${fmtBytes(server.memory.freeBytes)} free</div>
      <div class="stat-sub">Process RSS: ${fmtBytes(server.memory.processRssBytes)} &bull; ${server.cpus} vCPU (${server.arch})</div>
      <div class="bar-track"><div class="bar-fill" style="width:${memPct}%"></div></div>
    </div>
    <div class="stat-card">
      <div class="stat-label">Active API Keys &amp; Uptime</div>
      <div class="stat-value">${activeKeys} keys</div>
      <div class="stat-sub">Load: ${server.loadAvg.map((n) => n.toFixed(2)).join(', ')} &bull; Up ${fmtUptime(server.uptimeSeconds)}</div>
    </div>
  `;

  $('daily-tbody').innerHTML = daily.length
    ? daily
        .map(
          (row) => `
      <tr>
        <td class="mono">${row.day}</td>
        <td>${row.uploads}</td>
        <td>${fmtBytes(row.upload_bytes)}</td>
        <td>${row.private_reads}</td>
        <td>${fmtBytes(row.private_read_bytes)}</td>
        <td>${row.deletes}</td>
      </tr>`,
        )
        .join('')
    : '<tr><td colspan="6" class="muted">No activity recorded yet.</td></tr>';
}

async function loadMedia() {
  const qs = new URLSearchParams({
    visibility: state.visibility,
    search: state.search,
    limit: '60',
  });
  const data = await api(`/admin/api/assets?${qs}`);
  const grid = $('media-grid');
  const empty = $('media-empty');

  if (!data.resources.length) {
    grid.innerHTML = '';
    empty.classList.remove('hidden');
    return;
  }
  empty.classList.add('hidden');
  grid.innerHTML = data.resources
    .map((item) => {
      const displayUrl = item.publicUrl || item.apiUrl;
      return `
    <div class="media-card">
      <div class="media-thumb-wrap">
        <span class="badge ${item.visibility === 'public' ? 'badge-public' : 'badge-private'}">${item.visibility}</span>
        <img src="${item.previewUrl}" alt="${item.key}" loading="lazy" />
      </div>
      <div class="media-body">
        <div class="media-key">${item.key}</div>
        <div class="media-meta">${item.format.toUpperCase()} &bull; ${item.width}x${item.height} &bull; ${fmtBytes(item.bytes)}</div>
        <div class="url-row">
          <input class="url-input" type="text" readonly value="${displayUrl}" onclick="this.select()" />
          <button class="btn btn-secondary btn-sm" data-copy="${displayUrl}" data-label="Image URL copied">Copy</button>
        </div>
        <div class="media-actions">
          ${
            item.publicUrl
              ? `<a class="btn btn-ghost btn-sm" href="${item.publicUrl}" target="_blank" rel="noopener">Open</a>`
              : `<button class="btn btn-secondary btn-sm" data-sign-asset="${item.key}">Copy Signed URL</button>`
          }
          <button class="btn btn-ghost btn-sm" data-copy="${item.key}" data-label="Key copied">Copy Key</button>
          <button class="btn btn-danger btn-sm" data-del-asset="${item.key}">Delete</button>
        </div>
      </div>
    </div>`;
    })
    .join('');
}

async function loadKeys() {
  const data = await api('/admin/api/keys');
  state.availableScopes = data.availableScopes;
  renderScopesCheckboxes();

  $('keys-tbody').innerHTML = data.keys
    .map((k) => {
      const revealed = state.revealedKeys.get(k.id);
      return `
      <tr>
        <td><strong>${k.name}</strong></td>
        <td class="mono">${revealed || k.key_prefix}</td>
        <td>${k.scopes.map((s) => `<span class="badge badge-scope">${s}</span>`).join('')}</td>
        <td class="muted small">${k.last_used_at ? new Date(k.last_used_at).toLocaleString() : 'Never'}</td>
        <td>${k.active ? '<span class="badge badge-public">Active</span>' : '<span class="badge badge-private">Revoked</span>'}</td>
        <td>
          <div class="media-actions">
            <button class="btn btn-secondary btn-sm" data-reveal-key="${k.id}">${revealed ? 'Copy' : 'Reveal & Copy'}</button>
            <button class="btn btn-ghost btn-sm" data-toggle-key="${k.id}" data-active="${k.active}">${k.active ? 'Disable' : 'Enable'}</button>
            <button class="btn btn-danger btn-sm" data-del-key="${k.id}">Delete</button>
          </div>
        </td>
      </tr>`;
    })
    .join('');

  $('snippets-box').textContent = `# Public upload (returns CDN URL)
curl -X POST ${state.publicBaseUrl}/upload \\
  -H "x-api-key: <YOUR_API_KEY>" \\
  -F "file=@photo.jpg"

# Private keyed upload (JPEG for welcome-project receipts)
curl -X PUT "${state.publicBaseUrl}/api/v1/private/assets/prod/receipt/sample-1?format=jpeg" \\
  -H "x-api-key: <YOUR_API_KEY>" \\
  -F "file=@receipt.png"

# Private authenticated read
curl -H "x-api-key: <YOUR_API_KEY>" \\
  "${state.publicBaseUrl}/api/v1/private/assets/prod/receipt/sample-1" --output receipt.jpg`;
}

function renderScopesCheckboxes() {
  $('scopes-list').innerHTML = state.availableScopes
    .map(
      (scope) => `
    <label class="scope-check">
      <input type="checkbox" name="scopes" value="${scope}" checked />
      <span>${scope}</span>
    </label>`,
    )
    .join('');
}

async function refreshCurrentTab() {
  if (state.tab === 'overview') await loadOverview();
  else if (state.tab === 'media') await loadMedia();
  else if (state.tab === 'keys') await loadKeys();
}

function switchTab(tab) {
  state.tab = tab;
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === tab);
  });
  document.querySelectorAll('.tab-panel').forEach((panel) => {
    panel.classList.toggle('hidden', panel.id !== `tab-${tab}`);
  });
  $('page-title').textContent =
    tab === 'overview' ? 'Overview' : tab === 'media' ? 'Media Library' : 'API Keys';
  refreshCurrentTab().catch((err) => showToast(err.message));
}

// Event bindings
$('login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('login-error').classList.add('hidden');
  try {
    const data = await api('/admin/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: $('login-username').value.trim(),
        password: $('login-password').value,
      }),
    });
    $('login-password').value = '';
    showApp(data.username);
    await refreshCurrentTab();
  } catch (err) {
    $('login-error').textContent = err.message;
    $('login-error').classList.remove('hidden');
  }
});

$('logout-btn').addEventListener('click', async () => {
  await api('/admin/api/logout', { method: 'POST' }).catch(() => {});
  state.revealedKeys.clear();
  showLogin();
});

$('refresh-btn').addEventListener('click', () => refreshCurrentTab().catch((e) => showToast(e.message)));

document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => switchTab(btn.dataset.tab));
});

$('visibility-filter').addEventListener('click', (e) => {
  const btn = e.target.closest('[data-vis]');
  if (!btn) return;
  state.visibility = btn.dataset.vis;
  document.querySelectorAll('#visibility-filter .seg-btn').forEach((b) => b.classList.toggle('active', b === btn));
  loadMedia().catch((err) => showToast(err.message));
});

let searchTimer;
$('media-search').addEventListener('input', (e) => {
  state.search = e.target.value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => loadMedia().catch((err) => showToast(err.message)), 220);
});

document.body.addEventListener('click', async (e) => {
  const closeId = e.target.dataset?.close;
  if (closeId) $(closeId).classList.add('hidden');

  const copyVal = e.target.dataset?.copy;
  if (copyVal) await copyText(copyVal, e.target.dataset.label || 'Copied');

  const signKey = e.target.dataset?.signAsset;
  if (signKey) {
    try {
      const res = await api('/admin/api/assets/sign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: signKey, expiresInSeconds: 300 }),
      });
      await copyText(res.url, 'Signed URL (5 min) copied');
    } catch (err) {
      showToast(err.message);
    }
  }

  const delAsset = e.target.dataset?.delAsset;
  if (delAsset && confirm(`Delete asset "${delAsset}"? This cannot be undone.`)) {
    try {
      await api(`/admin/api/assets/${encodeURIComponent(delAsset)}`, { method: 'DELETE' });
      showToast('Asset deleted');
      await loadMedia();
    } catch (err) {
      showToast(err.message);
    }
  }

  const revealId = e.target.dataset?.revealKey;
  if (revealId) {
    try {
      let secret = state.revealedKeys.get(revealId);
      if (!secret) {
        const res = await api(`/admin/api/keys/${revealId}/reveal`, { method: 'POST' });
        secret = res.plaintextKey;
        state.revealedKeys.set(revealId, secret);
        await loadKeys();
      }
      await copyText(secret, 'API key copied to clipboard');
    } catch (err) {
      showToast(err.message);
    }
  }

  const toggleId = e.target.dataset?.toggleKey;
  if (toggleId) {
    const currentlyActive = e.target.dataset.active === 'true';
    try {
      await api(`/admin/api/keys/${toggleId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ active: !currentlyActive }),
      });
      showToast(currentlyActive ? 'Key disabled' : 'Key enabled');
      await loadKeys();
    } catch (err) {
      showToast(err.message);
    }
  }

  const delKey = e.target.dataset?.delKey;
  if (delKey && confirm('Permanently delete this API key?')) {
    try {
      await api(`/admin/api/keys/${delKey}`, { method: 'DELETE' });
      state.revealedKeys.delete(delKey);
      showToast('API key deleted');
      await loadKeys();
    } catch (err) {
      showToast(err.message);
    }
  }
});

$('open-upload-btn').addEventListener('click', () => {
  $('upload-error').classList.add('hidden');
  $('upload-modal').classList.remove('hidden');
});

$('open-key-modal-btn').addEventListener('click', () => {
  $('key-error').classList.add('hidden');
  $('key-modal').classList.remove('hidden');
});

const dropzone = $('dropzone');
dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', (e) => {
  e.preventDefault();
  dropzone.classList.remove('dragover');
  if (e.dataTransfer.files[0]) {
    $('upload-file').files = e.dataTransfer.files;
    $('dropzone-label').textContent = e.dataTransfer.files[0].name;
  }
});
$('upload-file').addEventListener('change', (e) => {
  if (e.target.files[0]) $('dropzone-label').textContent = e.target.files[0].name;
});

$('upload-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('upload-error').classList.add('hidden');
  const file = $('upload-file').files[0];
  if (!file) return;

  const form = new FormData();
  form.append('visibility', $('upload-visibility').value);
  form.append('format', $('upload-format').value);
  form.append('maxWidth', $('upload-max-width').value);
  form.append('quality', $('upload-quality').value);
  form.append('namespace', $('upload-namespace').value.trim() || 'admin');
  if ($('upload-key').value.trim()) form.append('key', $('upload-key').value.trim());
  form.append('file', file);

  try {
    await api('/admin/api/assets/upload', { method: 'POST', body: form });
    $('upload-modal').classList.add('hidden');
    $('upload-form').reset();
    $('dropzone-label').textContent = 'Drop an image here or click to browse (max 15 MB)';
    showToast('Asset uploaded');
    await refreshCurrentTab();
  } catch (err) {
    $('upload-error').textContent = err.message;
    $('upload-error').classList.remove('hidden');
  }
});

$('key-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('key-error').classList.add('hidden');
  const scopes = Array.from(document.querySelectorAll('input[name="scopes"]:checked')).map((el) => el.value);
  try {
    const created = await api('/admin/api/keys', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: $('key-name').value.trim(), scopes }),
    });
    state.revealedKeys.set(created.id, created.plaintextKey);
    $('key-modal').classList.add('hidden');
    $('key-form').reset();
    showToast('API key created');
    await loadKeys();
  } catch (err) {
    $('key-error').textContent = err.message;
    $('key-error').classList.remove('hidden');
  }
});

// Boot
(async () => {
  try {
    const me = await api('/admin/api/me');
    showApp(me.username);
    await refreshCurrentTab();
  } catch {
    showLogin();
  }
})();
