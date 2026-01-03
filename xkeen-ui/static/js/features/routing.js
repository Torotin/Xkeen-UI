(() => {
  "use strict";

  // Routing editor module.
  // Public API:
  //   XKeen.routing.init() -> creates CodeMirror editor and wires routing buttons.
  //   XKeen.routing.load/save/validate/format/backup/restoreAuto/toggleCard
  //
  // Key goals:
  //  - Own routing editor lifecycle (CodeMirror + JSONC-aware lint).
  //  - Keep backward compatibility (main.js + terminal.js call legacy globals).

  window.XKeen = window.XKeen || {};
  XKeen.state = XKeen.state || {};
  XKeen.features = XKeen.features || {};

  const IDS = {
    textarea: 'routing-editor',
    status: 'routing-status',
    error: 'routing-error',
    helpLine: 'routing-help-line',

    btnSave: 'routing-save-btn',
    btnFormat: 'routing-format-btn',
    btnBackup: 'routing-backup-btn',
    btnRestoreAuto: 'routing-restore-auto-btn',

    // Optional (might not exist in some builds)
    btnClearComments: 'routing-clear-comments-btn',
    btnSort: 'routing-sort-btn',

    // Rules overview
    rulesHeader: 'routing-rules-header',
    rulesBody: 'routing-rules-body',
    rulesArrow: 'routing-rules-arrow',
    rulesList: 'routing-rules-list',
    rulesEmpty: 'routing-rules-empty',
    rulesFilter: 'routing-rules-filter',
    rulesCount: 'routing-rules-count',
    rulesGeo: 'routing-rules-geo',
    rulesRefresh: 'routing-rules-refresh-btn',
    rulesAdd: 'routing-rules-add-btn',
    rulesApply: 'routing-rules-apply-btn',
    rulesReload: 'routing-rules-reload-btn',
    domainStrategy: 'routing-domain-strategy',
    balancersList: 'routing-balancers-list',
    balancerAdd: 'routing-balancer-add-btn',

    // Dat files
    datHeader: 'routing-dat-header',
    datBody: 'routing-dat-body',
    datArrow: 'routing-dat-arrow',
    datRefresh: 'routing-dat-refresh-btn',
    datStatus: 'routing-dat-status',
    datGeositeMeta: 'routing-dat-geosite-meta',
    datGeoipMeta: 'routing-dat-geoip-meta',
    datGeositeDir: 'routing-dat-geosite-dir',
    datGeositeName: 'routing-dat-geosite-name',
    datGeoipDir: 'routing-dat-geoip-dir',
    datGeoipName: 'routing-dat-geoip-name',
    datGeositeUrl: 'routing-dat-geosite-url',
    datGeoipUrl: 'routing-dat-geoip-url',
    datGeositeUpload: 'routing-dat-geosite-upload-btn',
    datGeoipUpload: 'routing-dat-geoip-upload-btn',
    datGeositeDownload: 'routing-dat-geosite-download-btn',
    datGeoipDownload: 'routing-dat-geoip-download-btn',
    datGeositeUpdate: 'routing-dat-geosite-update-btn',
    datGeoipUpdate: 'routing-dat-geoip-update-btn',
    datGeositeFile: 'routing-dat-geosite-file',
    datGeoipFile: 'routing-dat-geoip-file',

    // Collapse
    header: 'routing-header',
    body: 'routing-body',
    arrow: 'routing-arrow',

    // Global flag
    autoRestart: 'global-autorestart-xkeen',
  };

  let _inited = false;
  let _cm = null;
  let _errorMarker = null;
  let _rulesRenderTimer = null;
  let _rulesCache = { cleaned: '', total: 0, geosite: 0, geoip: 0 };
  let _routingModel = null;
  let _routingRoot = null;
  let _routingRootHasKey = true;
  let _routingModelDirty = false;
  let _routingHelpWired = false;

  function $(id) {
    return document.getElementById(id);
  }


  function setStatus(msg, isError) {
    const el = $(IDS.status);
    if (el) el.textContent = String(msg ?? '');
    if (msg) toast(msg, !!isError);
  }

  function stripJsonComments(text) {
    try {
      if (window.XKeen && XKeen.util && typeof XKeen.util.stripJsonComments === 'function') {
        return XKeen.util.stripJsonComments(String(text ?? ''));
      }
    } catch (e) {}
    try {
      if (typeof window.stripJsonComments === 'function') {
        return window.stripJsonComments(String(text ?? ''));
      }
    } catch (e) {}
    return String(text ?? '');
  }

  function hasUserComments(text) {
    const s = String(text ?? '');
    const cleaned = stripJsonComments(s);
    return cleaned !== s;
  }

  async function confirmCommentsLoss(actionLabel) {
    const title = 'Потеря комментариев';
    const prefix = actionLabel ? (String(actionLabel) + ': ') : '';
    const message = prefix + 'эта операция перезапишет документ и удалит все комментарии (//, /* */, #). Продолжить?';

    try {
      if (window.XKeen && window.XKeen.ui && typeof window.XKeen.ui.confirm === 'function') {
        return await window.XKeen.ui.confirm({
          title,
          message,
          okText: 'Продолжить',
          cancelText: 'Отмена',
          danger: true,
        });
      }
    } catch (e) {}

    try { return window.confirm(message); } catch (e) {}
    return false;
  }


  const HELP_MODAL_ID = 'xkeen-routing-help-modal';
  const HELP_IFRAME_ID = 'xkeen-routing-help-iframe';
  const FIELD_HELP_MODAL_ID = 'xkeen-routing-field-help-modal';
  const FIELD_HELP_TITLE_ID = 'xkeen-routing-field-help-title';
  const FIELD_HELP_BODY_ID = 'xkeen-routing-field-help-body';

  const ROUTING_FIELD_DOCS = {
    domainStrategy: {
      title: 'domainStrategy',
      desc: 'Стратегия разрешения доменных имен для маршрутизации.',
      items: [
        '"AsIs": использовать домен как есть (значение по умолчанию).',
        '"IPIfNonMatch": если домен не совпал с правилами, резолвится в IP и выполняется повторное сопоставление.',
        '"IPOnDemand": домен резолвится в IP при первом правиле, требующем IP сопоставления.',
      ],
    },
    domain: {
      title: 'domain',
      desc: 'Список доменных условий. Правило срабатывает при совпадении любого элемента.',
      items: [
        'Простая строка: совпадение по подстроке.',
        'regexp: регулярное выражение.',
        'domain: домен и поддомены.',
        'full: точное совпадение домена.',
        'geosite: имя списка доменов.',
        'ext:файл:тег — домены из файла ресурсов (формат как geosite.dat).',
      ],
    },
    ip: {
      title: 'ip',
      desc: 'Список диапазонов IP назначения. Совпадение любого элемента.',
      items: [
        'IP-адрес, например 127.0.0.1.',
        'CIDR, например 10.0.0.0/8 или ::/0.',
        'geoip:код_страны, например geoip:cn.',
        'geoip:private — частные адреса.',
        'geoip:!cn — исключение (поддерживается отрицание).',
        'ext:файл:тег — IP из файла ресурсов (формат как geoip.dat).',
      ],
    },
    port: {
      title: 'port',
      desc: 'Порты назначения.',
      items: [
        '"a-b": диапазон портов.',
        '"a": один порт.',
        '"a,b,..." смесь диапазонов и одиночных значений.',
      ],
    },
    sourcePort: {
      title: 'sourcePort',
      desc: 'Порты источника. Формат как у port.',
    },
    localPort: {
      title: 'localPort',
      desc: 'Порт локального inbound. Формат как у port/sourcePort.',
    },
    network: {
      title: 'network',
      desc: 'Тип сети для сопоставления.',
      items: [
        '"tcp"', '"udp"', '"tcp,udp"',
      ],
      note: 'tcp,udp можно использовать как catch‑all в конце списка правил.',
    },
    sourceIP: {
      title: 'sourceIP',
      desc: 'IP источника. Форматы такие же, как у ip.',
      note: 'Псевдоним: source.',
    },
    localIP: {
      title: 'localIP',
      desc: 'IP, на котором принято входящее соединение.',
      note: 'Для UDP не работает — localIP не отслеживается.',
    },
    user: {
      title: 'user',
      desc: 'Email пользователя. Поддерживает regexp: для регулярных выражений.',
    },
    vlessRoute: {
      title: 'vlessRoute',
      desc: 'Диапазон данных VLESS (7–8 байты UUID). Формат как у port.',
      note: 'Интерпретируется как uint16 (big‑endian), можно задавать диапазоны.',
    },
    inboundTag: {
      title: 'inboundTag',
      desc: 'Список тегов inbound. Совпадение любого тега.',
    },
    protocol: {
      title: 'protocol',
      desc: 'Протоколы, определяемые sniffing.',
      items: [
        'http, tls, quic, bittorrent',
      ],
      note: 'Для определения протокола должен быть включен sniffing.',
    },
    attrs: {
      title: 'attrs',
      desc: 'HTTP‑атрибуты: ключ/значение строками. Срабатывает, если присутствуют все ключи.',
      items: [
        'Примеры: :method=GET',
        ':path=/test',
        'accept=text/html',
      ],
    },
    outboundTag: {
      title: 'outboundTag',
      desc: 'Тег outbound, куда направлять трафик.',
    },
    balancerTag: {
      title: 'balancerTag',
      desc: 'Тег балансировщика (используется вместо outboundTag).',
      note: 'Нужно указать либо outboundTag, либо balancerTag; при наличии обоих используется outboundTag.',
    },
    ruleTag: {
      title: 'ruleTag',
      desc: 'Тег правила для идентификации и логов; на маршрутизацию не влияет.',
    },
    'balancer.tag': {
      title: 'balancer.tag',
      desc: 'Тег балансировщика; используется в balancerTag правил.',
    },
    'balancer.selector': {
      title: 'balancer.selector',
      desc: 'Список префиксов тегов outbound. Выбираются все outbound, чьи теги начинаются с элемента selector.',
    },
    'balancer.fallbackTag': {
      title: 'balancer.fallbackTag',
      desc: 'Запасной outbound, если все выбранные недоступны.',
      note: 'Требуется observatory или burstObservatory.',
    },
    'balancer.strategy': {
      title: 'balancer.strategy',
      desc: 'StrategyObject: JSON с алгоритмом балансировки (random/leastLoad и др.).',
    },
  };

function ensureHelpModal() {
  let modal = document.getElementById(HELP_MODAL_ID);
  if (modal) return modal;

  modal = document.createElement('div');
  modal.id = HELP_MODAL_ID;
  modal.className = 'modal hidden';
  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-label', 'Routing help');

  const content = document.createElement('div');
  content.className = 'modal-content';
  content.style.maxWidth = '960px';

  const header = document.createElement('div');
  header.className = 'modal-header';

  const title = document.createElement('span');
  title.className = 'modal-title';
  title.textContent = 'Справка по комментариям routing (JSONC)';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'modal-close';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.textContent = '×';

  header.appendChild(title);
  header.appendChild(closeBtn);

  const body = document.createElement('div');
  body.className = 'modal-body';
  body.style.paddingTop = '8px';

  const iframe = document.createElement('iframe');
  iframe.id = HELP_IFRAME_ID;
  iframe.src = '/static/routing-comments-help.html';
  iframe.loading = 'lazy';
  iframe.style.width = '100%';
  // Let the iframe occupy the whole modal body. We disable the modal-body
  // scrolling for this modal via CSS to avoid a "double scroll" (modal + iframe).
  iframe.style.height = '100%';
  iframe.style.border = '0';
  iframe.style.borderRadius = '10px';

  body.appendChild(iframe);

  const actions = document.createElement('div');
  actions.className = 'modal-actions';
  actions.style.justifyContent = 'flex-end';

  const okBtn = document.createElement('button');
  okBtn.type = 'button';
  okBtn.className = 'btn-secondary';
  okBtn.textContent = 'Закрыть';

  actions.appendChild(okBtn);

  content.appendChild(header);
  content.appendChild(body);
  content.appendChild(actions);
  modal.appendChild(content);

  function close() { closeHelp(); }
  closeBtn.addEventListener('click', close);
  okBtn.addEventListener('click', close);
  modal.addEventListener('click', (e) => {
    if (e.target === modal) close();
  });

  document.body.appendChild(modal);
  return modal;
}

function openHelp() {
  const modal = ensureHelpModal();
  modal.classList.remove('hidden');
  try { document.body.classList.add('modal-open'); } catch (e) {}
}

function closeHelp() {
  const modal = document.getElementById(HELP_MODAL_ID);
  if (!modal) return;
  modal.classList.add('hidden');
  try { document.body.classList.remove('modal-open'); } catch (e) {}
}

  function ensureFieldHelpModal() {
    let modal = document.getElementById(FIELD_HELP_MODAL_ID);
    if (modal) return modal;

    modal = document.createElement('div');
    modal.id = FIELD_HELP_MODAL_ID;
    modal.className = 'modal hidden';
    modal.setAttribute('role', 'dialog');
    modal.setAttribute('aria-modal', 'true');
    modal.setAttribute('aria-label', 'Routing field help');

    const content = document.createElement('div');
    content.className = 'modal-content';
    content.style.maxWidth = '720px';

    const header = document.createElement('div');
    header.className = 'modal-header';

    const title = document.createElement('span');
    title.className = 'modal-title';
    title.id = FIELD_HELP_TITLE_ID;
    title.textContent = 'Описание параметра';

    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'modal-close';
    closeBtn.setAttribute('aria-label', 'Close');
    closeBtn.textContent = '×';

    header.appendChild(title);
    header.appendChild(closeBtn);

    const body = document.createElement('div');
    body.className = 'modal-body routing-help-body';
    body.id = FIELD_HELP_BODY_ID;

    const actions = document.createElement('div');
    actions.className = 'modal-actions';
    actions.style.justifyContent = 'flex-end';

    const okBtn = document.createElement('button');
    okBtn.type = 'button';
    okBtn.className = 'btn-secondary';
    okBtn.textContent = 'Закрыть';

    actions.appendChild(okBtn);

    content.appendChild(header);
    content.appendChild(body);
    content.appendChild(actions);
    modal.appendChild(content);

    function close() { closeFieldHelp(); }
    closeBtn.addEventListener('click', close);
    okBtn.addEventListener('click', close);
    modal.addEventListener('click', (e) => {
      if (e.target === modal) close();
    });

    document.body.appendChild(modal);
    return modal;
  }

  function renderFieldHelp(doc) {
    const body = document.getElementById(FIELD_HELP_BODY_ID);
    if (!body) return;
    body.innerHTML = '';

    if (!doc) {
      const p = document.createElement('p');
      p.textContent = 'Описание не найдено.';
      body.appendChild(p);
      return;
    }

    if (doc.desc) {
      const p = document.createElement('p');
      p.textContent = doc.desc;
      body.appendChild(p);
    }

    if (Array.isArray(doc.items) && doc.items.length) {
      const ul = document.createElement('ul');
      doc.items.forEach((item) => {
        const li = document.createElement('li');
        li.textContent = item;
        ul.appendChild(li);
      });
      body.appendChild(ul);
    }

    if (doc.note) {
      const p = document.createElement('p');
      p.className = 'routing-help-note';
      p.textContent = doc.note;
      body.appendChild(p);
    }
  }

  function openFieldHelp(docKey) {
    const key = String(docKey || '').trim();
    const doc = key ? ROUTING_FIELD_DOCS[key] : null;
    const modal = ensureFieldHelpModal();
    const titleEl = document.getElementById(FIELD_HELP_TITLE_ID);
    if (titleEl) titleEl.textContent = doc ? ('Параметр: ' + doc.title) : 'Описание параметра';
    renderFieldHelp(doc);
    modal.classList.remove('hidden');
    try { document.body.classList.add('modal-open'); } catch (e) {}
  }

  function closeFieldHelp() {
    const modal = document.getElementById(FIELD_HELP_MODAL_ID);
    if (!modal) return;
    modal.classList.add('hidden');
    try { document.body.classList.remove('modal-open'); } catch (e) {}
  }

  function shouldAutoRestartAfterSave() {
    const cb = $(IDS.autoRestart);
    return !!(cb && cb.checked);
  }

  function clearErrorMarker() {
    try {
      if (_errorMarker && typeof _errorMarker.clear === 'function') _errorMarker.clear();
    } catch (e) {}
    _errorMarker = null;
  }

  function setError(message, line /* 0-based */) {
    const errEl = $(IDS.error);
    if (errEl) errEl.textContent = String(message ?? '');

    if (!_cm || !_cm.getDoc) return;
    clearErrorMarker();

    if (typeof line !== 'number' || line < 0) return;
    try {
      const doc = _cm.getDoc();
      const lineText = doc.getLine(line) || '';
      _errorMarker = doc.markText(
        { line, ch: 0 },
        { line, ch: Math.max(1, lineText.length) },
        { className: 'cm-error-line' }
      );
      if (_cm.scrollIntoView) _cm.scrollIntoView({ line, ch: 0 }, 200);
    } catch (e) {
      // ignore
    }
  }

  function extractJsonErrorPos(err) {
    const msg = String(err && err.message ? err.message : '');
    const m = /position\s+(\d+)/i.exec(msg);
    if (!m) return null;
    const n = parseInt(m[1], 10);
    return Number.isFinite(n) ? n : null;
  }

  function posToLineCh(text, pos) {
    // Converts a char index into {line, ch} by scanning newlines.
    const s = String(text ?? '');
    const p = typeof pos === 'number' && pos >= 0 ? pos : 0;

    let line = 0;
    let lastNL = -1;
    const lim = Math.min(p, s.length);
    for (let i = 0; i < lim; i++) {
      if (s.charCodeAt(i) === 10) {
        line++;
        lastNL = i;
      }
    }
    return { line, ch: Math.max(0, p - (lastNL + 1)) };
  }

  function validate() {
    const cm = _cm || (XKeen.state ? XKeen.state.routingEditor : null);
    if (!cm || !cm.getValue) return false;

    const raw = cm.getValue();
    const cleaned = stripJsonComments(raw);

    if (!String(raw ?? '').trim()) {
      setError('Файл пуст. Введи корректный JSON.', null);
      return false;
    }

    try {
      JSON.parse(cleaned);
      setError('', null);
      return true;
    } catch (e) {
      const pos = extractJsonErrorPos(e);
      if (typeof pos === 'number') {
        const lc = posToLineCh(cleaned, pos);
        setError('Ошибка JSON: ' + (e && e.message ? e.message : e), lc.line);
      } else {
        setError('Ошибка JSON: ' + (e && e.message ? e.message : e), null);
      }
      return false;
    }
  }

  function jsoncLint(text) {
    // CodeMirror lint adapter: return array of annotations
    const cleaned = stripJsonComments(text);
    try {
      JSON.parse(cleaned);
      return [];
    } catch (e) {
      const pos = extractJsonErrorPos(e) ?? 0;
      const lc = posToLineCh(cleaned, pos);
      return [
        {
          from: { line: lc.line, ch: lc.ch },
          to: { line: lc.line, ch: lc.ch + 1 },
          message: (e && e.message) ? e.message : 'JSON parse error',
          severity: 'error',
        },
      ];
    }
  }

  async function load() {
    const statusEl = $(IDS.status);
    if (statusEl) statusEl.textContent = 'Загрузка routing…';
    try {
      const res = await fetch('/api/routing');
      if (!res.ok) {
        if (statusEl) statusEl.textContent = 'Не удалось загрузить routing.';
        toast('Не удалось загрузить routing.', true);
        return;
      }
      const text = await res.text();
      if (_cm) {
        _cm.setValue(text);
        _cm.scrollTo(0, 0);
      } else {
        const ta = $(IDS.textarea);
        if (ta) ta.value = text;
      }

      try {
        // Keep compatibility with existing monolith flags, if present.
        window.routingSavedContent = text;
        window.routingIsDirty = false;
        const saveBtn = $(IDS.btnSave);
        if (saveBtn) saveBtn.classList.remove('dirty');
      } catch (e) {}

      if (statusEl) statusEl.textContent = 'Routing загружен.';
      try {
        if (typeof window.updateLastActivity === 'function') {
          const fp = window.XKEEN_FILES && window.XKEEN_FILES.routing ? window.XKEEN_FILES.routing : '';
          window.updateLastActivity('loaded', 'routing', fp);
        }
      } catch (e) {}
      validate();
      scheduleRulesRender();
    } catch (e) {
      console.error(e);
      if (statusEl) statusEl.textContent = 'Ошибка загрузки routing.';
      toast('Ошибка загрузки routing.', true);
    }
  }

  async function save() {
    const statusEl = $(IDS.status);
    if (!_cm) return;

    const rawText = _cm.getValue();
    const cleaned = stripJsonComments(rawText);
    try {
      JSON.parse(cleaned);
      setError('', null);
    } catch (e) {
      setError('Ошибка JSON: ' + (e && e.message ? e.message : e), null);
      if (statusEl) statusEl.textContent = 'Ошибка: некорректный JSON.';
      toast('Ошибка: некорректный JSON.', true);
      return;
    }

    const restart = shouldAutoRestartAfterSave();

    try {
      const res = await fetch('/api/routing?restart=' + (restart ? '1' : '0'), {
        method: 'POST',
        headers: { 'Content-Type': 'text/plain;charset=utf-8' },
        body: rawText,
      });

      let data = null;
      try { data = await res.json(); } catch (e) {}

      if (res.ok && data && data.ok) {
        try {
          window.routingSavedContent = rawText;
          window.routingIsDirty = false;
          const saveBtn = $(IDS.btnSave);
          if (saveBtn) saveBtn.classList.remove('dirty');
        } catch (e) {}

        let msg = 'Routing сохранён.';
        if (statusEl) statusEl.textContent = msg;
        if (!data || !data.restarted) {
          toast(msg, false);
        }
        try {
          if (typeof window.updateLastActivity === 'function') {
            const fp = window.XKEEN_FILES && window.XKEEN_FILES.routing ? window.XKEEN_FILES.routing : '';
            window.updateLastActivity('saved', 'routing', fp);
          }
        } catch (e) {}
      } else {
        const msg = 'Save error: ' + ((data && data.error) || res.statusText || ('HTTP ' + res.status) || 'неизвестная ошибка');
        if (statusEl) statusEl.textContent = msg;
        toast(msg, true);
      }
    } catch (e) {
      console.error(e);
      if (statusEl) statusEl.textContent = 'Ошибка при сохранении routing.';
      toast('Ошибка при сохранении routing.', true);
    }
  }
  async function format() {
    const statusEl = $(IDS.status);
    if (!_cm) return;
    const text = _cm.getValue();
    
    if (hasUserComments(text)) {
      const ok = await confirmCommentsLoss('Форматирование');
      if (!ok) return;
    }
    const cleaned = stripJsonComments(text);
    try {
      const obj = JSON.parse(cleaned);
      _cm.setValue(JSON.stringify(obj, null, 2));
      _cm.scrollTo(0, 0);
      setError('', null);
      if (statusEl) statusEl.textContent = 'JSON отформатирован.';
      toast('JSON отформатирован.', false);
    } catch (e) {
      setError('Ошибка JSON: ' + (e && e.message ? e.message : e), null);
      if (statusEl) statusEl.textContent = 'Не удалось отформатировать: некорректный JSON.';
      toast('Не удалось отформатировать: некорректный JSON.', true);
    }
  }

  function clearComments() {
    const statusEl = $(IDS.status);
    if (!_cm) return;
    const text = _cm.getValue();
    const cleaned = stripJsonComments(text);
    _cm.setValue(cleaned);
    validate();
    if (statusEl) statusEl.textContent = 'Комментарии удалены.';
    toast('Комментарии удалены.', false);
  }
  async function sortRules() {
    const statusEl = $(IDS.status);
    if (!_cm) return;
    const text = _cm.getValue();
    const cleaned = stripJsonComments(text);

    
    if (hasUserComments(text)) {
      const ok = await confirmCommentsLoss('Сортировка routing.rules');
      if (!ok) return;
    }
    try {
      const obj = JSON.parse(cleaned);
      if (!obj.routing || !Array.isArray(obj.routing.rules)) {
        if (statusEl) statusEl.textContent = 'Не найден массив routing.rules для сортировки.';
        toast('Не найден массив routing.rules для сортировки.', true);
        return;
      }
      const rules = obj.routing.rules.slice();
      rules.sort((a, b) => {
        const oa = (a.outboundTag || a.outbound || '').toString();
        const ob = (b.outboundTag || b.outbound || '').toString();
        if (oa < ob) return -1;
        if (oa > ob) return 1;
        const ta = (a.type || '').toString();
        const tb = (b.type || '').toString();
        if (ta < tb) return -1;
        if (ta > tb) return 1;
        return 0;
      });
      obj.routing.rules = rules;
      _cm.setValue(JSON.stringify(obj, null, 2));
      setError('', null);
      if (statusEl) statusEl.textContent = 'Правила routing.rules упорядочены.';
      toast('Правила routing.rules упорядочены.', false);
    } catch (e) {
      setError('Ошибка JSON: ' + (e && e.message ? e.message : e), null);
      if (statusEl) statusEl.textContent = 'Не удалось упорядочить правила: некорректный JSON.';
      toast('Не удалось упорядочить правила: некорректный JSON.', true);
    }
  }

  async function backup() {
    const statusEl = $(IDS.status);
    const backupsStatusEl = document.getElementById('backups-status');
    try {
      const res = await fetch('/api/backup', { method: 'POST' });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (res.ok && data && data.ok) {
        const msg = 'Бэкап создан: ' + (data.filename || '(без имени)');
        if (statusEl) statusEl.textContent = msg;
        if (backupsStatusEl) backupsStatusEl.textContent = '';
        toast(msg, false);
        // Refresh backups list (module)
        try {
          if (window.XKeen && XKeen.backups) {
            if (typeof XKeen.backups.refresh === 'function') await XKeen.backups.refresh();
            else if (typeof XKeen.backups.load === 'function') await XKeen.backups.load();
          }
        } catch (e) {}
      } else {
        const msg = 'Ошибка создания бэкапа: ' + ((data && data.error) || res.statusText || ('HTTP ' + res.status) || 'неизвестная ошибка');
        if (statusEl) statusEl.textContent = msg;
        toast(msg, true);
      }
    } catch (e) {
      console.error(e);
      const msg = 'Ошибка создания бэкапа.';
      if (statusEl) statusEl.textContent = msg;
      toast(msg, true);
    }
  }

  async function restoreAuto() {
    const statusEl = $(IDS.status);
    const label = '05_routing.json';
    if (!confirm('Восстановить из авто-бэкапа файл ' + label + '?')) return;

    try {
      const res = await fetch('/api/restore-auto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'routing' }),
      });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (res.ok && data && data.ok) {
        const fname = data.filename || '';
        const msg = 'Файл ' + label + ' восстановлен из авто-бэкапа ' + fname;
        if (statusEl) statusEl.textContent = msg;
        toast(msg, false);
        await load();
      } else {
        const msg = 'Ошибка восстановления из авто-бэкапа: ' + ((data && data.error) || res.statusText || ('HTTP ' + res.status) || 'неизвестная ошибка');
        if (statusEl) statusEl.textContent = msg;
        toast(msg, true);
      }
    } catch (e) {
      console.error(e);
      const msg = 'Ошибка восстановления из авто-бэкапа.';
      if (statusEl) statusEl.textContent = msg;
      toast(msg, true);
    }
  }

  function toggleCard() {
    const body = $(IDS.body);
    const arrow = $(IDS.arrow);
    if (!body || !arrow) return;

    const willOpen = body.style.display === 'none';
    body.style.display = willOpen ? 'block' : 'none';
    arrow.textContent = willOpen ? '▲' : '▼';
    if (willOpen && _cm && _cm.refresh) {
      try { _cm.refresh(); } catch (e) {}
    }
  }

  function wireCollapse(headerId, bodyId, arrowId, onOpen) {
    const header = $(headerId);
    const body = $(bodyId);
    const arrow = $(arrowId);
    if (!header || !body || !arrow) return;
    if (header.dataset && header.dataset.xkeenCollapseWired === '1') return;

    header.addEventListener('click', (e) => {
      const t = e.target;
      if (t && t.closest && t.closest('button, a, input, textarea, select, label')) return;
      const willOpen = body.style.display === 'none';
      body.style.display = willOpen ? 'block' : 'none';
      arrow.textContent = willOpen ? '▲' : '▼';
      if (willOpen && typeof onOpen === 'function') {
        try { onOpen(); } catch (e2) {}
      }
    });
    if (header.dataset) header.dataset.xkeenCollapseWired = '1';
  }

  function getRoutingText() {
    if (_cm && _cm.getValue) return _cm.getValue();
    const ta = $(IDS.textarea);
    return ta ? String(ta.value || '') : '';
  }

  function parseRoutingText() {
    const raw = getRoutingText();
    const cleaned = stripJsonComments(raw);
    if (!String(cleaned || '').trim()) {
      return { cleaned, obj: null, error: 'empty' };
    }
    try {
      const obj = JSON.parse(cleaned);
      return { cleaned, obj, error: null };
    } catch (e) {
      return { cleaned, obj: null, error: e };
    }
  }

  function normalizeRoutingRoot(obj) {
    let root = obj;
    let hasRoutingKey = false;
    let routing = null;

    if (root && typeof root === 'object' && !Array.isArray(root)) {
      hasRoutingKey = Object.prototype.hasOwnProperty.call(root, 'routing');
      if (hasRoutingKey && root.routing && typeof root.routing === 'object' && !Array.isArray(root.routing)) {
        routing = root.routing;
      } else {
        routing = root;
      }
    } else {
      root = {};
      routing = {};
    }

    if (!Array.isArray(routing.rules)) routing.rules = [];
    if (!Array.isArray(routing.balancers)) routing.balancers = [];

    return { root, routing, hasRoutingKey };
  }

  function markRoutingDirty(flag) {
    _routingModelDirty = !!flag;
    updateRulesSummary();
  }

  function ensureRoutingModel() {
    const parsed = parseRoutingText();
    if (parsed.error) {
      _routingModel = null;
      _routingRoot = null;
      _routingRootHasKey = true;
      return { error: parsed.error, cleaned: parsed.cleaned };
    }
    const norm = normalizeRoutingRoot(parsed.obj || {});
    _routingModel = norm.routing;
    _routingRoot = norm.root;
    _routingRootHasKey = norm.hasRoutingKey;
    _rulesCache.cleaned = parsed.cleaned;
    markRoutingDirty(false);
    return { error: null, cleaned: parsed.cleaned };
  }

  const RULE_MULTI_FIELDS = [
    { key: 'domain', label: 'domain', placeholder: 'example.com, geosite:cn' },
    { key: 'ip', label: 'ip', placeholder: 'geoip:private, 8.8.8.8' },
    { key: 'sourceIP', label: 'sourceIP (source)', placeholder: '10.0.0.1, geoip:private' },
    { key: 'localIP', label: 'localIP', placeholder: '192.168.0.25' },
    { key: 'user', label: 'user', placeholder: 'email@user' },
    { key: 'inboundTag', label: 'inboundTag', placeholder: 'in-1' },
    { key: 'protocol', label: 'protocol', placeholder: 'http, tls, quic, bittorrent' },
  ];

  const RULE_TEXT_FIELDS = [
    { key: 'port', label: 'port', placeholder: '53, 80-443' },
    { key: 'sourcePort', label: 'sourcePort', placeholder: '1024-65535' },
    { key: 'localPort', label: 'localPort', placeholder: '10000-20000' },
    { key: 'network', label: 'network', placeholder: 'tcp, udp, tcp,udp' },
    { key: 'vlessRoute', label: 'vlessRoute', placeholder: '1, 14, 1000-2000' },
  ];

  function normalizeListValue(value) {
    if (Array.isArray(value)) return value.map((v) => String(v));
    if (value === null || typeof value === 'undefined') return [];
    if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
    if (typeof value === 'number' || typeof value === 'boolean') return [String(value)];
    try { return [JSON.stringify(value)]; } catch (e) { return [String(value)]; }
  }

  function splitMultiValue(raw) {
    return String(raw || '')
      .split(/[\n,]+/)
      .map((v) => v.trim())
      .filter(Boolean);
  }

  function formatMultiValue(values) {
    return (values || []).map((v) => String(v)).join('\n');
  }

  function parseAttrs(raw) {
    const out = {};
    const lines = String(raw || '').split('\n');
    lines.forEach((line) => {
      const s = line.trim();
      if (!s) return;
      const eq = s.indexOf('=');
      let idx = -1;
      if (eq >= 0) idx = eq;
      else idx = s.indexOf(':');
      if (idx < 0) return;
      const key = s.slice(0, idx).trim();
      const val = s.slice(idx + 1).trim();
      if (key) out[key] = val;
    });
    return out;
  }

  function formatAttrs(attrs) {
    if (!attrs || typeof attrs !== 'object') return '';
    return Object.entries(attrs)
      .map(([k, v]) => `${k}=${v}`)
      .join('\n');
  }

  function cleanEmptyValue(val) {
    if (val === null || typeof val === 'undefined') return null;
    if (Array.isArray(val)) {
      const arr = val.map((v) => String(v)).filter(Boolean);
      return arr.length ? arr : null;
    }
    if (typeof val === 'object') {
      const keys = Object.keys(val || {});
      return keys.length ? val : null;
    }
    const s = String(val).trim();
    return s ? s : null;
  }

  function setRuleValue(rule, key, value) {
    const cleaned = cleanEmptyValue(value);
    if (cleaned === null) {
      try { delete rule[key]; } catch (e) {}
      return;
    }
    rule[key] = cleaned;
  }

  function scanGeoUsage(rule) {
    const out = { geosite: 0, geoip: 0 };
    function scanValue(v) {
      if (Array.isArray(v)) {
        v.forEach(scanValue);
        return;
      }
      if (typeof v !== 'string') return;
      const s = v.trim().toLowerCase();
      if (s.startsWith('geosite:')) out.geosite += 1;
      if (s.startsWith('geoip:')) out.geoip += 1;
    }
    scanValue(rule && rule.domain);
    scanValue(rule && rule.ip);
    scanValue(rule && rule.sourceIP);
    scanValue(rule && rule.source);
    scanValue(rule && rule.localIP);
    scanValue(rule && rule.sourceGeoip);
    return out;
  }

  function formatGeoSummary(geo) {
    return 'geosite: ' + String(geo.geosite || 0) + ' · geoip: ' + String(geo.geoip || 0);
  }

  function updateRuleHeader(card, rule) {
    const outboundEl = card.querySelector('.routing-rule-outbound');
    const tagEl = card.querySelector('.routing-rule-tag-label');
    const idxEl = card.querySelector('.routing-rule-index');
    const outbound = String(rule.outboundTag || rule.balancerTag || '').trim();
    const ruleTag = String(rule.ruleTag || '').trim();

    if (idxEl) idxEl.textContent = '#' + String(parseInt(card.dataset.idx || '0', 10) + 1);
    if (outboundEl) outboundEl.textContent = outbound ? ('→ ' + outbound) : '→ (без outbound/balancer)';
    if (tagEl) tagEl.textContent = ruleTag || 'без тега';
  }

  function updateRuleSearch(card, rule) {
    let ruleJson = '';
    try { ruleJson = JSON.stringify(rule || {}); } catch (e) { ruleJson = String(rule || ''); }
    const parts = [ruleJson];
    Object.keys(rule || {}).forEach((key) => {
      const val = rule[key];
      if (Array.isArray(val)) val.forEach((v) => parts.push(String(v)));
      else if (typeof val === 'object' && val !== null) parts.push(JSON.stringify(val));
      else if (val !== null && typeof val !== 'undefined') parts.push(String(val));
      parts.push(key);
    });
    card.dataset.search = parts.join(' ').toLowerCase();

    const geo = scanGeoUsage(rule || {});
    card.dataset.geosite = String(geo.geosite || 0);
    card.dataset.geoip = String(geo.geoip || 0);
  }

  function buildKeyLabel(labelText, docKey, className) {
    const wrap = document.createElement('span');
    wrap.className = className || 'routing-rule-key';
    const text = document.createElement('span');
    text.textContent = labelText;
    wrap.appendChild(text);
    if (docKey) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'routing-help-btn';
      btn.dataset.doc = docKey;
      btn.setAttribute('aria-label', 'Описание: ' + labelText);
      btn.title = 'Описание: ' + labelText;
      btn.textContent = '?';
      wrap.appendChild(btn);
    }
    return wrap;
  }

  function buildField(labelText, inputEl, docKey) {
    const label = document.createElement('label');
    label.className = 'routing-rule-field';
    label.appendChild(buildKeyLabel(labelText, docKey));
    label.appendChild(inputEl);
    return label;
  }

  function createRuleTextarea(value, placeholder, onChange) {
    const ta = document.createElement('textarea');
    ta.className = 'routing-rule-textarea';
    ta.rows = 2;
    ta.spellcheck = false;
    if (placeholder) ta.placeholder = placeholder;
    ta.value = value || '';
    ta.addEventListener('input', () => onChange(ta.value));
    return ta;
  }

  function createRuleInput(value, placeholder, onChange) {
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'routing-rule-input';
    if (placeholder) input.placeholder = placeholder;
    input.value = value || '';
    input.addEventListener('input', () => onChange(input.value));
    return input;
  }

  function buildRuleCard(rule, idx) {
    const card = document.createElement('article');
    card.className = 'routing-rule-card';
    card.dataset.open = '0';
    card.dataset.idx = String(idx);

    const outbound = String(rule.outboundTag || rule.balancerTag || '').trim();
    const ruleTag = String(rule.ruleTag || '').trim();

    const head = document.createElement('div');
    head.className = 'routing-rule-head';

    const main = document.createElement('div');
    main.className = 'routing-rule-main';

    const title = document.createElement('div');
    title.className = 'routing-rule-title';

    const idxEl = document.createElement('span');
    idxEl.className = 'routing-rule-index';
    idxEl.textContent = '#' + String(idx + 1);

    const outboundEl = document.createElement('span');
    outboundEl.className = 'routing-rule-outbound';
    outboundEl.textContent = outbound ? ('→ ' + outbound) : '→ (без outbound/balancer)';

    title.appendChild(idxEl);
    title.appendChild(outboundEl);

    const meta = document.createElement('div');
    meta.className = 'routing-rule-meta';

    const tagBadge = document.createElement('span');
    tagBadge.className = 'routing-rule-badge is-tag routing-rule-tag-label';
    tagBadge.textContent = ruleTag || 'без тега';
    meta.appendChild(tagBadge);

    main.appendChild(title);
    main.appendChild(meta);

    const actions = document.createElement('div');
    actions.className = 'routing-rule-actions';

    const copyBtn = document.createElement('button');
    copyBtn.type = 'button';
    copyBtn.className = 'btn-secondary routing-rule-copy';
    copyBtn.textContent = '📋 JSON';
    copyBtn.title = 'Скопировать правило';

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn-secondary routing-rule-delete';
    deleteBtn.textContent = '🗑';
    deleteBtn.title = 'Удалить правило';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'routing-rule-toggle';
    toggleBtn.setAttribute('aria-expanded', 'false');
    toggleBtn.textContent = 'Подробнее';

    actions.appendChild(copyBtn);
    actions.appendChild(deleteBtn);
    actions.appendChild(toggleBtn);

    head.appendChild(main);
    head.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'routing-rule-body';

    const form = document.createElement('div');
    form.className = 'routing-rule-form';

    const ruleTagInput = createRuleInput(ruleTag || '', 'media', (val) => {
      setRuleValue(rule, 'ruleTag', val);
      updateRuleHeader(card, rule);
      updateRuleSearch(card, rule);
      applyRulesFilter();
      markRoutingDirty(true);
    });
    form.appendChild(buildField('ruleTag', ruleTagInput, 'ruleTag'));

    const targetWrap = document.createElement('div');
    targetWrap.className = 'routing-rule-target';
    const targetName = 'routing-target-' + String(idx);

    const outboundRow = document.createElement('div');
    outboundRow.className = 'routing-rule-target-row';
    const outboundRadio = document.createElement('input');
    outboundRadio.type = 'radio';
    outboundRadio.name = targetName;
    outboundRadio.value = 'outbound';
    const outboundLabel = buildKeyLabel('outboundTag', 'outboundTag', 'routing-rule-target-label');
    const outboundInput = createRuleInput(rule.outboundTag || '', 'direct', (val) => {
      if (val) {
        outboundRadio.checked = true;
        setRuleValue(rule, 'outboundTag', val);
        try { delete rule.balancerTag; } catch (e) {}
      } else {
        setRuleValue(rule, 'outboundTag', '');
      }
      updateRuleHeader(card, rule);
      updateRuleSearch(card, rule);
      applyRulesFilter();
      markRoutingDirty(true);
    });
    outboundRow.appendChild(outboundRadio);
    outboundRow.appendChild(outboundLabel);
    outboundRow.appendChild(outboundInput);

    const balancerRow = document.createElement('div');
    balancerRow.className = 'routing-rule-target-row';
    const balancerRadio = document.createElement('input');
    balancerRadio.type = 'radio';
    balancerRadio.name = targetName;
    balancerRadio.value = 'balancer';
    const balancerLabel = buildKeyLabel('balancerTag', 'balancerTag', 'routing-rule-target-label');
    const balancerInput = createRuleInput(rule.balancerTag || '', 'auto', (val) => {
      if (val) {
        balancerRadio.checked = true;
        setRuleValue(rule, 'balancerTag', val);
        try { delete rule.outboundTag; } catch (e) {}
      } else {
        setRuleValue(rule, 'balancerTag', '');
      }
      updateRuleHeader(card, rule);
      updateRuleSearch(card, rule);
      applyRulesFilter();
      markRoutingDirty(true);
    });
    balancerRow.appendChild(balancerRadio);
    balancerRow.appendChild(balancerLabel);
    balancerRow.appendChild(balancerInput);

    const preferBalancer = !!(rule.balancerTag && !rule.outboundTag);
    outboundRadio.checked = !preferBalancer;
    balancerRadio.checked = preferBalancer;
    outboundInput.disabled = preferBalancer;
    balancerInput.disabled = !preferBalancer;

    function syncTargetMode() {
      const isOutbound = outboundRadio.checked;
      outboundInput.disabled = !isOutbound;
      balancerInput.disabled = isOutbound;
      if (isOutbound) {
        try { delete rule.balancerTag; } catch (e) {}
      } else {
        try { delete rule.outboundTag; } catch (e) {}
      }
      updateRuleHeader(card, rule);
      updateRuleSearch(card, rule);
      applyRulesFilter();
      markRoutingDirty(true);
    }

    outboundRadio.addEventListener('change', syncTargetMode);
    balancerRadio.addEventListener('change', syncTargetMode);

    targetWrap.appendChild(outboundRow);
    targetWrap.appendChild(balancerRow);
    form.appendChild(targetWrap);

    RULE_MULTI_FIELDS.forEach((field) => {
      let values = normalizeListValue(rule[field.key]);
      if (field.key === 'sourceIP' && !Object.prototype.hasOwnProperty.call(rule, 'sourceIP') && rule.source != null) {
        values = normalizeListValue(rule.source);
      }
      const ta = createRuleTextarea(formatMultiValue(values), field.placeholder, (raw) => {
        const arr = splitMultiValue(raw);
        if (field.key === 'sourceIP') {
          setRuleValue(rule, 'sourceIP', arr);
          try { delete rule.source; } catch (e) {}
        } else {
          setRuleValue(rule, field.key, arr);
        }
        updateRuleSearch(card, rule);
        recalcRuleStats();
        applyRulesFilter();
        markRoutingDirty(true);
      });
      form.appendChild(buildField(field.label, ta, field.docKey || field.key));
    });

    RULE_TEXT_FIELDS.forEach((field) => {
      const input = createRuleInput(String(rule[field.key] || ''), field.placeholder, (val) => {
        setRuleValue(rule, field.key, val);
        updateRuleSearch(card, rule);
        markRoutingDirty(true);
      });
      form.appendChild(buildField(field.label, input, field.docKey || field.key));
    });

    const attrsTextarea = createRuleTextarea(formatAttrs(rule.attrs || {}), 'key=value', (raw) => {
      const obj = parseAttrs(raw);
      setRuleValue(rule, 'attrs', obj);
      updateRuleSearch(card, rule);
      applyRulesFilter();
      markRoutingDirty(true);
    });
    form.appendChild(buildField('attrs', attrsTextarea, 'attrs'));

    body.appendChild(form);

    card.appendChild(head);
    card.appendChild(body);

    updateRuleSearch(card, rule);

    function setOpen(open) {
      card.dataset.open = open ? '1' : '0';
      toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggleBtn.textContent = open ? 'Скрыть' : 'Подробнее';
    }

    toggleBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      setOpen(card.dataset.open !== '1');
    });

    copyBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      try {
        const text = JSON.stringify(rule || {}, null, 2);
        copyText(text, 'Правило скопировано');
      } catch (err) {
        copyText(String(rule || ''), 'Правило скопировано');
      }
    });

    deleteBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!_routingModel || !Array.isArray(_routingModel.rules)) return;
      _routingModel.rules.splice(idx, 1);
      markRoutingDirty(true);
      renderRules(true);
    });

    card.addEventListener('click', (e) => {
      const t = e.target;
      if (t && t.closest && t.closest('button, a, input, textarea, select')) return;
      setOpen(card.dataset.open !== '1');
    });

    return card;
  }

  function updateBalancerHeader(card, balancer) {
    const titleEl = card.querySelector('.routing-balancer-title');
    const tag = String(balancer.tag || '').trim() || 'без тега';
    if (titleEl) titleEl.textContent = 'Балансировщик: ' + tag;
  }

  function buildBalancerCard(balancer, idx) {
    const card = document.createElement('article');
    card.className = 'routing-balancer-card';
    card.dataset.idx = String(idx);

    const head = document.createElement('div');
    head.className = 'routing-balancer-head';

    const title = document.createElement('div');
    title.className = 'routing-balancer-title';
    title.textContent = 'Балансировщик: ' + (balancer.tag ? String(balancer.tag) : 'без тега');

    const actions = document.createElement('div');
    actions.className = 'routing-balancer-actions';

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'btn-secondary routing-balancer-delete';
    delBtn.textContent = '🗑';
    delBtn.title = 'Удалить балансировщик';

    const toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'routing-rule-toggle';
    toggleBtn.textContent = 'Подробнее';

    actions.appendChild(delBtn);
    actions.appendChild(toggleBtn);

    head.appendChild(title);
    head.appendChild(actions);

    const body = document.createElement('div');
    body.className = 'routing-rule-body';

    const form = document.createElement('div');
    form.className = 'routing-rule-form';

    const tagInput = createRuleInput(String(balancer.tag || ''), 'balancer-main', (val) => {
      setRuleValue(balancer, 'tag', val);
      updateBalancerHeader(card, balancer);
      markRoutingDirty(true);
    });
    form.appendChild(buildField('tag', tagInput, 'balancer.tag'));

    const fallbackInput = createRuleInput(String(balancer.fallbackTag || ''), 'direct', (val) => {
      setRuleValue(balancer, 'fallbackTag', val);
      markRoutingDirty(true);
    });
    form.appendChild(buildField('fallbackTag', fallbackInput, 'balancer.fallbackTag'));

    const selectorValues = normalizeListValue(balancer.selector);
    const selectorTa = createRuleTextarea(formatMultiValue(selectorValues), 'outbound-a, outbound-b', (raw) => {
      const arr = splitMultiValue(raw);
      setRuleValue(balancer, 'selector', arr);
      markRoutingDirty(true);
    });
    form.appendChild(buildField('selector', selectorTa, 'balancer.selector'));

    const strategyTa = createRuleTextarea('', '{"type":"random"}', (raw) => {
      const s = String(raw || '').trim();
      if (!s) {
        try { delete balancer.strategy; } catch (e) {}
        strategyTa.classList.remove('is-invalid');
        markRoutingDirty(true);
        return;
      }
      try {
        const obj = JSON.parse(s);
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error('bad_strategy');
        balancer.strategy = obj;
        strategyTa.classList.remove('is-invalid');
        markRoutingDirty(true);
      } catch (e) {
        strategyTa.classList.add('is-invalid');
      }
    });
    if (balancer.strategy) {
      try { strategyTa.value = JSON.stringify(balancer.strategy, null, 2); } catch (e) {}
    }
    form.appendChild(buildField('strategy (JSON)', strategyTa, 'balancer.strategy'));

    body.appendChild(form);
    card.appendChild(head);
    card.appendChild(body);

    function setOpen(open) {
      card.dataset.open = open ? '1' : '0';
      toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
      toggleBtn.textContent = open ? 'Скрыть' : 'Подробнее';
    }

    toggleBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      setOpen(card.dataset.open !== '1');
    });

    delBtn.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (!_routingModel || !Array.isArray(_routingModel.balancers)) return;
      _routingModel.balancers.splice(idx, 1);
      markRoutingDirty(true);
      renderBalancers();
    });

    card.addEventListener('click', (e) => {
      const t = e.target;
      if (t && t.closest && t.closest('button, a, input, textarea, select')) return;
      setOpen(card.dataset.open !== '1');
    });

    return card;
  }

  function setRulesEmpty(message) {
    const emptyEl = $(IDS.rulesEmpty);
    if (!emptyEl) return;
    emptyEl.textContent = message || '';
    emptyEl.style.display = message ? 'block' : 'none';
  }

  function recalcRuleStats() {
    const rules = _routingModel && Array.isArray(_routingModel.rules) ? _routingModel.rules : [];
    _rulesCache.total = rules.length;
    _rulesCache.geosite = 0;
    _rulesCache.geoip = 0;
    rules.forEach((rule) => {
      const geo = scanGeoUsage(rule || {});
      if (geo.geosite) _rulesCache.geosite += 1;
      if (geo.geoip) _rulesCache.geoip += 1;
    });
  }

  function updateRulesSummary(visibleCount) {
    const countEl = $(IDS.rulesCount);
    const geoEl = $(IDS.rulesGeo);
    if (countEl) {
      const total = _rulesCache.total || 0;
      if (typeof visibleCount === 'number' && visibleCount !== total) {
        countEl.textContent = (_routingModelDirty ? '• ' : '') + 'Правил: ' + total + ' (показано ' + visibleCount + ')';
      } else {
        countEl.textContent = (_routingModelDirty ? '• ' : '') + 'Правил: ' + total;
      }
    }
    if (geoEl) geoEl.textContent = formatGeoSummary(_rulesCache);
  }

  function applyRulesFilter() {
    const listEl = $(IDS.rulesList);
    if (!listEl) return;
    const filterEl = $(IDS.rulesFilter);
    const query = filterEl ? String(filterEl.value || '').trim().toLowerCase() : '';
    let visible = 0;
    Array.from(listEl.children || []).forEach((card) => {
      if (!query) {
        card.style.display = '';
        visible += 1;
        return;
      }
      const hay = String(card.dataset.search || '');
      const ok = hay.indexOf(query) !== -1;
      card.style.display = ok ? '' : 'none';
      if (ok) visible += 1;
    });
    updateRulesSummary(visible);
  }

  function renderBalancers() {
    const listEl = $(IDS.balancersList);
    if (!listEl) return;
    listEl.innerHTML = '';
    if (!_routingModel || !Array.isArray(_routingModel.balancers) || !_routingModel.balancers.length) {
      const empty = document.createElement('div');
      empty.className = 'routing-rule-empty';
      empty.textContent = 'Балансировщики не настроены.';
      listEl.appendChild(empty);
      return;
    }

    _routingModel.balancers.forEach((balancer, idx) => {
      const card = buildBalancerCard(balancer || {}, idx);
      listEl.appendChild(card);
    });
  }

  function renderRoutingSettings() {
    const domainStrategy = $(IDS.domainStrategy);
    if (domainStrategy) domainStrategy.value = String((_routingModel && _routingModel.domainStrategy) || '');
  }

  function renderRules(force) {
    const listEl = $(IDS.rulesList);
    if (!listEl) return;

    if (_routingModelDirty && !force) {
      applyRulesFilter();
      return;
    }

    const parsed = (!_routingModel || !_routingModelDirty) ? ensureRoutingModel() : { error: null };
    listEl.innerHTML = '';

    if (parsed.error) {
      const msg = parsed.error === 'empty'
        ? 'Routing пуст. Добавь правила в routing.rules.'
        : ('Не удалось разобрать JSON: ' + (parsed.error && parsed.error.message ? parsed.error.message : parsed.error));
      setRulesEmpty(msg);
      recalcRuleStats();
      updateRulesSummary(0);
      renderBalancers();
      return;
    }

    renderRoutingSettings();
    renderBalancers();

    const rules = _routingModel && Array.isArray(_routingModel.rules) ? _routingModel.rules : [];
    if (!rules.length) {
      setRulesEmpty('В routing.rules пока нет правил.');
      recalcRuleStats();
      updateRulesSummary(0);
      return;
    }

    setRulesEmpty('');

    rules.forEach((rule, idx) => {
      const card = buildRuleCard(rule || {}, idx);
      listEl.appendChild(card);
    });

    recalcRuleStats();
    applyRulesFilter();
  }

  function scheduleRulesRender(force) {
    if (_routingModelDirty && !force) return;
    if (_rulesRenderTimer) {
      try { clearTimeout(_rulesRenderTimer); } catch (e) {}
    }
    _rulesRenderTimer = setTimeout(() => {
      _rulesRenderTimer = null;
      renderRules(force);
    }, 180);
  }

  function addRule() {
    const parsed = ensureRoutingModel();
    if (parsed.error) {
      setStatus('Не удалось прочитать routing для добавления правила.', true);
      return;
    }
    _routingModel.rules.push({});
    markRoutingDirty(true);
    renderRules(true);
  }

  function addBalancer() {
    const parsed = ensureRoutingModel();
    if (parsed.error) {
      setStatus('Не удалось прочитать routing для добавления балансировщика.', true);
      return;
    }
    _routingModel.balancers.push({ tag: '', selector: [] });
    markRoutingDirty(true);
    renderBalancers();
  }

  async function applyRoutingModel() {
    if (!_routingModel) {
      const parsed = ensureRoutingModel();
      if (parsed.error) {
        setStatus('Не удалось разобрать routing JSON.', true);
        return;
      }
    }

    const rawText = getRoutingText();
    if (hasUserComments(rawText)) {
      const ok = await confirmCommentsLoss('Применение через UI');
      if (!ok) return;
    }

    const parsed = parseRoutingText();
    let root = null;
    let hasRoutingKey = true;
    if (!parsed.error && parsed.obj && typeof parsed.obj === 'object' && !Array.isArray(parsed.obj)) {
      root = parsed.obj;
      hasRoutingKey = Object.prototype.hasOwnProperty.call(root, 'routing');
    } else if (_routingRoot && typeof _routingRoot === 'object') {
      root = _routingRoot;
      hasRoutingKey = _routingRootHasKey;
    } else {
      root = {};
      hasRoutingKey = true;
    }

    if (hasRoutingKey) {
      root.routing = _routingModel;
    } else {
      root = _routingModel;
    }

    try {
      const text = JSON.stringify(root, null, 2);
      if (_cm) {
        _cm.setValue(text);
        _cm.scrollTo(0, 0);
      } else {
        const ta = $(IDS.textarea);
        if (ta) ta.value = text;
      }
      markRoutingDirty(false);
      validate();
      scheduleRulesRender(true);
      setStatus('Routing обновлён из интерактивного редактора.', false);
    } catch (e) {
      setStatus('Не удалось сохранить routing JSON.', true);
    }
  }

  function reloadRoutingModel() {
    const parsed = ensureRoutingModel();
    if (parsed.error) {
      setStatus('Не удалось перечитать routing JSON.', true);
      return;
    }
    renderRules(true);
    setStatus('Routing перечитан из JSON.', false);
  }

  function copyText(text, okMsg) {
    const s = String(text || '');
    if (navigator && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(s).then(
        () => { if (okMsg) toast(okMsg, false); },
        () => { if (okMsg) toast('Не удалось скопировать', true); }
      );
      return;
    }
    try {
      const ta = document.createElement('textarea');
      ta.value = s;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      document.body.removeChild(ta);
      if (okMsg) toast(okMsg, false);
    } catch (e) {
      if (okMsg) toast('Не удалось скопировать', true);
    }
  }

  const DAT_PREF_KEY = 'xkeen-routing-dat-v1';
  const DAT_MAP = {
    geosite: {
      filename: 'geosite.dat',
      dir: IDS.datGeositeDir,
      name: IDS.datGeositeName,
      url: IDS.datGeositeUrl,
      meta: IDS.datGeositeMeta,
      upload: IDS.datGeositeUpload,
      download: IDS.datGeositeDownload,
      update: IDS.datGeositeUpdate,
      file: IDS.datGeositeFile,
    },
    geoip: {
      filename: 'geoip.dat',
      dir: IDS.datGeoipDir,
      name: IDS.datGeoipName,
      url: IDS.datGeoipUrl,
      meta: IDS.datGeoipMeta,
      upload: IDS.datGeoipUpload,
      download: IDS.datGeoipDownload,
      update: IDS.datGeoipUpdate,
      file: IDS.datGeoipFile,
    },
  };

  function guessDatDir() {
    const rf = (window.XKEEN_FILES && window.XKEEN_FILES.routing) ? String(window.XKEEN_FILES.routing) : '';
    let base = '';
    if (rf && rf.includes('/')) {
      const dir = rf.slice(0, rf.lastIndexOf('/'));
      base = dir.endsWith('/configs') ? dir.slice(0, -('/configs'.length)) : dir;
    }
    if (!base) base = '/opt/etc/xray';
    return base.replace(/\/+$/, '');
  }

  function readDatPrefs() {
    try {
      const raw = localStorage.getItem(DAT_PREF_KEY);
      if (raw) return JSON.parse(raw) || {};
    } catch (e) {}
    return {};
  }

  function writeDatPrefs(prefs) {
    try { localStorage.setItem(DAT_PREF_KEY, JSON.stringify(prefs || {})); } catch (e) {}
  }

  function initDatInputs() {
    const prefs = readDatPrefs();
    Object.keys(DAT_MAP).forEach((kind) => {
      const cfg = DAT_MAP[kind];
      const dirEl = $(cfg.dir);
      const nameEl = $(cfg.name);
      const urlEl = $(cfg.url);
      if (dirEl) dirEl.value = String((prefs[kind] && prefs[kind].dir) || guessDatDir());
      if (nameEl) nameEl.value = String((prefs[kind] && prefs[kind].name) || cfg.filename);
      if (urlEl) urlEl.value = String((prefs[kind] && prefs[kind].url) || '');
    });
  }

  function persistDatPrefs() {
    const prefs = readDatPrefs();
    Object.keys(DAT_MAP).forEach((kind) => {
      const cfg = DAT_MAP[kind];
      const dirEl = $(cfg.dir);
      const nameEl = $(cfg.name);
      const urlEl = $(cfg.url);
      prefs[kind] = {
        dir: dirEl ? String(dirEl.value || '').trim() : '',
        name: nameEl ? String(nameEl.value || '').trim() : '',
        url: urlEl ? String(urlEl.value || '').trim() : '',
      };
    });
    writeDatPrefs(prefs);
  }

  function fmtBytes(n) {
    const num = Number(n || 0);
    if (!Number.isFinite(num) || num <= 0) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB'];
    let idx = 0;
    let val = num;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx += 1;
    }
    return val.toFixed(val >= 10 || idx === 0 ? 0 : 1) + ' ' + units[idx];
  }

  function fmtTs(ts) {
    const n = Number(ts || 0);
    if (!Number.isFinite(n) || n <= 0) return '—';
    try {
      return new Date(n * 1000).toLocaleString('ru-RU');
    } catch (e) {
      return new Date(n * 1000).toISOString().slice(0, 19).replace('T', ' ');
    }
  }

  function setDatStatus(message, isError) {
    const el = $(IDS.datStatus);
    if (el) el.textContent = String(message || '');
    if (message) toast(message, !!isError);
  }

  function datGetField(kind, key) {
    const cfg = DAT_MAP[kind];
    if (!cfg) return '';
    const el = $(cfg[key]);
    return el ? String(el.value || '').trim() : '';
  }

  function datBuildPath(kind) {
    const cfg = DAT_MAP[kind];
    if (!cfg) return '';
    const dir = datGetField(kind, 'dir');
    const name = datGetField(kind, 'name');
    const dirClean = String(dir || '').trim();
    const nameClean = String(name || '').trim();
    if (dirClean && dirClean.toLowerCase().endsWith('.dat') && !nameClean) {
      return dirClean;
    }
    if (!dirClean) return nameClean;
    if (!nameClean) return dirClean;
    return dirClean.replace(/\/+$/, '') + '/' + nameClean;
  }

  async function refreshDatStatus() {
    const kinds = Object.keys(DAT_MAP);
    const paths = [];
    const kindsChecked = [];
    kinds.forEach((k) => {
      const path = datBuildPath(k);
      const metaEl = $(DAT_MAP[k].meta);
      if (!path) {
        if (metaEl) metaEl.textContent = 'путь не задан';
        return;
      }
      kindsChecked.push(k);
      paths.push(path);
    });
    if (!paths.length) return;
    try {
      const res = await fetch('/api/fs/stat-batch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ target: 'local', paths }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data || !data.ok) {
        const msg = (data && data.error) ? data.error : ('HTTP ' + res.status);
        setDatStatus('Не удалось получить статусы DAT: ' + msg, true);
        return;
      }
      const items = Array.isArray(data.items) ? data.items : [];
      items.forEach((item, i) => {
        const kind = kindsChecked[i];
        const metaEl = $(DAT_MAP[kind].meta);
        if (!metaEl) return;
        if (!item || item.error === 'forbidden') {
          metaEl.textContent = 'нет доступа';
          return;
        }
        if (!item.exists) {
          metaEl.textContent = 'нет файла';
          return;
        }
        if (item.type && item.type !== 'file') {
          metaEl.textContent = 'не файл';
          return;
        }
        metaEl.textContent = fmtBytes(item.size) + ' · ' + fmtTs(item.mtime);
      });
    } catch (e) {
      setDatStatus('Ошибка получения статуса DAT.', true);
    }
  }

  async function confirmOverwrite(path) {
    const message = 'Файл уже существует. Перезаписать?\n' + String(path || '');
    try {
      if (window.XKeen && window.XKeen.ui && typeof window.XKeen.ui.confirm === 'function') {
        return await window.XKeen.ui.confirm({
          title: 'Перезаписать файл',
          message,
          okText: 'Перезаписать',
          cancelText: 'Отмена',
          danger: true,
        });
      }
    } catch (e) {}
    try { return window.confirm(message); } catch (e) {}
    return false;
  }

  async function uploadDat(kind, file, overwrite) {
    const path = datBuildPath(kind);
    if (!path) {
      setDatStatus('Укажи папку и имя для ' + kind + '.dat', true);
      return;
    }
    const form = new FormData();
    form.append('file', file);
    const qs = new URLSearchParams({
      target: 'local',
      path,
      overwrite: overwrite ? '1' : '0',
    });
    try {
      const res = await fetch('/api/fs/upload?' + qs.toString(), { method: 'POST', body: form });
      let data = null;
      try { data = await res.json(); } catch (e) {}
      if (res.status === 409 && !overwrite) {
        const ok = await confirmOverwrite(path);
        if (ok) return uploadDat(kind, file, true);
        return;
      }
      if (!res.ok || !data || !data.ok) {
        const msg = (data && data.error) ? data.error : ('HTTP ' + res.status);
        setDatStatus('Ошибка загрузки DAT: ' + msg, true);
        return;
      }
      setDatStatus('DAT-файл обновлён: ' + path, false);
      refreshDatStatus();
    } catch (e) {
      setDatStatus('Ошибка загрузки DAT.', true);
    }
  }

  async function downloadDat(kind) {
    const path = datBuildPath(kind);
    if (!path) {
      setDatStatus('Укажи папку и имя для ' + kind + '.dat', true);
      return;
    }
    const qs = new URLSearchParams({ target: 'local', path });
    try {
      const res = await fetch('/api/fs/download?' + qs.toString());
      if (!res.ok) {
        let data = null;
        try { data = await res.json(); } catch (e) {}
        const msg = (data && data.error) ? data.error : ('HTTP ' + res.status);
        setDatStatus('Ошибка скачивания DAT: ' + msg, true);
        return;
      }
      const blob = await res.blob();
      const fname = path.split('/').pop() || (kind + '.dat');
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = fname;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      setDatStatus('DAT-файл скачан: ' + fname, false);
    } catch (e) {
      setDatStatus('Ошибка скачивания DAT.', true);
    }
  }

  async function updateDatFromUrl(kind) {
    const path = datBuildPath(kind);
    const url = datGetField(kind, 'url');
    if (!path) {
      setDatStatus('Укажи папку и имя для ' + kind + '.dat', true);
      return;
    }
    if (!url) {
      setDatStatus('Укажи URL для ' + kind + '.dat', true);
      return;
    }
    try {
      const res = await fetch('/api/routing/dat/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path, url, kind }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data || !data.ok) {
        const msg = (data && data.error) ? data.error : ('HTTP ' + res.status);
        setDatStatus('Ошибка обновления DAT: ' + msg, true);
        return;
      }
      setDatStatus('DAT-файл обновлён: ' + path, false);
      refreshDatStatus();
    } catch (e) {
      setDatStatus('Ошибка обновления DAT.', true);
    }
  }

  function wireDatUI() {
    initDatInputs();
    persistDatPrefs();

    Object.keys(DAT_MAP).forEach((kind) => {
      const cfg = DAT_MAP[kind];
      const dirEl = $(cfg.dir);
      const nameEl = $(cfg.name);
      const urlEl = $(cfg.url);
      const uploadBtn = $(cfg.upload);
      const downloadBtn = $(cfg.download);
      const updateBtn = $(cfg.update);
      const fileInput = $(cfg.file);

      if (dirEl && (!dirEl.dataset || dirEl.dataset.xkeenWired !== '1')) {
        dirEl.addEventListener('change', persistDatPrefs);
        dirEl.addEventListener('blur', persistDatPrefs);
        if (dirEl.dataset) dirEl.dataset.xkeenWired = '1';
      }
      if (nameEl && (!nameEl.dataset || nameEl.dataset.xkeenWired !== '1')) {
        nameEl.addEventListener('change', persistDatPrefs);
        nameEl.addEventListener('blur', persistDatPrefs);
        if (nameEl.dataset) nameEl.dataset.xkeenWired = '1';
      }
      if (urlEl && (!urlEl.dataset || urlEl.dataset.xkeenWired !== '1')) {
        urlEl.addEventListener('change', persistDatPrefs);
        urlEl.addEventListener('blur', persistDatPrefs);
        if (urlEl.dataset) urlEl.dataset.xkeenWired = '1';
      }

      if (uploadBtn && (!uploadBtn.dataset || uploadBtn.dataset.xkeenWired !== '1')) {
        uploadBtn.addEventListener('click', (e) => {
          e.preventDefault();
          if (fileInput) {
            fileInput.value = '';
            fileInput.click();
          }
        });
        if (uploadBtn.dataset) uploadBtn.dataset.xkeenWired = '1';
      }

      if (fileInput && (!fileInput.dataset || fileInput.dataset.xkeenWired !== '1')) {
        fileInput.addEventListener('change', () => {
          const f = fileInput.files && fileInput.files[0];
          if (!f) return;
          if (nameEl) {
            const current = String(nameEl.value || '').trim();
            const defName = cfg.filename;
            if (!current || current === defName) {
              nameEl.value = f.name || defName;
              persistDatPrefs();
            }
          }
          uploadDat(kind, f, false);
        });
        if (fileInput.dataset) fileInput.dataset.xkeenWired = '1';
      }

      if (downloadBtn && (!downloadBtn.dataset || downloadBtn.dataset.xkeenWired !== '1')) {
        downloadBtn.addEventListener('click', (e) => {
          e.preventDefault();
          downloadDat(kind);
        });
        if (downloadBtn.dataset) downloadBtn.dataset.xkeenWired = '1';
      }

      if (updateBtn && (!updateBtn.dataset || updateBtn.dataset.xkeenWired !== '1')) {
        updateBtn.addEventListener('click', (e) => {
          e.preventDefault();
          updateDatFromUrl(kind);
        });
        if (updateBtn.dataset) updateBtn.dataset.xkeenWired = '1';
      }
    });

    const refreshBtn = $(IDS.datRefresh);
    if (refreshBtn && (!refreshBtn.dataset || refreshBtn.dataset.xkeenWired !== '1')) {
      refreshBtn.addEventListener('click', (e) => {
        e.preventDefault();
        refreshDatStatus();
      });
      if (refreshBtn.dataset) refreshBtn.dataset.xkeenWired = '1';
    }

    refreshDatStatus();
  }

  function wireRoutingHelpButtons() {
    if (_routingHelpWired) return;
    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest ? e.target.closest('.routing-help-btn') : null;
      if (!btn) return;
      e.preventDefault();
      e.stopPropagation();
      const key = btn.dataset ? btn.dataset.doc : '';
      openFieldHelp(key);
    }, true);
    _routingHelpWired = true;
  }

  function wireButton(btnId, handler) {
    const btn = $(btnId);
    if (!btn) return;
    if (btn.dataset && btn.dataset.xkeenWired === '1') return;

    btn.addEventListener('click', (e) => {
      e.preventDefault();
      try {
        Promise.resolve(handler()).catch((err) => {
          try { console.error(err); } catch (e) {}
        });
      } catch (err) {
        try { console.error(err); } catch (e) {}
      }
    });
    if (btn.dataset) btn.dataset.xkeenWired = '1';
  }

  function wireUI() {
    // Main buttons
    wireButton(IDS.btnSave, () => {
      // keep legacy behavior: validate before save
      if (validate()) save();
      else setStatus('Ошибка: некорректный JSON.', true);
    });
    wireButton(IDS.btnFormat, format);
    wireButton(IDS.btnBackup, backup);
    wireButton(IDS.btnRestoreAuto, restoreAuto);

    // Optional utilities
    wireButton(IDS.btnClearComments, clearComments);
    wireButton(IDS.btnSort, sortRules);

    // Collapse header
    const header = $(IDS.header);
    if (header && !(header.dataset && header.dataset.xkeenWired === '1')) {
      header.addEventListener('click', (e) => {
        const t = e.target;
        if (t && t.closest && t.closest('button, a, input, textarea, select, label')) return;
        toggleCard();
      });
      if (header.dataset) header.dataset.xkeenWired = '1';
    }
    // Help line
    const help = $(IDS.helpLine);
    if (help && !(help.dataset && help.dataset.xkeenWired === '1')) {
      help.addEventListener('click', (e) => {
        e.preventDefault();
        openHelp();
      });
      if (help.dataset) help.dataset.xkeenWired = '1';
    }

    wireRoutingHelpButtons();

    wireButton(IDS.rulesRefresh, () => renderRules(true));
    const filter = $(IDS.rulesFilter);
    if (filter && !(filter.dataset && filter.dataset.xkeenWired === '1')) {
      filter.addEventListener('input', () => {
        applyRulesFilter();
      });
      if (filter.dataset) filter.dataset.xkeenWired = '1';
    }

    wireButton(IDS.rulesAdd, addRule);
    wireButton(IDS.rulesApply, applyRoutingModel);
    wireButton(IDS.rulesReload, reloadRoutingModel);
    wireButton(IDS.balancerAdd, addBalancer);

    const domainStrategy = $(IDS.domainStrategy);
    if (domainStrategy && (!domainStrategy.dataset || domainStrategy.dataset.xkeenWired !== '1')) {
      domainStrategy.addEventListener('change', () => {
        if (!_routingModel) {
          const parsed = ensureRoutingModel();
          if (parsed.error) return;
        }
        setRuleValue(_routingModel, 'domainStrategy', domainStrategy.value);
        markRoutingDirty(true);
      });
      if (domainStrategy.dataset) domainStrategy.dataset.xkeenWired = '1';
    }

    wireCollapse(IDS.rulesHeader, IDS.rulesBody, IDS.rulesArrow, renderRules);
    wireCollapse(IDS.datHeader, IDS.datBody, IDS.datArrow, refreshDatStatus);

    wireDatUI();
  }

  function createEditor() {
    const textarea = $(IDS.textarea);
    if (!textarea || !window.CodeMirror) return null;

    // If main.js provides shared keybindings, reuse them.
    let cmExtraKeysCommon = null;
    try {
      if (typeof window.buildCmExtraKeysCommon === 'function') {
        cmExtraKeysCommon = window.buildCmExtraKeysCommon();
      }
    } catch (e) {}

    const extraKeys = Object.assign({}, cmExtraKeysCommon || {}, {
      'Ctrl-F': 'findPersistent',
      'Cmd-F': 'findPersistent',
      'Ctrl-G': 'findNext',
      'Cmd-G': 'findNext',
      'Shift-Ctrl-G': 'findPrev',
      'Shift-Cmd-G': 'findPrev',
      'Ctrl-H': 'replace',
      'Shift-Ctrl-H': 'replaceAll',
    });

    const cm = window.CodeMirror.fromTextArea(textarea, {
      // Routing supports JSON with comments (raw *.jsonc is saved alongside the
      // cleaned JSON for xray), so enable commenting in the editor.
      mode: { name: 'jsonc' },
      theme: 'material-darker',
      lineNumbers: true,
      styleActiveLine: true,
      showIndentGuides: true,
      matchBrackets: true,
      autoCloseBrackets: true,
      highlightSelectionMatches: true,
      showTrailingSpace: true,
      rulers: [{ column: 120 }],
      lineWrapping: true,
      foldGutter: true,
      gutters: ['CodeMirror-linenumbers', 'CodeMirror-foldgutter', 'CodeMirror-lint-markers'],

      // Prefer brace+comment folding when available (requires addon/fold/comment-fold.js)
      foldOptions: (function() {
        try {
          const F = window.CodeMirror && window.CodeMirror.fold;
          if (!F) return undefined;
          const finders = [];
          if (typeof F.brace === 'function') finders.push(F.brace);
          if (typeof F.comment === 'function') finders.push(F.comment);
          if (finders.length >= 2 && typeof F.combine === 'function') return { rangeFinder: F.combine.apply(null, finders) };
          if (finders.length === 1) return { rangeFinder: finders[0] };
          return undefined;
        } catch (e) {
          return undefined;
        }
      })(),

      // IMPORTANT: JSONC-aware lint (strip comments first)
      lint: { getAnnotations: jsoncLint, async: false },

      tabSize: 2,
      indentUnit: 2,
      indentWithTabs: false,
      extraKeys,
      // Continue line/block comments on Enter (requires addon/comment/continuecomment.js)
      continueComments: true,
      viewportMargin: Infinity,
    });

    // Add an overlay to highlight lines starting with '#' as comments (JSONC extension).
    try {
      if (cm && typeof cm.addOverlay === 'function') {
        const hashCommentOverlay = {
          token: function(stream) {
            if (stream.sol()) {
              stream.eatSpace();
              if (stream.peek && stream.peek() === '#') {
                stream.skipToEnd();
                return 'comment';
              }
            }
            stream.skipToEnd();
            return null;
          }
        };
        cm.addOverlay(hashCommentOverlay);
      }
    } catch (e) {}

    // Cosmetic class + toolbar if present in legacy main.js
    try {
      if (cm.getWrapperElement) {
        cm.getWrapperElement().classList.add('xkeen-cm');
        if (typeof window.xkeenAttachCmToolbar === 'function' && window.XKEEN_CM_TOOLBAR_DEFAULT) {
          window.xkeenAttachCmToolbar(cm, window.XKEEN_CM_TOOLBAR_DEFAULT);
        }
      }
    } catch (e) {}

    cm.on('change', () => {
      validate();
      scheduleRulesRender();
    });

    return cm;
  }

  function init() {
    const textarea = $(IDS.textarea);
    if (!textarea) return;
    if (_inited) return;
    _inited = true;

    _cm = createEditor();
    XKeen.state.routingEditor = _cm;

    // Notify theme module that editors are ready (safe to dispatch multiple times)
    try { document.dispatchEvent(new CustomEvent('xkeen-editors-ready')); } catch (e) {}

    wireUI();
    load();
  }

  XKeen.routing = {
    init,
    load,
    save,
    validate,
    format,
    clearComments,
    sortRules,
    backup,
    restoreAuto,
    toggleCard,
    openHelp,
    closeHelp,
    setError,
    renderRules,
    refreshDatStatus,
  };

  // Alias for consistency with other feature modules.
  XKeen.features.routing = XKeen.routing;
})();
