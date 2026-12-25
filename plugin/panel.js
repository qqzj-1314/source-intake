(() => {
  const $ = id => document.getElementById(id);
  const KINDS = ['csp', 'js', 'css', 'cls'];
  const KIND_TEXT = { csp: 'CSP', js: 'JS', css: 'CSS', cls: 'CLS', attachment: '附件' };
  const DEFAULT_ROUTES = {
    hisui: {
      csp: 'frontend/csp',
      js: 'frontend/scripts/dhcnewpro/dhcemc',
      css: 'frontend/scripts/dhcnewpro/dhcemc/css',
      cls: 'backend',
    },
    flat: { csp: '', js: '', css: '', cls: '' },
  };
  const STATUS_TEXT = {
    ready: '可导入', same: '内容一致', exists: '同名文件', pending: '待补充', invalid: '无效', conflict: '目标重复',
    written: '已写入', replaced: '已替换', 'skipped-same': '已跳过（一致）', 'skipped-existing': '已跳过（同名）',
    failed: '失败', 'rolled-back': '已回滚', 'rollback-failed': '回滚失败', 'skipped-not-attempted': '未执行',
    blocked: '整批阻塞', completed: '完成', 'no-write': '无写入', 'tracking-failed': '清单保存失败',
  };
  const state = {
    ready: false, busy: false, busyToken: 0, epoch: 0, settings: null, defaults: { profile: 'hisui', routes: DEFAULT_ROUTES.hisui, cls_layout: 'package' },
    root: '', projectName: '', profile: 'hisui', routes: { ...DEFAULT_ROUTES.hisui }, clsLayout: 'package',
    requirement: { system: 'manual', id: '', title: '', description: '', url: '', prompt: '', updated_at: '' },
    requirementOrigin: null, bosResults: [], bosSelected: -1, bosRevision: 0, bosBusy: false, bosApplyRevision: 0,
    bosMultiMode: false, linkedRequirements: [],
    sources: [], nextSourceId: 1, sessionId: randomId(), preview: null, previewBlocked: false, revision: 0,
    remote: { manifest: null, selected: new Set() },
    projectKey: '', historyQuery: '', historyResponse: null,
    tabs: { open: ['requirement', 'remote', 'paste', 'code-preview'], active: 'requirement' },
    panes: { leftCollapsed: false, rightCollapsed: false },
    treeExpanded: new Set(),
  };
  const TAB_DEFS = [
    { id: 'requirement', label: '关联需求' },
    { id: 'remote', label: '拉取代码' },
    { id: 'paste', label: '粘贴代码' },
    { id: 'code-preview', label: '代码预览' },
    { id: 'sources', label: '来源清单' },
    { id: 'attachments', label: '需求附件' },
    { id: 'rules', label: '目录规则' },
    { id: 'history', label: '已有需求' },
    { id: 'plan', label: '预览与导入' },
    { id: 'prompts', label: 'AI 提示词' },
  ];
  const DEFAULT_TABS = ['requirement', 'remote', 'paste', 'code-preview'];
  const projectDrafts = new Map();
  const tabScrolls = new Map();
  let treeModel = new Map();
  const treeLoading = new Set();
  let treeEpoch = 0;
  let codeView = { items: [], index: 0 };
  let codeViewRevision = 0;
  const rowRefs = new Map();
  const IMAGE_NAME = /\.(png|jpe?g|gif|webp|bmp)$/i;
  let activeContentId = null;
  let contentPreviewRevision = 0;
  const imagePasteQueue = [];
  let processingImagePaste = false;
  let queuedImages = 0;

  async function imageUrl(entry) {
    // Re-read on every explicit preview so external file edits do not show a stale image.
    const image = await hostCall('panel_image_preview', { path: entry.path });
    if (!/^data:image\/(png|jpeg|gif|webp|bmp);base64,/.test(image?.data_url || '')) throw new Error('图片预览返回无效。');
    return image.data_url;
  }

  async function showContent(entry) {
    activeContentId = entry.id;
    const requestRevision = ++contentPreviewRevision;
    const dialog = $('content-preview');
    $('content-preview-title').textContent = entry.filename || (entry.kind === 'text' ? `粘贴内容 #${entry.number}` : basename(entry.path));
    $('content-code').hidden = true;
    $('image-scroll').hidden = true;
    $('image-size').hidden = true;
    $('content-preview-error').hidden = true;
    $('content-image').removeAttribute('src');
    $('content-image').classList.remove('original');
    $('image-size').textContent = '原始尺寸';
    if (!dialog.open) dialog.showModal();
    if (entry.kind === 'text') {
      $('content-preview-meta').textContent = `${entry.text.length} 字符 · 只读原文预览`;
      $('content-code').textContent = entry.text;
      $('content-code').hidden = false;
      return;
    }
    $('content-preview-meta').textContent = '正在加载图片…';
    try {
      const url = await imageUrl(entry);
      if (activeContentId !== entry.id || requestRevision !== contentPreviewRevision || !dialog.open) return;
      entry.imageUrl = url;
      const image = $('content-image');
      image.onload = () => {
        if (activeContentId === entry.id && requestRevision === contentPreviewRevision) $('content-preview-meta').textContent = `${image.naturalWidth} × ${image.naturalHeight} · 图片预览`;
      };
      image.onerror = () => {
        if (activeContentId !== entry.id || requestRevision !== contentPreviewRevision) return;
        $('content-preview-meta').textContent = '无法预览图片';
        $('image-size').hidden = true;
        $('content-preview-error').textContent = '浏览器无法解码这张图片，附件仍保留；可保存为 PNG/JPEG 后重新添加。';
        $('content-preview-error').hidden = false;
      };
      image.src = url;
      $('image-scroll').hidden = false;
      $('image-size').hidden = false;
    } catch (error) {
      if (activeContentId !== entry.id || requestRevision !== contentPreviewRevision || !dialog.open) return;
      $('content-preview-meta').textContent = '';
      $('content-preview-error').textContent = error.message;
      $('content-preview-error').hidden = false;
    }
  }

  function randomId() {
    if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
    return `panel-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function hostCall(name, args = {}) {
    if (!window.sourceIntakeHost) return Promise.reject(new Error('请从 Codex 左侧的源码导入入口打开面板'));
    return window.sourceIntakeHost.call(name, args);
  }

  const rootInput = $('root');
  const projectNameInput = $('project-name');
  const recentSelect = $('recent-roots');
  const profileSelect = $('profile');
  const clsSelect = $('cls-layout');
  const routeInputs = { csp: $('route-csp'), js: $('route-js'), css: $('route-css'), cls: $('route-cls') };
  const requirementInputs = {
    id: $('requirement-id'), title: $('requirement-title'),
    description: $('requirement-description'), url: $('requirement-url'), prompt: $('requirement-prompt'),
  };
  const bosInputs = {
    id: $('bos-id'), tuser: $('bos-tuser'), tgroup: $('bos-tgroup'),
    date: $('bos-date'), date2: $('bos-date2'), title: $('bos-title'),
  };
  const bosQueryButton = $('bos-query');
  const bosCancelButton = $('bos-cancel');
  const bosApplyButton = $('bos-apply');
  const bosAppendButton = $('bos-append');
  const bosLinked = $('bos-linked');
  const bosLinkedList = $('bos-linked-list');
  const bosLinkedCount = $('bos-linked-count');
  const clearPanelButton = $('clear-panel');
  const bosResults = $('bos-results');
  const conflictSelect = $('conflict');
  const sourceList = $('source-list');
  const sourceEmpty = $('source-empty');
  const sourceCount = $('source-count');
  const pasteBox = $('paste-box');
  const pasteFilename = $('paste-filename');
  const pasteText = $('paste-text');
  const previewSummary = $('preview-summary');
  const resultBox = $('result');
  const statusLine = $('status');
  const previewButton = $('preview');
  const importButton = $('import');
  const buttons = ['choose-directory', 'collect-clipboard', 'choose-files', 'paste-code', 'add-paste', 'cancel-paste', 'preview', 'create-empty', 'choose-attachments', 'attachment-clipboard', 'capture-screenshot', 'search-requirements', 'switch-manual']
    .map(id => $(id));

  function setConnection(kind, text) {
    $('online-dot').className = `dot${kind ? ` ${kind}` : ''}`;
    $('connection-label').textContent = text;
  }

  function beginBusy() {
    const token = ++state.busyToken;
    state.busy = true;
    updateControls();
    return token;
  }

  function endBusy(token) {
    if (token !== state.busyToken) return;
    state.busy = false;
    updateControls();
  }

  function isCurrent(token, epoch) {
    return token === state.busyToken && epoch === state.epoch;
  }

  function setStatus(text, error = false) {
    statusLine.textContent = text || '';
    statusLine.className = `status-line${error ? ' error' : ''}`;
  }

  function setSummary(text, tone = '') {
    previewSummary.textContent = text;
    previewSummary.className = `summary${tone ? ` ${tone}` : ''}`;
    $('footer-summary').textContent = text || '';
    $('footer-summary').className = `footer-summary${tone ? ` ${tone}` : ''}`;
  }

  function setBosStatus(text, error = false) {
    $('bos-query-status').textContent = text || '';
    $('bos-query-status').className = `status-line${error ? ' error' : ''}`;
  }

  function linkedMode() {
    return state.linkedRequirements.length > 0;
  }

  function unlockRequirementFields() {
    for (const name of ['id', 'title', 'description', 'url']) requirementInputs[name].disabled = false;
  }

  function linkedTitle(linked) {
    return linked.map(item => `${item.id} · ${item.title}`).join('；').slice(0, 500);
  }

  function linkedDescription(linked) {
    const lines = linked.map(item => `${item.id} · ${item.title}（操作时间：${item.updated_at || '未提供'}）`);
    return [`并列关联 ${linked.length} 条 BOS 需求：`, ...lines].join('\n').slice(0, 20000);
  }

  function linkedUpdatedAt(linked) {
    return linked.map(item => String(item.updated_at || '')).filter(Boolean).sort().at(-1) || '';
  }

  function linkedRequirementPayload(linked) {
    return linked.map(item => ({
      system: 'BOS', id: item.id, title: item.title, description: item.description,
      updated_at: item.updated_at, url: item.url || '',
    }));
  }

  function syncLinkedRequirementState() {
    if (!linkedMode()) return;
    const linked = state.linkedRequirements.map(item => item.requirement);
    state.requirement = {
      ...state.requirement,
      system: 'BOS',
      id: linked.map(item => item.id).join(','),
      title: linkedTitle(linked),
      description: linkedDescription(linked),
      url: '',
      updated_at: linkedUpdatedAt(linked),
    };
    state.requirementOrigin = { system: 'BOS', id: state.requirement.id };
    for (const [name, input] of Object.entries(requirementInputs)) input.value = state.requirement[name] ?? '';
    for (const name of ['id', 'title', 'description', 'url']) requirementInputs[name].disabled = true;
    renderRequirementOrigin();
  }

  function renderLinkedRequirements() {
    clear(bosLinkedList);
    const items = state.linkedRequirements;
    bosLinked.hidden = items.length === 0;
    bosLinkedCount.textContent = items.length ? `${items.length} 条并列` : '';
    if (!items.length) return;
    for (const item of items) {
      const requirement = item.requirement;
      const article = el('article', 'source-item');
      article.setAttribute('data-linked-id', requirement.id);
      const head = el('div', 'source-head');
      head.appendChild(el('span', 'source-name', `${requirement.id} · ${requirement.title}`));
      if (item.collecting) head.appendChild(el('span', 'badge pending', '收集材料中'));
      else if (item.collectError) head.appendChild(el('span', 'badge invalid', '材料收集失败'));
      else if ((item.materialFailures || []).length) head.appendChild(el('span', 'badge exists', '部分材料未收集'));
      const remove = el('button', 'btn small danger', '解除');
      remove.type = 'button';
      remove.setAttribute('data-requirement-id', requirement.id);
      remove.addEventListener('click', () => removeLinkedRequirement(requirement.id));
      head.appendChild(remove);
      article.appendChild(head);
      article.appendChild(el('p', 'source-notes', `操作时间：${requirement.updated_at || '未提供'}`));
      if (item.collectError) article.appendChild(el('p', 'source-notes error', `材料收集失败：${item.collectError}`));
      if ((item.materialFailures || []).length) {
        const failures = item.materialFailures;
        const details = failures.slice(0, 3).map(failure => `${failure.filename || failure.url || '附件'}：${failure.message || '下载失败'}`).join('；');
        article.appendChild(el('p', 'source-notes error', `${failures.length} 项材料未收集：${details}${failures.length > 3 ? ' 等' : ''}`));
      }
      if (item.record) article.appendChild(renderBosRecordDetails(item));
      bosLinkedList.appendChild(article);
    }
  }

  function removeLinkedRequirement(requirementId) {
    if (state.busy) return;
    const index = state.linkedRequirements.findIndex(item => item.requirement.id === requirementId);
    if (index < 0) return;
    state.bosApplyRevision++;
    state.linkedRequirements.splice(index, 1);
    $('bos-material-status').textContent = '';
    if (!state.bosBusy && !state.bosResults.length) {
      setBosStatus(`已解除需求 ${requirementId}，当前关联 ${state.linkedRequirements.length} 条。`);
    }
    const removedItems = state.sources.filter(item => item.bosAuto && item.bosRequirementId === requirementId);
    state.sources = state.sources.filter(item => !(item.bosAuto && item.bosRequirementId === requirementId));
    for (const item of removedItems) rowRefs.delete(item.id);
    if (removedItems.some(item => item.id === activeContentId)) $('content-preview').close();
    if (linkedMode()) {
      syncLinkedRequirementState();
      if (state.bosMultiMode && state.bosResults.length) renderMultiBosResults();
      invalidatePreview(`已解除 BOS 需求 ${requirementId}，原预览已失效，请重新预览。`);
      renderLinkedRequirements();
      renderSources();
      setStatus(`已解除 BOS 需求 ${requirementId}，移除 ${removedItems.length} 项自动材料；其余关联需求、公共提示词和手工材料保持不变。`);
      return;
    }
    state.bosMultiMode = false;
    state.bosResults = [];
    state.bosSelected = -1;
    clear(bosResults);
    unlockRequirementFields();
    state.requirement = { ...state.requirement, system: 'manual', id: '', title: '', description: '', url: '', updated_at: '' };
    state.requirementOrigin = null;
    for (const [name, input] of Object.entries(requirementInputs)) input.value = state.requirement[name] ?? '';
    renderRequirementOrigin('已解除全部关联 BOS 需求，已切换为手工；公共补充提示词保留。');
    invalidatePreview('已解除全部关联 BOS 需求，原预览已失效，请重新预览。');
    renderLinkedRequirements();
    renderSources();
    setStatus(`已解除 BOS 需求 ${requirementId}，移除 ${removedItems.length} 项自动材料；已无关联需求，切换为手工，公共提示词保留。`);
  }

  function renderRequirementOrigin(note = '') {
    if (linkedMode()) {
      const ids = state.linkedRequirements.map(item => item.requirement.id).join('、');
      $('requirement-source').textContent = `BOS · 并列 ${state.linkedRequirements.length} 条`;
      $('switch-manual').hidden = false;
      $('requirement-source-detail').textContent = note || `来源：BOS 只读查询；并列编号：${ids}；编号、标题和描述由关联列表组合，公共补充提示词可继续编辑。`;
      return;
    }
    const origin = state.requirementOrigin;
    $('requirement-source').textContent = origin ? `BOS · ${origin.id}` : '手工填写';
    $('switch-manual').hidden = !origin;
    $('requirement-source-detail').textContent = note || (origin
      ? `来源：BOS 只读查询；操作时间：${state.requirement.updated_at}。`
      : '当前内容按手工需求保存。');
  }

  function selectedBosEntries() {
    if (state.bosMultiMode) return state.bosResults.filter(entry => entry.checked && !entry.error && entry.requirement);
    const entry = state.bosResults[state.bosSelected];
    return entry && !entry.error && entry.requirement ? [entry] : [];
  }

  function updateControls() {
    const disabled = state.busy || !state.ready;
    for (const button of buttons) button.disabled = disabled;
    rootInput.disabled = disabled;
    recentSelect.disabled = disabled;
    previewButton.disabled = disabled;
    importButton.disabled = disabled || !state.preview || state.previewBlocked;
    bosQueryButton.disabled = disabled;
    bosQueryButton.textContent = state.bosBusy ? '重新查询 BOS' : '查询 BOS';
    bosCancelButton.hidden = !state.bosBusy;
    bosCancelButton.disabled = !state.ready;
    updateRemoteSelectionUi();
    const hasSelection = selectedBosEntries().length > 0;
    const linkedControls = state.bosMultiMode || linkedMode();
    bosApplyButton.disabled = disabled || state.bosBusy || !hasSelection;
    bosApplyButton.textContent = linkedControls ? '关联所选需求' : '带入需求';
    bosAppendButton.hidden = linkedControls || state.bosResults.length === 0;
    bosAppendButton.disabled = disabled || state.bosBusy || !hasSelection;
    clearPanelButton.disabled = !state.ready;
    $('footer-preview-btn').disabled = disabled;
    $('footer-import').disabled = disabled || !state.preview || state.previewBlocked;
    $('left-choose-directory').disabled = disabled;
    $('project-add').disabled = disabled;
    $('tree-refresh').disabled = disabled;
    refreshOrca();
  }

  function normalizeRoot(value) {
    return String(value || '').trim().replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  }

  function basename(value) {
    const parts = String(value || '').trim().split(/[\\/]+/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : '';
  }

  function extensionKind(name) {
    const match = /\.([^.\\/]+)$/.exec(String(name || ''));
    if (!match) return '';
    const ext = `.${match[1].toLowerCase()}`;
    return KINDS.find(kind => ext === `.${kind}`) || '';
  }

  function findProject(root) {
    const key = normalizeRoot(root);
    if (!key || !state.settings?.projects) return null;
    for (const project of Object.values(state.settings.projects)) {
      if (project && normalizeRoot(project.root) === key) return project;
    }
    return null;
  }

  function refreshRecentSelect() {
    const current = state.root.trim();
    clear(recentSelect);
    recentSelect.appendChild(el('option', '', '选择已保存的目录')).value = '';
    for (const root of state.settings?.recent_roots || []) {
      const option = el('option', '', root);
      option.value = root;
      recentSelect.appendChild(option);
    }
    recentSelect.value = (state.settings?.recent_roots || []).includes(current) ? current : '';
  }

  function updateRouteInputs() {
    for (const kind of KINDS) routeInputs[kind].value = state.routes[kind] ?? '';
  }

  function applySettings(data) {
    if (!data) return;
    state.settings = data.settings || { recent_roots: [], projects: {}, warnings: [] };
    if (data.defaults) state.defaults = data.defaults;
    refreshRecentSelect();
    renderProjectList();
  }

  function applyProjectRule(project) {
    if (!project) return false;
    state.profile = project.profile === 'flat' ? 'flat' : 'hisui';
    profileSelect.value = state.profile;
    state.routes = { ...DEFAULT_ROUTES[state.profile], ...(project.routes || {}) };
    updateRouteInputs();
    state.clsLayout = project.cls_layout === 'fullname' ? 'fullname' : 'package';
    clsSelect.value = state.clsLayout;
    if (project.project_name) {
      state.projectName = project.project_name;
      projectNameInput.value = project.project_name;
    }
    return true;
  }

  function invalidatePreview(message) {
    state.revision++;
    const hadPreview = Boolean(state.preview);
    state.preview = null;
    state.previewBlocked = false;
    for (const entry of state.sources) {
      if (entry.preview) {
        entry.preview = null;
        refreshEntry(entry);
      }
    }
    updateControls();
    if (hadPreview) setSummary(message || '配置已变化，请重新预览。', 'warn');
  }

  function hongKongDate(offsetDays = 0) {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Hong_Kong', year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date(Date.now() + offsetDays * 86_400_000));
    const values = Object.fromEntries(parts.map(part => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  }

  async function refreshBosStatus() {
    try {
      const status = await hostCall('panel_bos_status');
      if (!state.ready) return;
      $('bos-connection').textContent = !status?.configured
        ? 'BOS 未配置；可继续手工填写。'
        : status.connected ? 'BOS 已连接；仅执行只读查询。' : 'BOS 已配置，尚未连接；首次查询才连接。';
    } catch (error) {
      if (state.ready) $('bos-connection').textContent = `BOS 状态读取失败：${error.message}；仍可手工填写。`;
    }
  }

  function parseBosIds(raw) {
    const tokens = String(raw || '').split(/[\s,，、;；]+/).map(token => token.trim()).filter(Boolean);
    const ids = [];
    const seen = new Set();
    for (const token of tokens) {
      if (!/^-?\d+$/.test(token)) throw new Error('BOS 需求序号必须为整数；多个序号可用中英文逗号、空格、顿号或分号分隔。');
      if (seen.has(token)) continue;
      seen.add(token);
      ids.push(token);
    }
    if (ids.length > 20) throw new Error('一次最多查询 20 个 BOS 需求序号，请分批查询或减少重复。');
    return ids;
  }

  function buildBosQuery() {
    const rawId = bosInputs.id.value.trim();
    if (rawId) {
      const ids = parseBosIds(rawId);
      if (!ids.length) throw new Error('请至少输入一个需求序号。');
      if (ids.length === 1) return { kind: 'single', ids, args: { id: ids[0], limit: 20 } };
      return { kind: 'multi', ids };
    }
    const tuser = bosInputs.tuser.value.trim();
    const tgroup = bosInputs.tgroup.value.trim();
    if (!tuser && !tgroup) throw new Error('非序号查询至少填写接受人或接受组。');
    const date = bosInputs.date.value.trim() || hongKongDate(0);
    const date2 = bosInputs.date2.value.trim() || hongKongDate(1);
    bosInputs.date.value = date;
    bosInputs.date2.value = date2;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{4}-\d{2}-\d{2}$/.test(date2) || date > date2) {
      throw new Error('请输入有效的 YYYY-MM-DD 日期范围，且开始日期不晚于截止日期。');
    }
    return { kind: 'filter', ids: [], args: { tuser, tgroup, title: bosInputs.title.value.trim(), date, date2, datetype: '创建时间', limit: 20 } };
  }

  function formatBosFieldValue(value) {
    if (typeof value === 'string') return value || '（空字符串）';
    if (value === null) return 'null';
    if (typeof value === 'object') {
      try { return JSON.stringify(value, null, 2); }
      catch { return String(value); }
    }
    return String(value);
  }

  function renderBosRecordDetails(entry) {
    const record = entry.record && typeof entry.record === 'object' && !Array.isArray(entry.record) ? entry.record : {};
    const keys = Object.keys(record);
    const details = el('details', 'bos-record-details');
    details.appendChild(el('summary', '', `查看全部字段（${keys.length} 项）${entry.truncated ? ' · 已截断' : ''}`));
    if (entry.truncated) {
      details.appendChild(el('p', 'source-notes warning', '此记录部分字段或列表因上游/大小限制被截断；随包快照会标注 truncated=true，原始内容请以 BOS 系统为准。'));
    }
    const list = el('dl', 'bos-record-fields');
    if (!keys.length) list.appendChild(el('p', 'hint', '无字段'));
    for (const key of keys) {
      list.appendChild(el('dt', '', key));
      list.appendChild(el('dd', '', formatBosFieldValue(record[key])));
    }
    details.appendChild(list);
    return details;
  }

  function renderBosResults(response) {
    clear(bosResults);
    const items = state.bosResults;
    if (!items.length) {
      bosResults.appendChild(el('p', 'hint', '查询成功，但没有匹配记录；当前需求未修改。'));
      setBosStatus('BOS 查询完成：0 条。');
      return;
    }
    let invalid = 0;
    items.forEach((entry, index) => {
      const record = entry.record;
      const rawId = record?.['需求号'];
      const id = (typeof rawId === 'number' || typeof rawId === 'string') && String(rawId).trim() ? String(rawId) : '缺少需求号';
      const title = typeof record?.['标题'] === 'string' && record['标题'].trim() ? record['标题'] : '缺少标题';
      const status = typeof record?.['状态'] === 'string' && record['状态'].trim() ? record['状态'] : '未提供状态';
      const article = el('article', 'source-item');
      const label = el('label', 'bos-result-select');
      const radio = document.createElement('input');
      radio.type = 'radio';
      radio.name = 'bos-result';
      radio.checked = state.bosSelected === index;
      radio.value = String(index);
      radio.disabled = Boolean(entry.error);
      radio.setAttribute('aria-label', `选择 BOS 需求 ${id}`);
      radio.addEventListener('change', () => {
        state.bosSelected = index;
        entry.checked = true;
        setBosStatus(`已选择需求 ${id}；尚未带入，当前需求和预览保持有效。`);
        updateControls();
      });
      const content = el('div');
      content.appendChild(el('div', 'bos-result-title', `${id} · ${title}`));
      content.appendChild(el('p', 'source-notes', `状态：${status}`));
      if (entry.error) {
        invalid++;
        content.appendChild(el('p', 'source-notes error', `无法带入：${entry.error}`));
      }
      label.append(radio, content);
      article.appendChild(label);
      article.appendChild(renderBosRecordDetails(entry));
      bosResults.appendChild(article);
    });
    const total = typeof response.total === 'number' ? response.total : items.length;
    const truncation = response.truncated ? ` 结果已截断（可能含超长字段），仅显示 ${items.length}/${total} 条，请缩小筛选范围。` : '';
    setBosStatus(`BOS 查询完成：显示 ${items.length} 条。${truncation}${invalid ? ` ${invalid} 条缺少有效核心字段。` : ''} 请选择后显式带入。`, invalid > 0);
  }

  function renderMultiBosResults() {
    clear(bosResults);
    const items = state.bosResults;
    if (!items.length) {
      bosResults.appendChild(el('p', 'hint', '查询成功，但没有匹配记录；当前需求未修改。'));
      return;
    }
    items.forEach((entry, index) => {
      const record = entry.record;
      const rawId = record?.['需求号'];
      const id = (typeof rawId === 'number' || typeof rawId === 'string') && String(rawId).trim()
        ? String(rawId)
        : (entry.queryId || '缺少需求号');
      const title = entry.queryFailed
        ? '查询失败'
        : entry.missing
          ? '未找到记录'
          : (typeof record?.['标题'] === 'string' && record['标题'].trim() ? record['标题'] : '缺少标题');
      const status = typeof record?.['状态'] === 'string' && record['状态'].trim() ? record['状态'] : '未提供状态';
      const article = el('article', 'source-item');
      article.setAttribute('data-requirement-id', id);
      if (!entry.requirement) {
        const content = el('div');
        content.appendChild(el('div', 'bos-result-title', `${id} · ${title}`));
        if (record) content.appendChild(el('p', 'source-notes', `状态：${status}`));
        content.appendChild(el('p', 'source-notes error', entry.error || '无法关联该记录。'));
        article.appendChild(content);
        if (record) article.appendChild(renderBosRecordDetails(entry));
        bosResults.appendChild(article);
        return;
      }
      const alreadyLinked = linkedMode() && state.linkedRequirements.some(item => item.requirement.id === entry.requirement.id);
      const label = el('label', 'bos-result-select');
      const checkbox = document.createElement('input');
      checkbox.type = 'checkbox';
      checkbox.name = 'bos-result-multi';
      checkbox.value = String(index);
      checkbox.checked = Boolean(entry.checked);
      checkbox.setAttribute('aria-label', `关联 BOS 需求 ${id}`);
      checkbox.addEventListener('change', () => {
        entry.checked = Boolean(checkbox.checked);
        const count = selectedBosEntries().length;
        setBosStatus(count ? `已勾选 ${count} 条 BOS 需求；尚未关联，当前需求和预览保持有效。` : '未勾选有效 BOS 需求。');
        updateControls();
      });
      const content = el('div');
      content.appendChild(el('div', 'bos-result-title', `${id} · ${title}`));
      content.appendChild(el('p', 'source-notes', `状态：${status}${alreadyLinked ? ' · 已关联' : ''}${entry.truncated ? ' · 已截断' : ''}`));
      if (entry.error) content.appendChild(el('p', 'source-notes error', `无法关联：${entry.error}`));
      label.append(checkbox, content);
      article.appendChild(label);
      article.appendChild(renderBosRecordDetails(entry));
      bosResults.appendChild(article);
    });
  }

  async function runBosQuery() {
    if (state.busy || !state.ready) return;
    let query;
    try { query = buildBosQuery(); }
    catch (error) { setBosStatus(error.message, true); return; }
    const revision = ++state.bosRevision;
    const epoch = state.epoch;
    state.bosMultiMode = query.kind === 'multi' || linkedMode();
    state.bosBusy = true;
    state.bosResults = [];
    state.bosSelected = -1;
    clear(bosResults);
    setBosStatus(query.kind === 'multi'
      ? `正在查询 BOS（1/${query.ids.length}）：${query.ids[0]}…首次连接包含初始化与工具核对，单次最长等待 40 秒。`
      : '正在查询 BOS…首次连接包含初始化与工具核对，面板最长等待 40 秒。');
    updateControls();
    try {
      if (query.kind === 'multi') {
        const entries = [];
        for (let index = 0; index < query.ids.length; index++) {
          if (revision !== state.bosRevision || epoch !== state.epoch || !state.ready) return;
          const id = query.ids[index];
          setBosStatus(`正在查询 BOS（${index + 1}/${query.ids.length}）：${id}…首次连接包含初始化与工具核对，单次最长等待 40 秒。`);
          let response;
          try {
            response = await hostCall('panel_bos_query', { id, limit: 20 });
          } catch (error) {
            if (revision !== state.bosRevision || epoch !== state.epoch || !state.ready) return;
            entries.push({
              queryId: id, record: null, requirement: null, error: `查询失败：${error.code === 'ETIMEDOUT' ? '等待超时，服务端或上游可能仍在执行' : error.message}`,
              queryFailed: true, truncated: false, checked: false,
            });
            continue;
          }
          if (revision !== state.bosRevision || epoch !== state.epoch || !state.ready) return;
          if (!Array.isArray(response?.items)) throw new Error('BOS 返回缺少结果列表。');
          const truncatedFlags = Array.isArray(response.truncated_items) ? response.truncated_items : null;
          if (!response.items.length) {
            entries.push({
              queryId: id, record: null, requirement: null, error: `未找到 BOS 需求 ${id}。`,
              missing: true, truncated: false, checked: false,
            });
            continue;
          }
          if (response.items.length !== 1 || String(response.items[0]?.['需求号']) !== id) {
            entries.push({ queryId: id, queryFailed: true, checked: false, error: '返回结果与查询编号不一致，已跳过。' });
            continue;
          }
          const record = response.items[0];
          try {
            entries.push({
              queryId: id, record, requirement: normalizeBosRequirement(record),
              truncated: Boolean(truncatedFlags?.[0] ?? response.truncated), checked: true,
            });
          } catch (error) {
            entries.push({ queryId: id, record, checked: false, error: error.message });
          }
        }
        if (revision !== state.bosRevision || epoch !== state.epoch || !state.ready) return;
        state.bosResults = entries;
        renderMultiBosResults();
        const failures = entries.filter(entry => entry.error);
        const success = entries.filter(entry => !entry.error).length;
        const truncatedCount = entries.filter(entry => entry.truncated).length;
        const truncationNote = truncatedCount ? ` 有 ${truncatedCount} 条记录被截断，快照中会标注 truncated=true。` : '';
        if (failures.length) {
          const details = failures.slice(0, 5).map(entry => `${entry.queryId || '未知'}（${entry.error}）`).join('；');
          const more = failures.length > 5 ? ` 等共 ${failures.length} 项` : '';
          setBosStatus(`BOS 多号查询完成：请求 ${query.ids.length} 个序号，成功 ${success} 条，失败 ${failures.length} 项：${details}${more}。已默认勾选成功项，请核对后点击“关联所选需求”。${truncationNote}`, true);
        } else {
          setBosStatus(`BOS 多号查询完成：请求 ${query.ids.length} 个序号，成功 ${success} 条，已默认勾选；请核对后点击“关联所选需求”。${truncationNote}`);
        }
        if (success) $('bos-connection').textContent = 'BOS 已连接；仅执行只读查询。';
        else void refreshBosStatus();
        return;
      }
      const response = await hostCall('panel_bos_query', query.args);
      if (revision !== state.bosRevision || epoch !== state.epoch || !state.ready) return;
      if (!Array.isArray(response?.items)) throw new Error('BOS 返回缺少结果列表。');
      const truncatedFlags = Array.isArray(response.truncated_items) ? response.truncated_items : null;
      state.bosResults = response.items.map((record, index) => {
        let requirement = null;
        let error = '';
        try { requirement = normalizeBosRequirement(record); }
        catch (caught) { error = caught.message; }
        return {
          record, requirement, error,
          truncated: truncatedFlags ? Boolean(truncatedFlags[index]) : false,
          checked: !error && state.bosMultiMode,
        };
      });
      if (state.bosMultiMode) {
        renderMultiBosResults();
        const total = typeof response.total === 'number' ? response.total : state.bosResults.length;
        const success = state.bosResults.filter(entry => !entry.error).length;
        const failures = state.bosResults.filter(entry => entry.error).length;
        const truncation = response.truncated ? ` 结果已截断（可能含超长字段），仅显示 ${state.bosResults.length}/${total} 条。` : '';
        setBosStatus(`BOS 查询完成：显示 ${state.bosResults.length} 条，成功 ${success} 条，已默认勾选成功项。${truncation}${failures ? ` ${failures} 条缺少有效核心字段。` : ''}`, failures > 0);
      } else {
        renderBosResults(response);
      }
      $('bos-connection').textContent = 'BOS 已连接；仅执行只读查询。';
    } catch (error) {
      if (revision !== state.bosRevision || epoch !== state.epoch || !state.ready) return;
      setBosStatus(error.code === 'ETIMEDOUT'
        ? 'BOS 查询等待超时，已停止等待；服务端或上游查询可能仍在执行。当前需求未修改。'
        : `BOS 查询失败：${error.message} 当前需求未修改。`, true);
    } finally {
      if (revision === state.bosRevision && epoch === state.epoch) {
        state.bosBusy = false;
        updateControls();
      }
    }
  }

  function cancelBosWait() {
    if (!state.bosBusy) return;
    state.bosRevision++;
    state.bosBusy = false;
    state.bosResults = [];
    state.bosSelected = -1;
    state.bosMultiMode = false;
    clear(bosResults);
    setBosStatus('已取消等待并丢弃后续响应；仅停止本页面等待，未中断服务端或上游查询。当前需求未修改。');
    updateControls();
  }

  function uniqueAttachmentFilename(baseName, used) {
    const cleaned = String(baseName || '').trim() || 'BOS附件';
    const dot = cleaned.lastIndexOf('.');
    const stem = dot > 0 ? cleaned.slice(0, dot) : cleaned;
    const ext = dot > 0 ? cleaned.slice(dot) : '';
    let candidate = cleaned;
    let index = 2;
    while (used.has(candidate.normalize('NFC').toLowerCase())) {
      candidate = `${stem}-${index}${ext}`;
      index++;
    }
    used.add(candidate.normalize('NFC').toLowerCase());
    return candidate;
  }

  function prefixedMaterialFilename(requirementId, filename) {
    const base = String(filename || '').trim() || 'BOS附件';
    const prefix = `${requirementId}-`;
    return base.startsWith(prefix) ? base : `${prefix}${base}`;
  }

  function bosSessionId(requirementId) {
    return `${state.sessionId}:${requirementId}`.slice(0, 128);
  }

  function addBosMaterialEntries(response, entry, { linked = false, defer = false } = {}) {
    const used = new Set();
    for (const item of state.sources) {
      if (item.role === 'attachment') used.add((item.filename.trim() || basename(item.path)).normalize('NFC').toLowerCase());
    }
    const staged = [];
    const snapshot = response?.snapshot;
    if (snapshot && typeof snapshot.path === 'string' && snapshot.path.trim()) {
      staged.push({
        path: snapshot.path.trim(),
        filename: uniqueAttachmentFilename(snapshot.filename || basename(snapshot.path), used),
        bosKind: 'snapshot',
        bosSourceUrl: '',
        stageId: snapshot.stage_id || '',
      });
    }
    for (const material of Array.isArray(response?.materials) ? response.materials : []) {
      if (!material || typeof material.path !== 'string' || !material.path.trim()) continue;
      const rawName = material.filename || basename(material.path);
      const localName = linked ? prefixedMaterialFilename(entry.requirement.id, rawName) : rawName;
      staged.push({
        path: material.path.trim(),
        filename: uniqueAttachmentFilename(localName, used),
        bosKind: 'material',
        bosSourceUrl: typeof material.source_url === 'string' ? material.source_url : '',
        stageId: material.stage_id || '',
      });
    }
    for (const item of staged) {
      state.sources.push({
        id: `src-${state.nextSourceId}`, number: state.nextSourceId++, kind: 'path',
        path: item.path, role: 'attachment', text: '', filename: item.filename,
        destination: '', preview: null, bosAuto: true, bosKind: item.bosKind,
        bosRequirementId: entry.requirement.id, bosSourceUrl: item.bosSourceUrl,
        bosLinked: linked,
      });
    }
    if (staged.length && !defer) {
      invalidatePreview(linked ? 'BOS 关联需求已更新，原预览已失效，请重新预览。' : 'BOS 需求已带入，原预览已失效，请重新预览。');
      renderSources();
    }
    return {
      added: staged.length,
      failures: Array.isArray(response?.failures) ? response.failures : [],
    };
  }

  function dropBosMaterials(keepRequirementId = null) {
    const before = state.sources.length;
    state.sources = state.sources.filter(item => !item.bosAuto ||
      (keepRequirementId !== null && item.bosRequirementId === keepRequirementId));
    const removed = before - state.sources.length;
    if (removed) {
      invalidatePreview('已移除旧 BOS 自动收集材料，请重新预览。');
      renderSources();
    }
    return removed;
  }

  function adoptLegacyBosRequirement() {
    const origin = state.requirementOrigin;
    if (origin?.system !== 'BOS' || !origin.id) return null;
    if (state.linkedRequirements.some(item => item.requirement.id === origin.id)) return null;
    const requirement = {
      system: 'BOS',
      id: origin.id,
      title: String(state.requirement.title || '').trim() || `BOS 需求 ${origin.id}`,
      description: state.requirement.description || '',
      updated_at: state.requirement.updated_at || '',
      url: state.requirement.url || '',
    };
    const used = new Set();
    for (const item of state.sources) {
      if (item.role === 'attachment' && !(item.bosAuto && item.bosRequirementId === origin.id)) {
        used.add((item.filename.trim() || basename(item.path)).normalize('NFC').toLowerCase());
      }
    }
    for (const item of state.sources) {
      if (!item.bosAuto || item.bosRequirementId !== origin.id) continue;
      item.bosLinked = true;
      if (item.bosKind === 'material') {
        item.filename = uniqueAttachmentFilename(prefixedMaterialFilename(origin.id, item.filename || basename(item.path)), used);
      } else {
        used.add((item.filename.trim() || basename(item.path)).normalize('NFC').toLowerCase());
      }
    }
    return {
      requirement, record: null, truncated: false, inherited: true,
      collectError: '', materialFailures: [], added: 0,
    };
  }

  async function applyLinkedBosRequirements() {
    if (state.busy || state.bosBusy) return;
    const selected = selectedBosEntries();
    if (!selected.length) {
      setBosStatus(state.bosMultiMode ? '请先勾选至少一条有效的 BOS 结果。' : '请先选择一条有效的 BOS 结果。', true);
      return;
    }
    const seen = new Set(state.linkedRequirements.map(item => item.requirement.id));
    const currentId = !linkedMode() && state.requirementOrigin?.system === 'BOS' ? state.requirementOrigin.id : '';
    if (currentId) seen.add(currentId);
    const existingCount = seen.size;
    const additions = [];
    for (const entry of selected) {
      if (seen.has(entry.requirement.id)) continue;
      seen.add(entry.requirement.id);
      additions.push({
        requirement: { ...entry.requirement },
        record: entry.record,
        truncated: Boolean(entry.truncated),
        inherited: false,
        collectError: '',
        materialFailures: [],
        added: 0,
        collecting: true,
      });
    }
    if (!additions.length) {
      if (currentId) setBosStatus(`BOS 需求 ${currentId} 已是当前需求，无需重复追加。`);
      else setBosStatus('所选 BOS 需求已在关联列表中，未重复添加。');
      return;
    }
    if (existingCount + additions.length > 20) {
      setBosStatus(`最多关联 20 条 BOS 需求；当前已有 ${existingCount} 条，请减少勾选或先解除部分需求。`, true);
      return;
    }
    const candidateIds = [
      ...state.linkedRequirements.map(item => item.requirement.id),
      ...(currentId ? [currentId] : []),
      ...additions.map(item => item.requirement.id),
    ];
    const invalidId = candidateIds.find(id => !/^[0-9]{1,20}$/.test(id));
    if (invalidId) {
      setBosStatus(`BOS 关联编号“${invalidId}”不符合 1-20 位数字要求，无法关联。`, true);
      return;
    }
    const epoch = state.epoch;
    const applyRevision = ++state.bosApplyRevision;
    // Only rename the original materials when the new links have passed validation.
    if (currentId) state.linkedRequirements.push(adoptLegacyBosRequirement());
    for (const entry of additions) state.linkedRequirements.push(entry);
    syncLinkedRequirementState();
    invalidatePreview('BOS 关联需求已变化，原预览已失效，请重新预览。');
    renderLinkedRequirements();
    renderSources();
    $('bos-material-status').textContent = '';
    $('bos-material-status').className = 'status-line';
    const totalLinked = state.linkedRequirements.length;
    const idsText = state.linkedRequirements.map(item => item.requirement.id).join('、');
    setBosStatus(`正在关联 ${totalLinked} 条 BOS 需求（${idsText}），正在收集原始记录与附件…`);
    const token = beginBusy();
    let addedCount = 0;
    let current = true;
    try {
      for (let index = 0; index < additions.length; index++) {
        if (!isCurrent(token, epoch) || applyRevision !== state.bosApplyRevision) { current = false; break; }
        const item = additions[index];
        setBosStatus(`正在关联 ${totalLinked} 条 BOS 需求（${idsText}），正在收集第 ${index + 1}/${additions.length} 条：${item.requirement.id}…`);
        let response = null;
        let failure = null;
        try {
          response = await hostCall('panel_bos_collect', {
            record: item.record,
            truncated: Boolean(item.truncated),
            session_id: bosSessionId(item.requirement.id),
          });
        } catch (error) { failure = error; }
        if (!isCurrent(token, epoch) || applyRevision !== state.bosApplyRevision) { current = false; break; }
        item.collecting = false;
        if (failure) {
          item.collectError = failure.message;
        } else {
          const result = addBosMaterialEntries(response, { requirement: item.requirement }, { linked: true, defer: true });
          item.added = result.added;
          item.materialFailures = result.failures;
          addedCount += result.added;
        }
      }
      if (current && isCurrent(token, epoch) && applyRevision === state.bosApplyRevision) {
        for (const item of state.linkedRequirements) item.collecting = false;
        invalidatePreview('BOS 关联需求已更新，原预览已失效，请重新预览。');
        renderSources();
        renderLinkedRequirements();
        const failureParts = [];
        for (const item of additions) {
          if (item.collectError) {
            failureParts.push(`${item.requirement.id}：材料收集失败（${item.collectError}）`);
          } else if (item.materialFailures.length) {
            const failures = item.materialFailures;
            const details = failures.slice(0, 3).map(failure => `${failure.filename || failure.url || '附件'}：${failure.message || '下载失败'}`).join('；');
            failureParts.push(`${item.requirement.id}：${failures.length} 项未收集（${details}${failures.length > 3 ? ' 等' : ''}）`);
          }
        }
        const truncatedNote = additions.some(item => item.truncated) ? ' 部分原始记录已截断，JSON 快照中已标注 truncated=true。' : '';
        const statusElement = $('bos-material-status');
        if (failureParts.length) {
          statusElement.textContent = `已关联 ${totalLinked} 条 BOS 需求，新增 ${addedCount} 项 BOS 材料；部分失败：${failureParts.slice(0, 5).join('；')}${failureParts.length > 5 ? ` 等共 ${failureParts.length} 条需求` : ''}。可继续使用已有材料预览导入。${truncatedNote}`;
          statusElement.className = 'status-line error';
        } else {
          statusElement.textContent = `已关联 ${totalLinked} 条 BOS 需求，新增 ${addedCount} 项 BOS 材料（含每条原始记录 JSON）；公共提示词、源码和手工材料保持不变。${truncatedNote}`;
          statusElement.className = 'status-line';
        }
        const failureSuffix = failureParts.length ? `；${failureParts.length} 条需求存在未收集材料，详见提示` : '';
        setBosStatus(`已关联 ${totalLinked} 条 BOS 需求（${idsText}）；公共提示词、源码和手工材料保持不变${failureSuffix}；请重新预览。`);
        setStatus(`已关联 ${totalLinked} 条 BOS 需求，新增 ${addedCount} 项 BOS 材料${failureParts.length ? '（部分失败，详见提示）' : ''}；请重新预览。`, failureParts.length > 0);
        state.bosResults = [];
        state.bosSelected = -1;
        state.bosMultiMode = false;
        clear(bosResults);
        updateControls();
      }
    } finally {
      endBusy(token);
    }
  }

  async function applySelectedBosRequirement() {
    if (state.busy || state.bosBusy) return;
    const entry = state.bosResults[state.bosSelected];
    if (!entry) { setBosStatus('请先选择一条有效的 BOS 结果。', true); return; }
    if (entry.error || !entry.requirement) { setBosStatus(entry.error || 'BOS 结果缺少核心字段。', true); return; }
    const epoch = state.epoch;
    const applyRevision = ++state.bosApplyRevision;
    const hadBosMaterials = state.sources.some(item => item.bosAuto);
    if (hadBosMaterials) state.sources = state.sources.filter(item => !item.bosAuto);
    state.requirement = { ...state.requirement, ...entry.requirement };
    state.requirementOrigin = { system: 'BOS', id: entry.requirement.id };
    for (const [name, input] of Object.entries(requirementInputs)) input.value = state.requirement[name] ?? '';
    renderRequirementOrigin();
    invalidatePreview('BOS 需求已带入，原预览已失效，请重新预览。');
    renderSources();
    $('bos-material-status').textContent = '';
    $('bos-material-status').className = 'status-line';
    setBosStatus(`已带入 BOS 需求 ${entry.requirement.id}，正在收集原始记录与附件…`);
    const token = beginBusy();
    let response = null;
    let failure = null;
    try {
      response = await hostCall('panel_bos_collect', {
        record: entry.record,
        truncated: Boolean(entry.truncated),
        session_id: bosSessionId(entry.requirement.id),
      });
    } catch (error) {
      failure = error;
    }
    const current = isCurrent(token, epoch) && applyRevision === state.bosApplyRevision &&
      state.requirementOrigin?.system === 'BOS' && state.requirementOrigin.id === entry.requirement.id;
    if (current) {
      const statusElement = $('bos-material-status');
      if (failure) {
        statusElement.textContent = `BOS 原始记录/附件收集失败：${failure.message} 需求字段已带入，可继续使用已有材料预览导入。`;
        statusElement.className = 'status-line error';
        setBosStatus(`已带入 BOS 需求 ${entry.requirement.id}，但原始记录/附件收集失败：${failure.message}`, true);
        setStatus(`BOS 附件收集失败：${failure.message} 已保留需求字段和已有材料，可继续预览导入。`, true);
      } else {
        const result = addBosMaterialEntries(response, entry);
        const failures = result.failures;
        const details = failures.slice(0, 5).map(item => {
          const label = item.filename || item.url || '附件';
          return `${label}：${item.message || '下载失败'}`;
        });
        const more = failures.length > 5 ? ` 等共 ${failures.length} 项` : '';
        const truncatedNote = entry.truncated ? ' 所选原始记录已截断，JSON 快照中已标注 truncated=true。' : '';
        if (failures.length) {
          statusElement.textContent = `已加入 ${result.added} 项 BOS 材料；${failures.length} 项未收集：${details.join('；')}${more}。可继续使用已有材料预览导入。${truncatedNote}`;
          statusElement.className = 'status-line error';
        } else {
          statusElement.textContent = `已加入 ${result.added} 项 BOS 材料（含原始记录 JSON）；补充提示词和手工材料保持不变。${truncatedNote}`;
          statusElement.className = 'status-line';
        }
        const suffix = failures.length ? `；${failures.length} 项未收集，详见提示` : '';
        setBosStatus(`已带入 BOS 需求 ${entry.requirement.id}；补充提示词和手工材料保持不变，请重新预览。`);
        setStatus(`已带入 BOS 需求 ${entry.requirement.id}，${result.added} 项 BOS 材料已加入附件${suffix}；请重新预览。`, failures.length > 0);
      }
    }
    endBusy(token);
  }

  function sourceLabel(entry) {
    if (entry.remoteName) return `远程拉取 · ${entry.remoteName}（${entry.remoteProject || '远程'} · 本机名：${entry.filename || basename(entry.path)}）`;
    if (entry.bosAuto) {
      const kind = entry.bosKind === 'snapshot' ? 'BOS 原始记录' : 'BOS 附件';
      const tag = entry.bosLinked ? `（需求 ${entry.bosRequirementId}）` : '';
      return `${kind}${tag} · ${entry.filename || basename(entry.path)}`;
    }
    if (entry.pastedImage) return `粘贴图片 #${entry.number} · ${basename(entry.path)}`;
    return entry.kind === 'path'
      ? entry.path
      : `粘贴内容 #${entry.number}（${entry.text.length} 字符）`;
  }

  function refreshEntry(entry) {
    const ref = rowRefs.get(entry.id);
    if (!ref) return;
    const item = entry.preview || {};
    const kind = item.kind || (entry.role === 'attachment' ? 'attachment' : extensionKind(entry.filename || entry.destination || entry.path));
    ref.kind.textContent = KIND_TEXT[kind] || kind || '—';
    const status = item.status || item.final_status || '';
    ref.status.textContent = STATUS_TEXT[status] || status || '待预览';
    ref.status.className = `badge${status ? ` ${status}` : ''}`;
    const notes = [];
    if (item.destination) notes.push(`目标：${item.destination}`);
    if (item.filename) notes.push(`文件名：${item.filename}`);
    for (const note of item.notes || []) notes.push(String(note));
    if (item.error) notes.push(String(item.error));
    ref.notes.textContent = notes.join('；');
    ref.notes.classList.toggle('error', ['pending', 'invalid', 'conflict', 'failed', 'rollback-failed'].includes(status));
  }

  function renderSources() {
    clear(sourceList);
    clear($('attachment-list'));
    rowRefs.clear();
    for (const entry of state.sources) {
      const article = el('article', 'source-item');
      const head = el('div', 'source-head');
      const name = el('span', 'source-name', sourceLabel(entry));
      const kindBadge = el('span', 'badge', '—');
      const statusBadge = el('span', 'badge', '待预览');
      const remove = el('button', 'btn small danger', '删除');
      remove.type = 'button';
      remove.addEventListener('click', () => {
        if (state.busy) return;
        if (activeContentId === entry.id) $('content-preview').close();
        state.sources = state.sources.filter(item => item.id !== entry.id);
        rowRefs.delete(entry.id);
        invalidatePreview('来源清单已变化，请重新预览。');
        renderSources();
        if (entry.remoteSession) renderRemoteFiles();
        if (codeView.items.some(item => item.sourceId === entry.id)) {
          codeViewRevision++;
          codeView = { items: [], index: 0 };
          renderCodePreviewState();
        }
        setStatus(`已删除 1 项，当前 ${state.sources.length} 项。`);
      });
      head.append(name, kindBadge, statusBadge);
      const canPreviewImage = entry.kind === 'path' && (entry.imageUrl || IMAGE_NAME.test(entry.path));
      if (entry.kind === 'text') {
        const inspect = el('button', 'btn small', '预览代码');
        inspect.type = 'button';
        inspect.addEventListener('click', () => openPastedPreview(entry));
        head.appendChild(inspect);
      } else if (canPreviewImage) {
        const inspect = el('button', 'btn small', '预览图片');
        inspect.type = 'button';
        inspect.addEventListener('click', () => showContent(entry));
        head.appendChild(inspect);
      } else if (entry.role !== 'attachment') {
        const inspect = el('button', 'btn small', '查看原文');
        inspect.type = 'button';
        inspect.setAttribute('data-source-preview', entry.id);
        inspect.addEventListener('click', () => openSourceEntryPreview(entry));
        head.appendChild(inspect);
      }
      head.appendChild(remove);

      const fields = el('div', 'source-fields');
      const filenameLabel = el('label', 'field');
      filenameLabel.appendChild(el('span', 'field-label', '文件名'));
      const filenameInput = document.createElement('input');
      filenameInput.type = 'text';
      filenameInput.spellcheck = false;
      filenameInput.value = entry.filename || '';
      filenameInput.placeholder = '留空自动识别';
      filenameInput.addEventListener('input', () => {
        entry.filename = filenameInput.value;
        invalidatePreview();
        refreshEntry(entry);
      });
      filenameLabel.appendChild(filenameInput);

      const destinationLabel = el('label', 'field');
      destinationLabel.appendChild(el('span', 'field-label', '目标相对路径'));
      const destinationInput = document.createElement('input');
      destinationInput.type = 'text';
      destinationInput.spellcheck = false;
      destinationInput.value = entry.destination || '';
      destinationInput.placeholder = '留空按目录规则生成';
      if (entry.role === 'attachment') {
        destinationInput.disabled = true;
        destinationInput.placeholder = '自动保存到本次需求目录的 attachments/';
      }
      destinationInput.addEventListener('input', () => {
        entry.destination = destinationInput.value;
        invalidatePreview();
        refreshEntry(entry);
      });
      destinationLabel.appendChild(destinationInput);
      fields.append(filenameLabel, destinationLabel);

      const notes = el('p', 'source-notes');
      article.append(head, fields, notes);
      if (entry.imageUrl) {
        const thumb = el('img', 'image-thumb');
        thumb.alt = '已粘贴图片缩略图';
        thumb.src = entry.imageUrl;
        thumb.addEventListener('click', () => showContent(entry));
        article.appendChild(thumb);
      }
      (entry.role === 'attachment' ? $('attachment-list') : sourceList).appendChild(article);
      rowRefs.set(entry.id, { kind: kindBadge, status: statusBadge, notes });
      refreshEntry(entry);
    }
    sourceEmpty.hidden = state.sources.length > 0;
    sourceCount.textContent = `${state.sources.length} 项`;
    $('footer-source-count').textContent = `${state.sources.length} 项来源`;
    updateControls();
  }

  function addPaths(paths, role = 'source', imageUrl = '') {
    let added = 0;
    for (const path of paths) {
      if (typeof path !== 'string' || !path.trim()) continue;
      state.sources.push({
        id: `src-${state.nextSourceId}`, number: state.nextSourceId++, kind: 'path',
        path: path.trim(), role, text: '', filename: '', destination: '', preview: null, imageUrl, pastedImage: !!imageUrl,
      });
      added++;
    }
    if (!added) return 0;
    invalidatePreview('来源清单已变化，请重新预览。');
    renderSources();
    return added;
  }

  function addText(text, filename = '') {
    if (typeof text !== 'string' || !text.trim()) return false;
    state.sources.push({
      id: `src-${state.nextSourceId}`, number: state.nextSourceId++, kind: 'text',
      path: '', text, filename: filename.trim(), destination: '', preview: null,
    });
    invalidatePreview('来源清单已变化，请重新预览。');
    renderSources();
    return true;
  }

  function clearPanel() {
    if (!state.ready) return;
    showPrompt(null);
    state.epoch++;
    state.busyToken++;
    state.busy = false;
    state.bosBusy = false;
    state.revision++;
    state.bosRevision++;
    state.bosApplyRevision++;
    contentPreviewRevision++;
    state.preview = null;
    state.previewBlocked = false;
    state.bosResults = [];
    state.bosSelected = -1;
    state.bosMultiMode = false;
    state.linkedRequirements = [];
    clear(bosResults);
    $('requirement-search').value = '';
    clear($('requirement-results'));
    $('bos-advanced').open = false;
    for (const input of Object.values(bosInputs)) input.value = '';
    bosInputs.date.value = hongKongDate(0);
    bosInputs.date2.value = hongKongDate(1);
    state.requirement = { system: 'manual', id: '', title: '', description: '', url: '', prompt: '', updated_at: '' };
    state.requirementOrigin = null;
    unlockRequirementFields();
    for (const [name, input] of Object.entries(requirementInputs)) input.value = state.requirement[name] ?? '';
    renderRequirementOrigin();
    renderLinkedRequirements();
    state.sources = [];
    rowRefs.clear();
    state.nextSourceId = 1;
    conflictSelect.value = 'skip';
    state.remote.manifest = null;
    state.remote.selected.clear();
    $('remote-req-patterns').value = '';
    setRemoteReqStatus('');
    $('remote-search').value = '';
    $('remote-match-input').value = '';
    setRemoteStatus('');
    renderRemoteFiles();
    pasteText.value = '';
    pasteFilename.value = '';
    pasteBox.hidden = true;
    const dropped = imagePasteQueue.reduce((count, batch) => count + batch.files.length, 0);
    imagePasteQueue.length = 0;
    queuedImages = Math.max(0, queuedImages - dropped);
    if ($('content-preview').open) $('content-preview').close();
    activeContentId = null;
    projectDrafts.delete(state.projectKey);
    state.historyQuery = '';
    state.historyResponse = null;
    codeView = { items: [], index: 0 };
    codeViewRevision++;
    renderCodePreviewState();
    $('content-code').textContent = '';
    $('content-image').onload = null;
    $('content-image').onerror = null;
    setSummary('尚未预览。');
    clear(resultBox);
    resultBox.hidden = true;
    $('bos-query-status').textContent = '';
    $('bos-query-status').className = 'status-line';
    $('bos-material-status').textContent = '';
    $('bos-material-status').className = 'status-line';
    renderSources();
    setStatus('已清屏，可开始下一次导入；项目路径、配置和已导入文件保持不变。');
    updateControls();
  }

  function buildRequest(empty = false) {
    if (!state.root.trim()) throw new Error('请先选择或输入项目目录。');
    const linkedActive = linkedMode();
    const sources = (empty ? [] : state.sources).map(entry => {
      const spec = entry.kind === 'path' ? { path: entry.path } : { text: entry.text };
      spec.role = entry.role || 'source';
      if (entry.filename.trim()) spec.filename = entry.filename.trim();
      if (entry.destination.trim()) spec.destination = entry.destination.trim();
      if (entry.kind === 'path' && (entry.remoteSession || entry.remoteName)) spec.remote_utf8 = true;
      if (linkedActive && entry.bosAuto && entry.bosRequirementId) spec.requirement_id = String(entry.bosRequirementId);
      return spec;
    });
    let requirement;
    if (linkedActive) {
      const linked = linkedRequirementPayload(state.linkedRequirements.map(item => item.requirement));
      requirement = {
        system: 'BOS',
        id: linked.map(item => item.id).join(','),
        title: linkedTitle(linked),
        description: linkedDescription(linked),
        url: '',
        updated_at: linkedUpdatedAt(linked),
        prompt: state.requirement.prompt || '',
        linked_requirements: linked,
      };
    } else {
      requirement = { ...state.requirement };
    }
    return {
      session_id: state.sessionId,
      root: state.root.trim(),
      project_name: state.projectName.trim(),
      profile: state.profile,
      routes: Object.fromEntries(KINDS.map(kind => [kind, state.routes[kind] ?? ''])),
      cls_layout: state.clsLayout,
      requirement,
      sources,
      work_package: true,
    };
  }

  function planSummaryText(plan) {
    const summary = plan.summary || {};
    const parts = [`共 ${summary.total || 0} 项`, `可导入 ${summary.ready || 0}`];
    if (summary.same) parts.push(`内容一致 ${summary.same}`);
    if (summary.exists) parts.push(`同名文件 ${summary.exists}`);
    if (summary.pending) parts.push(`待补充 ${summary.pending}`);
    if (summary.invalid) parts.push(`无效 ${summary.invalid}`);
    if (summary.conflict) parts.push(`目标重复 ${summary.conflict}`);
    let text = `预览完成：${parts.join('，')}。`;
    if (summary.exists) text += ` 同名文件将按“${conflictSelect.value === 'backup-replace' ? '备份后替换' : '默认跳过'}”处理。`;
    if (!plan.root_exists) text += ' 项目目录将在导入时创建。';
    if (plan.work_package?.enabled) text += ` 需求目录：${plan.work_package.relative_dir}，包含阅读入口和修改说明。`;
    if ((summary.pending || 0) + (summary.invalid || 0) + (summary.conflict || 0) > 0) {
      text += ' 需要先修正待补充/无效/冲突项并重新预览，整批导入会被阻止。';
    }
    if (plan.warnings?.length) text += ` 警告：${plan.warnings.join('；')}`;
    return text;
  }

  function applyPlan(preview) {
    const plan = preview.plan || {};
    state.preview = preview;
    showPrompt(null);
    for (let index = 0; index < state.sources.length; index++) {
      state.sources[index].preview = plan.items?.[index] || null;
      refreshEntry(state.sources[index]);
    }
    const summary = plan.summary || {};
    state.previewBlocked = Boolean(plan.work_package?.exists) || (summary.pending || 0) + (summary.invalid || 0) + (summary.conflict || 0) > 0;
    setSummary(planSummaryText(plan), state.previewBlocked ? 'warn' : 'ok');
    if (!state.projectName.trim() && plan.project_name) {
      state.projectName = plan.project_name;
      projectNameInput.value = plan.project_name;
    }
    resultBox.hidden = true;
    updateControls();
  }

  async function saveSettings() {
    if (!state.root.trim()) return;
    try {
      const response = await hostCall('panel_save_settings', {
        root: state.root.trim(),
        project_name: state.projectName.trim(),
        profile: state.profile,
        routes: Object.fromEntries(KINDS.map(kind => [kind, (state.routes[kind] || '').trim()])),
        cls_layout: state.clsLayout,
      });
      if (response?.settings) {
        state.settings = response.settings;
        refreshRecentSelect();
        renderProjectList();
      }
    } catch (error) {
      setStatus(`目录规则保存失败：${error.message}`, true);
    }
  }

  // Only the selected template and raw custom definitions are persisted.
  // Request data and one-off preview edits stay in this panel instance.
  function customId() {
    // Sandboxed webviews may expose getRandomValues without randomUUID.
    if (globalThis.crypto?.randomUUID) return 'custom-' + crypto.randomUUID();
    const bytes = new Uint8Array(16);
    if (globalThis.crypto?.getRandomValues) crypto.getRandomValues(bytes);
    else for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    return 'custom-' + Array.from(bytes, (n, i) => ([4, 6, 8, 10].includes(i) ? '-' : '') + n.toString(16).padStart(2, '0')).join('');
  }
  const promptFields = {
    requirement_id: '需求编号', requirement_title: '需求标题', project_dir: '项目目录',
    requirement_dir: '需求目录', coordinator: '主智能体', executor: '执行智能体',
    reviewer: '审查智能体', execution_rules: '执行规则',
  };
  const readMaterials = '项目目录：{{project_dir}}\n需求：{{requirement_id}} · {{requirement_title}}\n需求目录：{{requirement_dir}}\n请先读需求目录中的 README.md、requirement.json 和修改说明.md，查看 attachments 当前材料及 handoffs 历史交接，核对材料变化和实际源码。';
  const delivery = '按需求范围修改并验证，报告修改文件、验证结果和未验证项。完成后追加真实进度和下一步，保留原始修改说明。未获授权不提交、不推送、不部署。';
  const orcaTemplate = (id, name, parallel, review) => ({
    id, name,
    body: [
      '请在 Orca 中使用 $orchestration 技能。Codex 负责分析需求、拆分任务和最终验收。',
      readMaterials,
      '仅通过 Orca 原生 worker-start 在当前项目派工，使用 --environment local --worktree current。不要调用 Agents 协作台或用内置子智能体代替指定执行端。',
      parallel
        ? '先确定前后端接口，再并行启动两个 Qoder CLI（--agent qoder）Worker，分别负责前端和后端。明确各自可修改的文件，涉及同一文件时串行处理。'
        : '启动一名 Qoder CLI（--agent qoder）Worker 实施代码修改及自测。',
      '将需求目录、修改范围、约束和验收标准一并交给执行端。等待 worker_done 回执，检查实际差异和测试证据。派工失败时报告原因，不静默更换执行端。',
      ...(review ? ['开发完成后，再启动 DeepSeek Harness（--agent dsh）只读审查实际改动，核对业务逻辑、兼容性和边界条件。收到审查回执后判断问题是否成立。'] : []),
      '需要返工时将问题发回原 Qoder，修复后由 Codex 复核。仅主智能体追加工作交接。',
      delivery,
    ].join('\n\n'),
  });
  const builtInPrompts = [
    { id: 'general', name: '通用 · 需求开发', body: '请读取“{{requirement_dir}}”中的 README.md、修改说明.md、attachments 当前材料和已有 handoffs 工作交接，复核材料变化及当前源码，接着实现需求并验证。完成后追加真实进度和下一步，保留原始修改说明。' },
    { id: 'codex', name: 'Codex · 独立开发', body: '请由 Codex 自行实施，不要委派或自动派工。\n\n' + readMaterials + '\n\n' + delivery },
    { id: 'qoder', name: 'Qoder · 独立开发', body: '请由 Qoder 在当前项目独立实施和自测。\n\n' + readMaterials + '\n\n' + delivery },
    { id: 'board', name: 'Codex · Agents 协作台派工', body: '请由 Codex 规划并通过 Agents 协作台（开发版）按看板默认执行端和模型提交一份工单。跟进原工单并独立验收。\n\n' + readMaterials + '\n\n' + delivery },
    orcaTemplate('orca-standard', 'Orca · Codex + Qoder', false, false),
    orcaTemplate('orca-review', 'Orca · Qoder 开发 + DeepSeek 审查', false, true),
    orcaTemplate('orca-parallel', 'Orca · 双 Qoder 前后端并行', true, false),
    orcaTemplate('orca-team', 'Orca · 双 Qoder 并行 + DeepSeek 审查', true, true),
    { id: 'analysis', name: '仅分析 · 不修改代码', body: readMaterials + '\n\n仅分析需求，列出影响范围、待确认事项、实施方案和验收标准。不要改动项目、追加交接、派工或部署。' },
    { id: 'resume', name: '接续 · 上次开发', body: readMaterials + '\n\n先核对上次交接、当前差异与测试结果，从未完成事项继续，不重复已完成的工作。\n\n' + delivery },
  ];
  const picker = $('prompt-template');
  const previewText = $('prompt-preview');
  const remember = $('prompt-remember');
  const editor = $('prompt-editor');
  const bodyInput = $('prompt-body');
  const nameInput = $('prompt-name');
  let target = null;
  let preferences = { templates: [], selected: 'general', remember: true, revision: '' };
  let editingId = '';
  let deleting = false;
  let saving = false;
  let targetRoot = '';

  function chosenTemplate() {
    return preferences.templates.find(t => t.id === picker.value)
      || builtInPrompts.find(t => t.id === picker.value) || builtInPrompts[0];
  }

  function fillPicker(selected) {
    clear(picker);
    for (const [group, templates] of [['内置模板', builtInPrompts], ['自定义模板', preferences.templates]]) {
      if (!templates.length) continue;
      const list = el('optgroup');
      list.label = group;
      for (const template of templates) {
        const option = el('option', '', template.name);
        option.value = template.id;
        list.appendChild(option);
      }
      picker.appendChild(list);
    }
    picker.value = selected;
    remember.checked = preferences.remember;
    updatePrompt();
  }

  function updatePrompt() {
    const template = chosenTemplate();
    $('prompt-edit').textContent = template.id.startsWith('custom-') ? '编辑模板' : '另存为自定义';
    $('prompt-target').textContent = target ? target.requirement_id + ' · ' + target.requirement_title : '';
    $('prompt-directory').textContent = target?.requirement_dir || '导入成功后自动生成，也可在“已有需求”中选择一条记录。';
    previewText.hidden = !target;
    $('prompt-reset').hidden = !target;
    $('prompt-copy').disabled = !target;
    $('prompt-status').textContent = target ? '可临时修改预览，切换模板会重新生成。' : '';
    // Single pass: values can themselves contain braces, dollar signs or HTML.
    previewText.value = target ? template.body.replace(/\{\{\s*([a-z_]+)\s*\}\}/g,
      (raw, key) => Object.hasOwn(target, key) ? target[key] : raw) : '';
    refreshOrca();
  }

  function showPrompt(item, root, inputRoot = state.root.trim()) {
    selectedTicket = item?.orca_ticket || null;
    targetRoot = inputRoot;
    target = item ? {
      requirement_id: item.id || '未编号', requirement_title: item.title || '未填写标题',
      requirement_dir: item.directory, project_dir: root,
      coordinator: 'Codex', executor: 'Qoder CLI（qoder）', reviewer: 'Codex', execution_rules: delivery,
    } : null;
    updatePrompt();
    if (target) $('prompt-card').scrollIntoView?.({ block: 'nearest' });
  }

  const sendButton = $('orca-send');
  const launchStates = new Map();
  let selectedTicket = null;
  let sending = false;

  function refreshOrca() {
    const row = $('orca-send-row');
    row.hidden = !target;
    const receipt = launchStates.get(selectedTicket);
    const pending = receipt?.status === 'pending';
    const sent = receipt?.status === 'sent';
    const unsure = receipt?.status === 'unknown';
    const message = $('orca-status');
    const current = target && target.requirement_dir;
    const mismatch = target && targetRoot !== state.root.trim();
    $('orca-project').textContent = target ? 'Orca 项目 · ' + target.project_dir : '';
    const blocked = mismatch ? '项目目录已变化，请重新选择需求。'
      : !selectedTicket ? '此需求缺少有效的项目目录，请重新查找。'
      : !previewText.value.trim() ? '请先填写提示词。'
      : previewText.value.length > 24000 ? '提示词超过 24000 个字符，请缩短后发送。' : '';
    sendButton.disabled = !current || !state.ready || state.busy || sending || saving || Boolean(blocked || pending || sent || unsure);
    sendButton.textContent = pending ? '正在启动 Codex…' : sent ? '已发送到 Orca'
      : unsure ? '请先核对 Orca' : '发送到 Orca 并开始开发';
    message.className = 'status-line' + (sent ? ' sent' : pending ? '' : ' error');
    message.textContent = sent
      ? (receipt.added ? '已添加项目。' : '') + '已提交给 Codex，开发进度请在 Orca 查看。\n会话：' + receipt.session_id
      : unsure ? '发送结果未确认，请先在 Orca 核对会话，避免重复派工。' + (receipt.message || '')
      : receipt?.message || blocked;
    message.hidden = !message.textContent;
  }

  sendButton.addEventListener('click', async () => {
    refreshOrca();
    if (sendButton.disabled) return;
    const ticket = selectedTicket;
    const prompt = previewText.value;
    sending = true;
    launchStates.set(ticket, { status: 'pending', message: '正在匹配本机工作区并发送当前预览…' });
    refreshOrca();
    try {
      const receipt = await hostCall('panel_send_orca', { ticket, prompt });
      launchStates.set(ticket, receipt?.status ? receipt : { status: 'unknown' });
    } catch (error) {
      // A lost MCP reply does not imply that Orca rejected the launch.
      launchStates.set(ticket, { status: 'unknown', message: error.message });
    } finally {
      sending = false;
      refreshOrca();
    }
  });

  function promptWarning(message) {
    $('prompt-warning').textContent = message;
    $('prompt-warning').hidden = !message;
  }

  async function savePrompts(templates, selected) {
    if (saving) return false;
    saving = true;
    refreshOrca();
    const controls = [picker, remember, $('prompt-edit'), $('prompt-new'), $('prompt-save'), $('prompt-delete'), $('prompt-cancel'), bodyInput, nameInput];
    for (const control of controls) control.disabled = true;
    try {
      const response = await hostCall('panel_save_prompts', {
        selected, templates, remember: remember.checked, revision: preferences.revision,
      });
      preferences = response.prompt_preferences;
      promptWarning('');
      if (editor.open) fillPicker(selected);
      return true;
    } catch (error) {
      remember.checked = preferences.remember;
      const message = '模板设置未保存。' + error.message;
      promptWarning(message);
      if (editor.open) $('prompt-editor-note').textContent = message;
      return false;
    } finally {
      saving = false;
      refreshOrca();
      for (const control of controls) control.disabled = false;
    }
  }

  picker.addEventListener('change', () => {
    updatePrompt();
    if (remember.checked) return savePrompts(preferences.templates, picker.value);
  });
  remember.addEventListener('change', () => savePrompts(preferences.templates, picker.value));
  $('prompt-reset').addEventListener('click', updatePrompt);
  previewText.addEventListener('input', () => {
    $('prompt-copy').disabled = !previewText.value.trim();
    refreshOrca();
    $('prompt-status').textContent = '仅本次预览已修改，原模板不变。';
  });
  $('prompt-copy').addEventListener('click', () => {
    if (!previewText.value.trim()) return;
    // Keep the selection for keyboard copy when the embedded host blocks the command.
    previewText.focus();
    previewText.select();
    let copied = false;
    try { copied = document.execCommand('copy'); } catch { /* Fall back to the selection. */ }
    $('prompt-status').textContent = copied ? '已复制提示词。' : '已选中全部文字，请按 Ctrl+C 或 ⌘C 复制。';
  });

  function resetDeletion() {
    deleting = false;
    $('prompt-delete').textContent = '删除模板';
    $('prompt-editor-note').textContent = '角色变量默认使用 Codex 规划和审查、Qoder 执行。其他分工可直接写入正文。';
    $('prompt-editor-note').className = 'status-line';
  }

  function openEditor(template) {
    editingId = template?.id.startsWith('custom-') ? template.id : '';
    $('prompt-editor-title').textContent = editingId ? '编辑自定义模板' : template ? '另存为自定义模板' : '新建模板';
    nameInput.value = editingId ? template.name : '';
    bodyInput.value = template?.body || '';
    $('prompt-delete').hidden = !editingId;
    resetDeletion();
    editor.showModal();
    nameInput.focus();
  }

  for (const [key, label] of Object.entries(promptFields)) {
    const button = el('button', 'btn small', label);
    button.type = 'button';
    button.title = '{{' + key + '}}';
    button.addEventListener('click', () => {
      if (saving) return;
      bodyInput.setRangeText(button.title, bodyInput.selectionStart, bodyInput.selectionEnd, 'end');
      bodyInput.focus();
      resetDeletion();
    });
    $('prompt-variables').appendChild(button);
  }
  $('prompt-new').addEventListener('click', () => openEditor(null));
  $('prompt-edit').addEventListener('click', () => openEditor(chosenTemplate()));
  $('prompt-cancel').addEventListener('click', () => editor.close());
  editor.addEventListener('cancel', event => { if (saving) event.preventDefault(); });
  for (const input of [bodyInput, nameInput]) input.addEventListener('input', resetDeletion);
  $('prompt-delete').addEventListener('click', async () => {
    if (!editingId) return;
    if (!deleting) {
      deleting = true;
      $('prompt-editor-note').textContent = '再次点击确认删除此模板，已导入的需求不会改变。';
      $('prompt-delete').textContent = '确认删除';
      return;
    }
    if (await savePrompts(preferences.templates.filter(t => t.id !== editingId), 'general')) editor.close();
  });
  $('prompt-save').addEventListener('click', async () => {
    const name = nameInput.value.trim();
    const body = bodyInput.value;
    const note = $('prompt-editor-note');
    note.className = 'status-line error';
    if (!name || !body.trim()) { note.textContent = '请填写模板名称和正文。'; return; }
    if ([...builtInPrompts, ...preferences.templates].some(t => t.name.toLowerCase() === name.toLowerCase() && t.id !== editingId)) {
      note.textContent = '模板名称已使用，请换一个名称。';
      return;
    }
    const id = editingId || customId();
    const entry = { id, name, body };
    const templates = editingId ? preferences.templates.map(t => t.id === editingId ? entry : t) : [...preferences.templates, entry];
    if (await savePrompts(templates, id)) editor.close();
  });

  function addResultRow(label, value, { mono = false, error = false } = {}) {
    const row = el('div');
    if (label) {
      const strong = el('strong', '', `${label}：`);
      row.appendChild(strong);
    }
    const span = el('span', `${mono ? 'mono' : ''}${error ? ' error-text' : ''}`, value);
    row.appendChild(span);
    if (error) row.style.color = 'var(--negative)';
    resultBox.appendChild(row);
  }

  function showImportResult(payload, inputRoot) {
    showPrompt(null);
    clear(resultBox);
    resultBox.hidden = false;
    const ok = payload?.ok === true;
    addResultRow('', ok ? '导入完成' : '导入未完成');
    addResultRow('状态', payload?.status || '—');
    if (payload?.batch_id) addResultRow('批次', payload.batch_id, { mono: true });
    if (payload?.batch_dir) addResultRow('批次目录', payload.batch_dir, { mono: true });
    if (ok && payload?.work_package?.dir) {
      addResultRow('需求目录', payload.work_package.dir, { mono: true });
      // Bind the prompt to the applied plan, never to editable form fields.
      showPrompt({ ...payload.requirement, directory: payload.work_package.dir, orca_ticket: payload.work_package.orca_ticket }, payload.root, inputRoot);
    }
    const summary = payload?.summary || {};
    const counts = Object.entries(summary).filter(([, value]) => typeof value === 'number' && value > 0)
      .map(([key, value]) => `${STATUS_TEXT[key] || key} ${value}`);
    if (counts.length) addResultRow('统计', counts.join('，'));
    if (payload?.message) addResultRow('说明', payload.message);
    if (payload?.error?.message) addResultRow('错误', payload.error.message, { error: true });
    for (const item of payload?.blocked || []) {
      addResultRow(`阻塞 #${(item.index ?? 0) + 1}`, `${STATUS_TEXT[item.status] || item.status}${item.notes?.length ? `：${item.notes.join('；')}` : ''}`, { error: true });
    }
    for (const item of payload?.items || []) {
      const status = item.final_status || item.status;
      if (!['written', 'replaced', 'failed', 'rolled-back', 'rollback-failed', 'skipped-not-attempted'].includes(status) && !item.error) continue;
      addResultRow(`#${(item.index ?? 0) + 1}`, `${STATUS_TEXT[status] || status}${item.destination ? `：${item.destination}` : ''}${item.error ? `（${item.error}）` : ''}`, { error: Boolean(item.error) });
    }
  }

  async function runPreview() {
    let request;
    try {
      request = buildRequest();
    } catch (error) {
      setStatus(error.message, true);
      return;
    }
    const epoch = state.epoch;
    const revision = state.revision;
    const token = beginBusy();
    setStatus('正在生成预览…');
    try {
      const response = await hostCall('panel_preview', request);
      if (!isCurrent(token, epoch)) return;
      if (revision !== state.revision) {
        setSummary('预览期间配置已变化，请重新预览。', 'warn');
        setStatus('预览结果已作废。');
        return;
      }
      applyPlan(response);
      if (!treeModel.has('')) void loadTree();
      setStatus('预览完成；确认后点击“导入”。');
      void saveSettings();
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      setSummary(`预览失败：${error.message}`, 'error');
      setStatus(`预览失败：${error.message}`, true);
    } finally {
      endBusy(token);
    }
  }

  async function runImport() {
    if (!state.preview) {
      setStatus('请先预览，确认目标路径和状态后再导入。', true);
      return;
    }
    const previewId = state.preview.preview_id;
    const inputRoot = state.root.trim();
    const epoch = state.epoch;
    const token = beginBusy();
    setStatus('正在导入…');
    try {
      const payload = await hostCall('panel_import', { preview_id: previewId, conflict: conflictSelect.value });
      if (!isCurrent(token, epoch)) return;
      state.preview = null;
      state.previewBlocked = false;
      for (let index = 0; index < state.sources.length; index++) {
        const item = payload?.items?.[index];
        if (item) {
          state.sources[index].preview = { ...(state.sources[index].preview || {}), ...item };
          refreshEntry(state.sources[index]);
        }
      }
      showImportResult(payload, inputRoot);
      if (payload?.ok === true) {
        const summary = payload.summary || {};
        const skipped = (summary['skipped-same'] || 0) + (summary['skipped-existing'] || 0);
        setSummary(`导入完成${payload.batch_id ? `，批次 ${payload.batch_id}` : ''}${skipped ? `，跳过 ${skipped} 项` : ''}。再次导入前请重新预览。`, 'ok');
        setStatus('导入完成。');
        void loadTree({ restore: true });
      } else {
        setStatus(payload?.error?.message || payload?.message || '导入未完成，请查看结果与批次目录。', true);
        setSummary('导入未完成，请检查结果；如需重试请重新预览。', 'warn');
      }
      void saveSettings();
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      state.preview = null;
      state.previewBlocked = false;
      for (const entry of state.sources) {
        if (entry.preview) {
          entry.preview = { ...entry.preview, status: 'pending' };
          refreshEntry(entry);
        }
      }
      setStatus(`导入失败：${error.message} 请重新预览后再导入。`, true);
      setSummary('导入未完成或已被拒绝，请重新预览。', 'error');
    } finally {
      endBusy(token);
    }
  }

  function commitTypedRoot() {
    const next = rootInput.value.trim();
    if (state.busy) { rootInput.value = state.root; return; }
    // A first path binds an unassigned batch. Subsequent paths switch isolated drafts.
    if (!state.projectKey && next && !projectDrafts.has(normalizeRoot(next))) {
      state.root = next;
      state.projectKey = normalizeRoot(next);
      applyProjectRule(findProject(next));
      updateProjectLabels();
      renderProjectList();
      void loadTree();
    } else if (normalizeRoot(next) !== state.projectKey) switchProject(next);
  }
  rootInput.addEventListener('input', () => {
    invalidatePreview();
    // Don't open a separate project for every character while typing.
    if (document.activeElement !== rootInput) commitTypedRoot();
  });
  rootInput.addEventListener('change', () => {
    commitTypedRoot();
    if (!state.projectName.trim() && state.root.trim()) {
      state.projectName = basename(state.root);
      projectNameInput.value = state.projectName;
      invalidatePreview();
    }
    updateProjectLabels();
  });
  projectNameInput.addEventListener('input', () => {
    state.projectName = projectNameInput.value;
    updateProjectLabels();
    invalidatePreview();
  });
  recentSelect.addEventListener('change', () => {
    if (!recentSelect.value) return;
    switchProject(recentSelect.value);
  });
  profileSelect.addEventListener('change', () => {
    state.profile = profileSelect.value === 'flat' ? 'flat' : 'hisui';
    state.routes = { ...DEFAULT_ROUTES[state.profile] };
    updateRouteInputs();
    invalidatePreview('布局已切换，请重新预览。');
  });
  clsSelect.addEventListener('change', () => {
    state.clsLayout = clsSelect.value === 'fullname' ? 'fullname' : 'package';
    invalidatePreview('CLS 目录规则已修改，请重新预览。');
  });
  for (const kind of KINDS) {
    routeInputs[kind].addEventListener('input', () => {
      state.routes[kind] = routeInputs[kind].value;
      invalidatePreview('目录规则已修改，请重新预览。');
    });
  }
  for (const [name, input] of Object.entries(requirementInputs)) {
    input.addEventListener('input', () => {
      if (linkedMode() && name !== 'prompt') {
        input.value = state.requirement[name] ?? '';
        return;
      }
      state.requirement[name] = input.value;
      if (name === 'id' && state.requirementOrigin && input.value.trim() !== state.requirementOrigin.id) {
        state.requirementOrigin = null;
        state.requirement.system = 'manual';
        state.requirement.updated_at = '';
        renderRequirementOrigin('需求编号已修改，已自动切换为手工；原 BOS 操作时间已清除。');
        dropBosMaterials();
      } else if (name === 'id' && state.sources.some(item => item.bosAuto && item.bosRequirementId !== input.value.trim())) {
        dropBosMaterials(input.value.trim());
      }
      invalidatePreview();
    });
  }
  for (const input of Object.values(bosInputs)) {
    input.addEventListener('input', () => {
      state.bosRevision++;
      state.bosBusy = false;
      state.bosResults = [];
      state.bosSelected = -1;
      state.bosMultiMode = false;
      clear(bosResults);
      $('bos-material-status').textContent = '';
      $('bos-material-status').className = 'status-line';
      setBosStatus('查询条件已变化，请重新查询；当前需求未修改。');
      updateControls();
    });
  }
  bosQueryButton.addEventListener('click', runBosQuery);
  bosCancelButton.addEventListener('click', cancelBosWait);
  bosApplyButton.addEventListener('click', () => {
    if (state.bosMultiMode || linkedMode()) return applyLinkedBosRequirements();
    return applySelectedBosRequirement();
  });
  bosAppendButton.addEventListener('click', () => applyLinkedBosRequirements());
  clearPanelButton.addEventListener('click', clearPanel);
  $('switch-manual').addEventListener('click', () => {
    if (state.busy || !state.requirementOrigin) return;
    const wasLinked = linkedMode();
    state.requirementOrigin = null;
    state.requirement.system = 'manual';
    state.requirement.updated_at = '';
    state.bosApplyRevision++;
    if (wasLinked) {
      state.linkedRequirements = [];
      state.bosMultiMode = false;
      state.bosResults = [];
      state.bosSelected = -1;
      clear(bosResults);
      unlockRequirementFields();
      renderLinkedRequirements();
    }
    dropBosMaterials();
    $('bos-material-status').textContent = '';
    renderRequirementOrigin('已切换为手工；当前字段保留，原 BOS 操作时间已清除。');
    invalidatePreview('需求来源已切换为手工，请重新预览。');
  });

  async function chooseProjectDirectory() {
    if (state.busy) return;
    const epoch = state.epoch;
    const token = beginBusy();
    let chosen = null;
    try {
      const value = await hostCall('panel_choose_directory', { initial: state.root.trim() });
      if (!isCurrent(token, epoch)) return;
      if (value?.canceled || !value?.path) {
        setStatus('已取消目录选择，未做任何更改。');
        return;
      }
      chosen = value.path;
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      setStatus(`选择目录失败：${error.message}`, true);
      return;
    } finally { endBusy(token); }
    if (chosen && switchProject(chosen)) setStatus(`已选择目录：${chosen}；该项目的独立草稿已载入。`);
  }
  $('choose-directory').addEventListener('click', chooseProjectDirectory);
  $('left-choose-directory').addEventListener('click', chooseProjectDirectory);

  $('choose-files').addEventListener('click', async () => {
    if (state.busy) return;
    const epoch = state.epoch;
    const token = beginBusy();
    try {
      const value = await hostCall('panel_choose_files', { initial: state.root.trim() });
      if (!isCurrent(token, epoch)) return;
      if (value?.canceled || !value?.paths?.length) {
        setStatus('已取消文件选择，未添加任何来源。');
        return;
      }
      const added = addPaths(value.paths);
      setStatus(`已添加 ${added} 个文件来源，共 ${state.sources.length} 项。`);
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      setStatus(`选择文件失败：${error.message}`, true);
    } finally {
      endBusy(token);
    }
  });

  $('collect-clipboard').addEventListener('click', async () => {
    if (state.busy) return;
    const epoch = state.epoch;
    const token = beginBusy();
    try {
      const value = await hostCall('panel_clipboard');
      if (!isCurrent(token, epoch)) return;
      if (value?.kind === 'files' && value.files?.length) {
        const added = addPaths(value.files);
        setStatus(`已从剪贴板收集 ${added} 个文件来源。${value.note || ''}`);
      } else if (value?.kind === 'text' && typeof value.text === 'string' && value.text.trim()) {
        addText(value.text);
        setStatus(`已从剪贴板收集文本，可在清单中补充文件名。${value.note || ''}`);
      } else {
        setStatus(value?.note || '剪贴板中没有可用的文件列表或文本。');
      }
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      setStatus(`读取剪贴板失败：${error.message}`, true);
    } finally {
      endBusy(token);
    }
  });

  $('paste-code').addEventListener('click', () => {
    if (state.busy) return;
    const nextHidden = !pasteBox.hidden;
    activateTab('paste');
    pasteBox.hidden = nextHidden;
    if (!pasteBox.hidden) pasteText.focus();
  });
  $('close-content-preview').addEventListener('click', () => $('content-preview').close());
  $('content-preview').addEventListener('close', () => {
    if ($('content-preview').open) return;
    contentPreviewRevision++;
    activeContentId = null;
    $('content-code').textContent = '';
    $('content-image').removeAttribute('src');
    $('content-image').onload = null;
    $('content-image').onerror = null;
  });
  $('image-size').addEventListener('click', () => {
    const original = $('content-image').classList.toggle('original');
    $('image-size').textContent = original ? '适应窗口' : '原始尺寸';
  });
  pasteText.addEventListener('paste', event => {
    const items = Array.from(event.clipboardData?.items || []);
    let images = items.filter(item => item.kind === 'file' && item.type.startsWith('image/')).map(item => item.getAsFile()).filter(Boolean);
    if (!images.length) images = Array.from(event.clipboardData?.files || []).filter(file => file.type.startsWith('image/'));
    if (!images.length) return; // Leave ordinary text paste to the browser.
    event.preventDefault();
    if (!state.ready || state.busy && !processingImagePaste) { setStatus('当前操作尚未完成，请稍后重新粘贴图片。', true); return; }
    if (images.length > 20) { setStatus('一次最多粘贴 20 张图片。', true); return; }
    queuedImages += images.length;
    imagePasteQueue.push({ epoch: state.epoch, files: images });
    void processImagePastes();
  });

  async function processImagePastes() {
    if (processingImagePaste) return;
    processingImagePaste = true;
    const token = beginBusy();
    let added = 0;
    const failures = [];
    let statusEpoch = null;
    try {
      while (imagePasteQueue.length) {
        const batch = imagePasteQueue.shift();
        for (const file of batch.files) {
          try {
            if (batch.epoch !== state.epoch || !state.ready) continue;
            statusEpoch = batch.epoch;
            if (file.size > 20 * 1024 * 1024) throw new Error('图片超过 20 MiB，请选择文件导入。');
            const url = await new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(reader.result);
              reader.onerror = () => reject(new Error('无法读取本次粘贴的图片。'));
              reader.readAsDataURL(file);
            });
            if (batch.epoch !== state.epoch) continue;
            const value = await hostCall('panel_add_image', { image_base64: url.slice(url.indexOf(',') + 1), mime_type: file.type });
            if (batch.epoch !== state.epoch) continue;
            if (!value?.path) throw new Error('图片未暂存成功。');
            added += addPaths([value.path], 'attachment', url);
          } catch (error) {
            if (batch.epoch === state.epoch) failures.push(error.message);
          } finally {
            queuedImages = Math.max(0, queuedImages - 1);
          }
        }
      }
      if (statusEpoch !== null && statusEpoch === state.epoch && state.ready) {
        setStatus(`已将 ${added} 张图片加入需求附件，已有代码输入保持不变。${failures.length ? ` ${failures.length} 张未添加：${failures.join('；')}` : ''}`, !!failures.length);
      }
    } finally { processingImagePaste = false; endBusy(token); }
  }
  $('cancel-paste').addEventListener('click', () => {
    pasteBox.hidden = true;
    setStatus('已取消粘贴，未添加内容。');
  });
  $('add-paste').addEventListener('click', () => {
    if (state.busy) return;
    const text = pasteText.value;
    if (!text.trim()) {
      setStatus('粘贴内容为空，未添加。', true);
      return;
    }
    const added = addText(text, pasteFilename.value);
    if (added) {
      pasteText.value = '';
      pasteFilename.value = '';
      setStatus(`已追加粘贴内容，共 ${state.sources.length} 项。`);
    }
  });

  previewButton.addEventListener('click', runPreview);
  importButton.addEventListener('click', runImport);

  async function collectAttachments(mode) {
    if (state.busy) return;
    const epoch = state.epoch;
    const token = beginBusy();
    try {
      const value = await hostCall(mode === 'files' ? 'panel_choose_files' : mode === 'screenshot' ? 'panel_screenshot' : 'panel_clipboard', mode === 'files' ? { initial: state.root.trim(), purpose: 'attachment' } : {});
      if (!isCurrent(token, epoch)) return;
      const paths = mode === 'files' ? value.paths : mode === 'screenshot' ? (value.path ? [value.path] : []) : value.files;
      if (paths?.length) setStatus(`已收集 ${addPaths(paths, 'attachment')} 个需求附件。`);
      else setStatus(value.note || '未收集到附件。请复制文件、复制截图或选择已保存的文件。');
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      setStatus(error.message, true);
    }
    finally { endBusy(token); }
  }
  $('choose-attachments').addEventListener('click', () => collectAttachments('files'));
  $('attachment-clipboard').addEventListener('click', () => collectAttachments('clipboard'));
  $('capture-screenshot').addEventListener('click', () => collectAttachments('screenshot'));
  function renderRequirementResults(response) {
    const output = $('requirement-results');
    clear(output);
    if (!response) return;
    const searchedRoot = state.root.trim();
    const items = Array.isArray(response.items) ? response.items : [];
    if (!items.length) output.appendChild(el('p', 'hint', '没有匹配的需求目录。'));
    for (const item of items) {
      const row = el('article', 'source-item');
      row.appendChild(el('strong', '', `${item.id || '未编号'} · ${item.title || '未填写标题'}`));
      row.appendChild(el('p', 'source-notes', item.directory));
      const generate = el('button', 'btn small', '重新生成提示词');
      generate.type = 'button';
      generate.addEventListener('click', () => {
        if (state.busy || searchedRoot !== state.root.trim()) return;
        activateTab('prompts');
        showPrompt(item, response.project_root || searchedRoot);
        picker.focus();
      });
      row.appendChild(generate);
      if (item.warnings?.length) row.appendChild(el('p', 'source-notes error', item.warnings.join('；')));
      output.appendChild(row);
    }
    for (const warning of response.warnings || []) output.appendChild(el('p', 'source-notes', warning));
  }

  $('search-requirements').addEventListener('click', async () => {
    if (state.busy) return;
    if (!state.root.trim()) { setStatus('请先选择或输入项目目录。', true); return; }
    const epoch = state.epoch;
    const token = beginBusy();
    const output = $('requirement-results');
    clear(output);
    const searchedRoot = state.root.trim();
    const searchedQuery = $('requirement-search').value;
    try {
      const response = await hostCall('panel_list_requirements', { root: searchedRoot, query: searchedQuery });
      if (!isCurrent(token, epoch)) return;
      if (searchedRoot !== state.root.trim() || searchedQuery !== $('requirement-search').value) {
        setStatus('项目目录或查询已变化，请重新查找。'); return;
      }
      state.historyQuery = searchedQuery;
      state.historyResponse = response;
      renderRequirementResults(response);
      setStatus(`找到 ${response.matches || 0} 个需求；材料归档状态不代表业务需求已实现。`);
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      setStatus(`查找需求失败：${error.message}`, true);
    }
    finally { endBusy(token); }
  });
  $('create-empty').addEventListener('click', async () => {
    if (state.busy) return;
    let request;
    try { request = buildRequest(true); } catch (error) { setStatus(error.message, true); return; }
    invalidatePreview();
    const epoch = state.epoch;
    const token = beginBusy();
    try {
      const preview = await hostCall('panel_preview', request);
      if (!isCurrent(token, epoch)) return;
      const payload = await hostCall('panel_import', { preview_id: preview.preview_id, conflict: 'skip' });
      if (!isCurrent(token, epoch)) return;
      showImportResult(payload, request.root);
      setStatus(payload.ok ? '空白需求目录已创建，可自行放入材料；当前清单尚未导入。' : '需求目录创建失败。', !payload.ok);
      void saveSettings();
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      setStatus(error.message, true);
    }
    finally { endBusy(token); }
  });

  function setRemoteStatus(text, error = false) {
    const line = $('remote-status');
    line.textContent = text || '';
    line.className = `status-line${error ? ' error' : ''}`;
  }

  function formatRemoteSize(bytes) {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / 1024 / 1024).toFixed(2)} MiB`;
  }

  function formatRemoteExpiry(seconds) {
    try { return new Date(seconds * 1000).toLocaleString('zh-CN', { hour12: false }); }
    catch { return String(seconds); }
  }

  function remoteValidIds() {
    return new Set((state.remote.manifest?.files || []).map(file => file.id));
  }

  function foreignRemoteSourceCount(session) {
    return state.sources.filter(entry => entry.remoteSession && entry.remoteSession !== session).length;
  }

  function remoteBatchBlockReason(session, incomingCount) {
    const foreignCount = foreignRemoteSourceCount(session);
    if (foreignCount > 0) {
      return `来源清单中仍有 ${foreignCount} 项其他批次的远程来源（会话不同），请先删除该批远程来源或完成导入后再拉取；不会删除手工来源。`;
    }
    if (incomingCount < 1) return '请先勾选或匹配要拉取的远程文件。';
    return null;
  }

  function setRemoteReqStatus(text, error = false) {
    const line = $('remote-req-status');
    line.textContent = text || '';
    line.className = `status-line${error ? ' error' : ''}`;
  }

  function filteredRemoteFiles() {
    const files = state.remote.manifest?.files || [];
    const query = $('remote-search').value.trim().toLowerCase();
    if (!query) return files;
    return files.filter(file => file.name.toLowerCase().includes(query));
  }

  function updateRemoteSelectionUi() {
    const disabled = state.busy || !state.ready;
    const manifest = state.remote.manifest;
    const valid = remoteValidIds();
    for (const id of [...state.remote.selected]) {
      if (!valid.has(id)) state.remote.selected.delete(id);
    }
    const count = state.remote.selected.size;
    $('remote-selected-count').textContent = `已选 ${count} 项`;
    $('remote-pull').disabled = disabled || !manifest || count === 0;
    $('remote-refresh').disabled = disabled;
    $('remote-match').disabled = disabled || !manifest;
    $('remote-select-filtered').disabled = disabled || !manifest;
    $('remote-clear-selection').disabled = disabled || !manifest || count === 0;
    $('remote-req-send').disabled = disabled;
    const pulledRemoteCount = state.sources.filter(entry => entry.role !== 'attachment' && (entry.remoteSession || entry.remoteName)).length;
    $('view-batch-btn').disabled = disabled || pulledRemoteCount === 0;
    $('view-batch-btn').textContent = pulledRemoteCount ? `查看本批源码（${pulledRemoteCount}）` : '查看本批源码';
  }

  function pulledEntryForRemote(file) {
    return state.sources.find(entry => entry.role !== 'attachment' && (
      entry.remoteSession === state.remote.manifest?.session &&
      (entry.remoteId ? entry.remoteId === file.id : entry.remoteName === file.name)
    ));
  }

  function renderRemoteFiles() {
    const container = $('remote-files');
    const meta = $('remote-meta');
    const previousScroll = container.scrollTop || 0;
    clear(container);
    const manifest = state.remote.manifest;
    meta.hidden = !manifest;
    $('remote-controls').hidden = !manifest;
    if (manifest) {
      meta.textContent = `医院/项目：${manifest.project} ｜ 环境：${manifest.environment} ｜ 命名空间：${manifest.namespace} ｜ 有效期至：${formatRemoteExpiry(manifest.expires_at)}（共 ${manifest.files.length} 项）`;
      const filtered = filteredRemoteFiles();
      if (!filtered.length) container.appendChild(el('p', 'hint', manifest.files.length ? '没有符合当前搜索条件的远程文件。' : '当前远程清单为空。'));
      for (const file of filtered) {
        const row = el('div', 'source-item bos-result-select remote-file-row');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.className = 'remote-check';
        checkbox.checked = state.remote.selected.has(file.id);
        checkbox.setAttribute('data-remote-id', file.id);
        checkbox.setAttribute('aria-label', `选择远程文件 ${file.name}`);
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) state.remote.selected.add(file.id);
          else state.remote.selected.delete(file.id);
          updateRemoteSelectionUi();
        });
        const textWrap = el('div', 'remote-file-info');
        const nameNode = el('span', 'source-name', file.name);
        nameNode.setAttribute('title', file.name);
        textWrap.appendChild(nameNode);
        const pulled = pulledEntryForRemote(file);
        textWrap.appendChild(el('div', 'hint', `大小 ${formatRemoteSize(file.size)} · ${pulled ? '已拉取到暂存区' : '未拉取'} · 本机文件名 ${file.filename}`));
        const previewBtn = el('button', 'btn small remote-preview-btn', pulled ? '查看原文' : '未拉取');
        previewBtn.type = 'button';
        previewBtn.setAttribute('data-remote-preview', file.id);
        previewBtn.addEventListener('click', () => {
          if (state.busy) return;
          if (pulled) openSourceEntryPreview(pulled);
          else setRemoteStatus(`文件 ${file.name} 尚未拉取，请先勾选并拉取后再预览；当前未读取任何文件内容。`);
        });
        row.append(checkbox, textWrap, previewBtn);
        container.appendChild(row);
      }
    }
    container.scrollTop = previousScroll;
    updateRemoteSelectionUi();
  }

  async function refreshRemoteStatus() {
    try {
      const info = await hostCall('panel_remote_status');
      $('remote-config-hint').textContent = info?.message || (info?.configured ? '已找到本机远程拉取配置。' : '未配置远程拉取。');
    } catch (error) {
      $('remote-config-hint').textContent = `读取远程拉取配置状态失败：${error.message}`;
    }
  }

  $('remote-refresh').addEventListener('click', async () => {
    if (state.busy) return;
    const epoch = state.epoch;
    const token = beginBusy();
    setRemoteStatus('正在获取远程清单…');
    try {
      const value = await hostCall('panel_remote_manifest', {});
      if (!isCurrent(token, epoch)) return;
      state.remote.manifest = null;
      state.remote.selected.clear();
      if (!value?.configured) {
        renderRemoteFiles();
        $('remote-config-hint').textContent = value?.message || '未配置远程拉取。';
        setRemoteStatus('尚未配置远程拉取，请先按上方说明放置本机配置文件。');
        return;
      }
      state.remote.manifest = value;
      if (!$('remote-req-project').value.trim()) $('remote-req-project').value = value.project || '';
      if (!$('remote-req-namespace').value.trim()) $('remote-req-namespace').value = value.namespace || '';
      renderRemoteFiles();
      const foreignCount = foreignRemoteSourceCount(value.session);
      if (foreignCount > 0) {
        setRemoteStatus(`已切换到新清单（医院/项目：${value.project}，${value.files.length} 项），但来源清单仍保留 ${foreignCount} 项其他批次的远程来源；请先删除该批远程来源或完成导入后再拉取，手工来源不会自动删除。`, true);
      } else {
        setRemoteStatus(`已获取远程清单（${value.files.length} 项），请搜索、多行匹配或勾选后拉取。`);
      }
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      state.remote.manifest = null;
      state.remote.selected.clear();
      renderRemoteFiles();
      setRemoteStatus(`获取远程清单失败：${error.message}`, true);
    } finally {
      endBusy(token);
    }
  });

  $('remote-search').addEventListener('input', () => renderRemoteFiles());
  $('remote-match').addEventListener('click', () => {
    if (state.busy || !state.remote.manifest) return;
    const lines = [...new Set($('remote-match-input').value.split(/\r?\n/).map(line => line.trim().toLowerCase()).filter(Boolean))];
    if (!lines.length) { setRemoteStatus('请输入多行匹配内容（每行一个名称或片段）。', true); return; }
    const matched = state.remote.manifest.files.filter(file => lines.some(line => file.name.toLowerCase().includes(line)));
    for (const file of matched) state.remote.selected.add(file.id);
    renderRemoteFiles();
    setRemoteStatus(`多行匹配命中 ${matched.length} 项，当前共选中 ${state.remote.selected.size} 项。`);
  });
  $('remote-select-filtered').addEventListener('click', () => {
    if (state.busy || !state.remote.manifest) return;
    for (const file of filteredRemoteFiles()) state.remote.selected.add(file.id);
    renderRemoteFiles();
    setRemoteStatus(`已勾选当前筛选结果，当前共选中 ${state.remote.selected.size} 项。`);
  });
  $('remote-clear-selection').addEventListener('click', () => {
    state.remote.selected.clear();
    renderRemoteFiles();
    setRemoteStatus('已清空远程勾选。');
  });

  $('remote-pull').addEventListener('click', async () => {
    const manifest = state.remote.manifest;
    if (state.busy || !manifest) return;
    const valid = remoteValidIds();
    const ids = [...state.remote.selected].filter(id => valid.has(id));
    if (!ids.length) { setRemoteStatus('请先勾选或匹配要拉取的远程文件。', true); return; }
    const session = manifest.session;
    const project = manifest.project;
    const preBlock = remoteBatchBlockReason(session, ids.length);
    if (preBlock) {
      setRemoteStatus(preBlock, true);
      setStatus(preBlock, true);
      return;
    }
    const epoch = state.epoch;
    const token = beginBusy();
    setRemoteStatus(`正在拉取 ${ids.length} 个远程文件…`);
    try {
      const value = await hostCall('panel_remote_fetch', { session, ids });
      if (!isCurrent(token, epoch)) return;
      if (state.remote.manifest?.session !== session) {
        throw new Error('拉取期间远程清单已切换，本批未加入来源清单。');
      }
      const items = Array.isArray(value?.items) ? value.items : [];
      if (!items.length || items.length !== ids.length || items.some(item => !item?.path || !item?.filename)) {
        throw new Error('远程返回文件数量或路径与所选不一致，整批未加入来源清单。');
      }
      const postBlock = remoteBatchBlockReason(session, items.length);
      if (postBlock) throw new Error(`拉取后来源清单复核未通过，本批未加入：${postBlock}`);
      for (const item of items) {
        const manifestFile = (state.remote.manifest?.files || []).find(file => file.name === item.name);
        state.sources.push({
          id: `src-${state.nextSourceId}`, number: state.nextSourceId++, kind: 'path',
          path: item.path, role: 'source', text: '', filename: item.filename, destination: '',
          preview: null, imageUrl: '', remoteName: item.name || item.filename,
          remoteSession: session, remoteProject: project, stageId: item.stage_id || '', remoteId: manifestFile?.id || '',
        });
      }
      const added = items.length;
      for (const id of ids) state.remote.selected.delete(id);
      invalidatePreview('来源清单已变化，请重新预览。');
      renderSources();
      renderRemoteFiles();
      setStatus(`已拉取 ${added} 个远程文件加入来源清单（原手动来源保留），可点击“查看本批源码”阅读或预览确认冲突后导入。`);
      setRemoteStatus(`已成功拉取 ${added} 项并暂存到本机安全临时目录；可点击上方“查看本批源码”直接预览。`);
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      const retryHint = /会话|过期|重新获取/.test(error.message) ? ' 请点击“获取远程清单”刷新后再重拉（已拉取的暂存来源不受影响）。' : '';
      setStatus(`远程拉取失败，整批未加入来源清单：${error.message}${retryHint}`, true);
      setRemoteStatus(`远程拉取失败：${error.message}${retryHint}`, true);
    } finally {
      endBusy(token);
    }
  });

  $('remote-req-send').addEventListener('click', async () => {
    if (state.busy) return;
    const project = $('remote-req-project').value.trim();
    const namespace = $('remote-req-namespace').value.trim();
    const patterns = [...new Set($('remote-req-patterns').value.split(/\r?\n/).map(line => line.trim()).filter(Boolean))];
    if (!project || !namespace) { setRemoteReqStatus('请填写目标医院项目与命名空间。', true); return; }
    if (!patterns.length) { setRemoteReqStatus('请填写至少一行源名称或前缀规则。', true); return; }
    const epoch = state.epoch;
    const token = beginBusy();
    setRemoteReqStatus(`正在加密并发送 ${patterns.length} 行需求清单…`);
    try {
      const value = await hostCall('panel_remote_request', { project, namespace, patterns });
      if (!isCurrent(token, epoch)) return;
      if (!value?.sent) throw new Error(value?.message || '本机尚未配置远程读取配置，无法发送。');
      const message = `已发送 ${value.count} 行名称到交换服务（有效期至 ${formatRemoteExpiry(value.expires_at)}）；请通知院内手动接收清单、预览后发布。`;
      setRemoteReqStatus(message);
      setStatus(message);
    } catch (error) {
      if (!isCurrent(token, epoch)) return;
      setRemoteReqStatus(`发送需求清单失败：${error.message}`, true);
      setStatus(`发送需求清单失败：${error.message}`, true);
    } finally {
      endBusy(token);
    }
  });

  function renderTabs() {
    const list = $('tab-list');
    clear(list);
    for (const id of state.tabs.open) {
      const def = TAB_DEFS.find(item => item.id === id);
      if (!def) continue;
      const active = id === state.tabs.active;
      const wrap = el('div', `tab-item${active ? ' active' : ''}`);
      wrap.setAttribute('data-tab-id', id);
      const openButton = el('button', 'tab-button', def.label);
      openButton.type = 'button';
      openButton.setAttribute('data-tab-open', id);
      openButton.setAttribute('role', 'tab');
      openButton.setAttribute('aria-selected', String(active));
      openButton.addEventListener('click', () => activateTab(id));
      const closeButton = el('button', 'tab-close', '×');
      closeButton.type = 'button';
      closeButton.setAttribute('data-tab-close', id);
      closeButton.setAttribute('aria-label', `关闭${def.label}`);
      closeButton.title = `关闭${def.label}（仅隐藏页签，不丢输入）`;
      closeButton.addEventListener('click', () => closeTab(id));
      wrap.append(openButton, closeButton);
      list.appendChild(wrap);
    }
    const menu = $('tab-menu');
    clear(menu);
    for (const def of TAB_DEFS) {
      const isOpen = state.tabs.open.includes(def.id);
      const item = el('button', 'tab-menu-item', `${def.label}${isOpen ? '（已打开）' : ''}`);
      item.type = 'button';
      item.setAttribute('role', 'menuitem');
      item.setAttribute('data-menu-tab', def.id);
      item.addEventListener('click', () => {
        $('tab-menu').hidden = true;
        $('tab-add').setAttribute('aria-expanded', 'false');
        activateTab(def.id);
      });
      menu.appendChild(item);
    }
    const restore = el('button', 'tab-menu-item', '恢复默认页签');
    restore.type = 'button';
    restore.setAttribute('data-tab-restore', 'defaults');
    restore.addEventListener('click', () => {
      $('tab-menu').hidden = true;
      restoreDefaultTabs();
    });
    menu.appendChild(restore);
    for (const def of TAB_DEFS) {
      const panel = $(`tab-panel-${def.id}`);
      if (!panel) continue;
      const active = def.id === state.tabs.active && state.tabs.open.includes(def.id);
      panel.hidden = !active;
      panel.classList.toggle('active', active);
    }
    $('tab-empty').hidden = state.tabs.open.length > 0;
    list.querySelector?.('.tab-item.active')?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function activateTab(id) {
    if (!TAB_DEFS.some(def => def.id === id)) return;
    const previous = state.tabs.active ? $(`tab-panel-${state.tabs.active}`) : null;
    if (previous) tabScrolls.set(state.tabs.active, previous.scrollTop || 0);
    if (!state.tabs.open.includes(id)) state.tabs.open.push(id);
    state.tabs.active = id;
    if (id === 'paste') pasteBox.hidden = false;
    if (panelWidth() <= 660) {
      state.panes.leftCollapsed = state.panes.rightCollapsed = true;
      applyPaneLayout();
    }
    renderTabs();
    const panel = $(`tab-panel-${id}`);
    if (panel) panel.scrollTop = tabScrolls.get(id) || 0;
  }

  function closeTab(id) {
    if (!state.tabs.open.includes(id)) return;
    const closingPanel = $(`tab-panel-${id}`);
    if (closingPanel) tabScrolls.set(id, closingPanel.scrollTop || 0);
    state.tabs.open = state.tabs.open.filter(item => item !== id);
    if (state.tabs.active === id) state.tabs.active = state.tabs.open.at(-1) || '';
    renderTabs();
    const activePanel = state.tabs.active ? $(`tab-panel-${state.tabs.active}`) : null;
    if (activePanel && tabScrolls.has(state.tabs.active)) activePanel.scrollTop = tabScrolls.get(state.tabs.active);
  }

  function restoreDefaultTabs() {
    state.tabs.open = DEFAULT_TABS.slice();
    state.tabs.active = DEFAULT_TABS[0];
    renderTabs();
  }

  function panelWidth() {
    const docWidth = document.documentElement?.clientWidth;
    return docWidth || window.innerWidth || 1280;
  }

  function applyPaneLayout() {
    const leftHidden = Boolean(state.panes.leftCollapsed);
    const rightHidden = Boolean(state.panes.rightCollapsed);
    $('left-pane').hidden = leftHidden;
    $('right-pane').hidden = rightHidden;
    $('workspace').classList.toggle('left-collapsed', leftHidden);
    $('workspace').classList.toggle('right-collapsed', rightHidden);
    $('toggle-left').setAttribute('aria-expanded', String(!leftHidden));
    $('toggle-right').setAttribute('aria-expanded', String(!rightHidden));
  }

  function autoPanesForWidth() {
    const width = panelWidth();
    state.panes.rightCollapsed = width < 1180;
    state.panes.leftCollapsed = width < 900;
    applyPaneLayout();
  }

  function updateProjectLabels() {
    const label = state.projectName.trim() || basename(state.root) || '未选择项目';
    const rootText = state.root.trim();
    $('header-project').textContent = rootText ? label : '未选择项目';
    $('header-project').setAttribute('title', rootText);
    $('footer-project').textContent = rootText ? `${label} · ${rootText}` : '未选择项目';
    $('footer-project').setAttribute('title', rootText);
  }

  function parentFolderName(root) {
    const trimmed = String(root || '').replace(/[\\/]+$/, '');
    const parts = trimmed.split(/[\\/]+/).filter(Boolean);
    return parts.length > 1 ? parts[parts.length - 2] : '';
  }

  function collectSavedProjects() {
    const list = [];
    const seen = new Set();
    for (const project of Object.values(state.settings?.projects || {})) {
      if (!project || typeof project.root !== 'string' || !project.root.trim()) continue;
      const key = normalizeRoot(project.root);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ root: project.root, name: project.project_name?.trim() || basename(project.root) });
    }
    for (const root of state.settings?.recent_roots || []) {
      if (typeof root !== 'string' || !root.trim()) continue;
      const key = normalizeRoot(root);
      if (seen.has(key)) continue;
      seen.add(key);
      list.push({ root, name: basename(root) });
    }
    const counts = new Map();
    for (const item of list) {
      const key = item.name.toLowerCase();
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    for (const item of list) {
      const key = item.name.toLowerCase();
      item.label = (counts.get(key) || 0) > 1 ? `${item.name} · ${parentFolderName(item.root) || item.root}` : item.name;
      item.key = normalizeRoot(item.root);
    }
    return list;
  }

  function renderProjectList() {
    const box = $('project-list');
    if (!box) return;
    clear(box);
    const all = collectSavedProjects();
    const query = String($('project-search').value || '').trim().toLowerCase();
    const filtered = query
      ? all.filter(item => item.label.toLowerCase().includes(query) || item.name.toLowerCase().includes(query) || item.root.toLowerCase().includes(query))
      : all;
    const activeKey = state.root.trim() ? normalizeRoot(state.root) : '';
    if (!filtered.length) {
      box.appendChild(el('p', 'hint', all.length ? '没有匹配的项目。' : '暂无已保存项目，点击 ＋ 新增或选择本地目录。'));
    }
    for (const item of filtered) {
      const active = Boolean(activeKey) && item.key === activeKey;
      const button = el('button', `project-item${active ? ' active' : ''}`);
      button.type = 'button';
      button.setAttribute('data-project-key', item.key);
      button.setAttribute('role', 'option');
      button.setAttribute('aria-selected', String(active));
      button.setAttribute('title', item.root);
      button.appendChild(el('span', 'project-item-name', item.label));
      button.appendChild(el('span', 'project-item-path', item.root));
      button.addEventListener('click', () => {
        if (switchProject(item.root) && panelWidth() <= 660) {
          state.panes.leftCollapsed = true;
          applyPaneLayout();
        }
      });
      box.appendChild(button);
    }
    $('project-count').textContent = query ? `${filtered.length}/${all.length} 个项目` : `${all.length} 个项目`;
  }

  function createDefaultDraft(rootText) {
    const project = findProject(rootText);
    const profile = project ? (project.profile === 'flat' ? 'flat' : 'hisui') : (state.defaults.profile === 'flat' ? 'flat' : 'hisui');
    return {
      root: rootText,
      projectName: project?.project_name || basename(rootText) || '',
      profile,
      routes: project ? { ...DEFAULT_ROUTES[profile], ...(project.routes || {}) } : { ...DEFAULT_ROUTES[profile] },
      clsLayout: project?.cls_layout === 'fullname' ? 'fullname' : 'package',
      sessionId: randomId(),
      requirement: { system: 'manual', id: '', title: '', description: '', url: '', prompt: '', updated_at: '' },
      requirementOrigin: null,
      linkedRequirements: [],
      bosInputs: { id: '', tuser: '', tgroup: '', date: hongKongDate(0), date2: hongKongDate(1), title: '' },
      bosResults: [], bosSelected: -1, bosMultiMode: false, bosStatus: '', bosStatusError: false,
      bosMaterialStatus: '', bosMaterialError: false, originNote: '',
      sources: [],
      remoteManifest: null, remoteSelected: new Set(), remoteSearch: '', remoteMatchInput: '',
      remoteStatus: '', remoteStatusError: false,
      remoteReqProject: '', remoteReqNamespace: '', remoteReqPatterns: '', remoteReqStatus: '', remoteReqError: false,
      remoteScroll: 0,
      pasteText: '', pasteFilename: '', pasteBoxHidden: true,
      historyQuery: '', historyResponse: null,
      promptTarget: null, targetRoot: '', selectedTicket: null, promptText: '',
      treeExpanded: [],
    };
  }

  function captureDraft() {
    return {
      root: state.root,
      projectName: state.projectName,
      profile: state.profile,
      routes: { ...state.routes },
      clsLayout: state.clsLayout,
      sessionId: state.sessionId,
      nextSourceId: state.nextSourceId,
      conflict: conflictSelect.value,
      requirement: { ...state.requirement },
      requirementOrigin: state.requirementOrigin ? { ...state.requirementOrigin } : null,
      linkedRequirements: state.linkedRequirements.slice(),
      bosInputs: Object.fromEntries(Object.entries(bosInputs).map(([key, input]) => [key, input.value])),
      bosResults: state.bosResults.slice(), bosSelected: state.bosSelected, bosMultiMode: state.bosMultiMode,
      bosStatus: $('bos-query-status').textContent, bosStatusError: $('bos-query-status').className.includes('error'),
      bosMaterialStatus: $('bos-material-status').textContent, bosMaterialError: $('bos-material-status').className.includes('error'),
      originNote: $('requirement-source-detail').textContent,
      sources: state.sources.slice(),
      remoteManifest: state.remote.manifest, remoteSelected: new Set(state.remote.selected),
      remoteSearch: $('remote-search').value, remoteMatchInput: $('remote-match-input').value,
      remoteStatus: $('remote-status').textContent, remoteStatusError: $('remote-status').className.includes('error'),
      remoteReqProject: $('remote-req-project').value, remoteReqNamespace: $('remote-req-namespace').value,
      remoteReqPatterns: $('remote-req-patterns').value,
      remoteReqStatus: $('remote-req-status').textContent, remoteReqError: $('remote-req-status').className.includes('error'),
      remoteScroll: $('remote-files').scrollTop || 0,
      pasteText: pasteText.value, pasteFilename: pasteFilename.value, pasteBoxHidden: pasteBox.hidden,
      historyQuery: $('requirement-search').value, historyResponse: state.historyResponse,
      promptTarget: target ? { ...target } : null, targetRoot, selectedTicket, promptText: previewText.value,
      treeExpanded: [...state.treeExpanded],
    };
  }

  function applyDraft(draft, rootText, isFresh) {
    state.root = rootText;
    rootInput.value = rootText;
    state.projectName = draft.projectName || '';
    projectNameInput.value = state.projectName;
    state.profile = draft.profile === 'flat' ? 'flat' : 'hisui';
    profileSelect.value = state.profile;
    state.routes = { ...draft.routes };
    updateRouteInputs();
    state.clsLayout = draft.clsLayout === 'fullname' ? 'fullname' : 'package';
    clsSelect.value = state.clsLayout;
    state.sessionId = draft.sessionId || randomId();
    state.nextSourceId = draft.nextSourceId || 1;
    conflictSelect.value = draft.conflict || 'skip';

    state.requirement = { ...draft.requirement };
    state.requirementOrigin = draft.requirementOrigin ? { ...draft.requirementOrigin } : null;
    state.linkedRequirements = (draft.linkedRequirements || []).slice();
    if (linkedMode()) syncLinkedRequirementState();
    else {
      unlockRequirementFields();
      for (const [name, input] of Object.entries(requirementInputs)) input.value = state.requirement[name] ?? '';
    }
    renderRequirementOrigin(draft.originNote || '');
    renderLinkedRequirements();

    for (const [name, input] of Object.entries(bosInputs)) input.value = draft.bosInputs?.[name] ?? '';
    state.bosResults = (draft.bosResults || []).slice();
    state.bosSelected = draft.bosSelected ?? -1;
    state.bosMultiMode = Boolean(draft.bosMultiMode);
    if (state.bosResults.length) {
      if (state.bosMultiMode) renderMultiBosResults();
      else renderBosResults({ total: state.bosResults.length });
    } else clear(bosResults);
    setBosStatus(draft.bosStatus || '', draft.bosStatusError);
    $('bos-material-status').textContent = draft.bosMaterialStatus || '';
    $('bos-material-status').className = `status-line${draft.bosMaterialError ? ' error' : ''}`;

    state.sources = (draft.sources || []).map(entry => ({ ...entry }));
    rowRefs.clear();
    renderSources();

    state.remote.manifest = draft.remoteManifest || null;
    state.remote.selected = new Set(draft.remoteSelected || []);
    $('remote-search').value = draft.remoteSearch || '';
    $('remote-match-input').value = draft.remoteMatchInput || '';
    $('remote-req-project').value = draft.remoteReqProject || '';
    $('remote-req-namespace').value = draft.remoteReqNamespace || '';
    $('remote-req-patterns').value = draft.remoteReqPatterns || '';
    renderRemoteFiles();
    $('remote-files').scrollTop = draft.remoteScroll || 0;
    let remoteStatus = draft.remoteStatus || '';
    let remoteError = Boolean(draft.remoteStatusError);
    if (state.remote.manifest && Number(state.remote.manifest.expires_at) * 1000 <= Date.now()) {
      remoteStatus = `${remoteStatus ? `${remoteStatus} ` : ''}当前保存的远程清单已过期，请点击“获取远程清单”刷新后再拉取；已拉取的暂存来源仍可预览。`;
      remoteError = true;
    }
    setRemoteStatus(remoteStatus, remoteError);
    setRemoteReqStatus(draft.remoteReqStatus || '', draft.remoteReqError);

    pasteText.value = draft.pasteText || '';
    pasteFilename.value = draft.pasteFilename || '';
    pasteBox.hidden = Boolean(draft.pasteBoxHidden);

    state.historyQuery = draft.historyQuery || '';
    $('requirement-search').value = state.historyQuery;
    state.historyResponse = draft.historyResponse || null;
    renderRequirementResults(state.historyResponse);

    state.preview = null;
    state.previewBlocked = false;
    clear(resultBox);
    resultBox.hidden = true;
    setSummary(isFresh ? '尚未预览。' : '切换项目后原预览已失效，请重新预览。');

    target = draft.promptTarget ? { ...draft.promptTarget } : null;
    targetRoot = draft.targetRoot || '';
    selectedTicket = draft.selectedTicket || null;
    updatePrompt();
    if (!isFresh && draft.promptText !== undefined) {
      previewText.value = draft.promptText;
      refreshOrca();
    }

    state.treeExpanded = new Set(draft.treeExpanded || []);
    treeModel = new Map();
    codeView = { items: [], index: 0 };
    codeViewRevision++;
    renderCodePreviewState();
    renderTree();
  }

  function switchProject(nextRoot, { silentStatus = false } = {}) {
    if (state.busy) {
      rootInput.value = state.root;
      refreshRecentSelect();
      setStatus('正在进行导入、拉取或收集操作，已保护当前批次并阻止项目切换；请完成后再切换项目。', true);
      return false;
    }
    const nextText = String(nextRoot || '').trim();
    const nextKey = normalizeRoot(nextText);
    if (nextKey === state.projectKey) {
      state.root = nextText;
      rootInput.value = nextText;
      refreshRecentSelect();
      renderProjectList();
      updateProjectLabels();
      return true;
    }
    invalidatePreview('项目已切换，原预览已失效，请重新预览。');
    projectDrafts.set(state.projectKey, captureDraft());
    // Keep unsaved drafts for this panel lifetime, including older projects.

    state.epoch++;
    state.busyToken++;
    state.bosRevision++;
    state.bosApplyRevision++;
    state.bosBusy = false;
    treeEpoch++;
    codeViewRevision++;
    contentPreviewRevision++;
    if ($('content-preview').open) $('content-preview').close();

    const cached = projectDrafts.get(nextKey);
    projectDrafts.delete(nextKey);
    const isFresh = !cached;
    const draft = cached || createDefaultDraft(nextText);
    state.projectKey = nextKey;
    applyDraft(draft, nextText, isFresh);
    recentSelect.value = (state.settings?.recent_roots || []).includes(nextText) ? nextText : '';
    renderProjectList();
    updateProjectLabels();
    updateControls();
    void loadTree({ restore: true });
    if (!silentStatus) setStatus(`已切换到项目：${nextText || '未填写路径'}；需求、来源、BOS、远端勾选与提示词目标均按项目隔离。`);
    return true;
  }

  function mergeTreePageInto(map, rel, value, append) {
    const existing = map.get(rel);
    let entries = Array.isArray(value.entries) ? value.entries : [];
    if (append && existing) {
      const seen = new Set(existing.entries.map(item => item.relative_path));
      entries = [...existing.entries, ...entries.filter(item => !seen.has(item.relative_path))];
    }
    map.set(rel, { entries, nextOffset: value.next_offset ?? null, total: value.total ?? entries.length, exists: value.exists !== false });
  }

  function renderTree() {
    const container = $('tree-root');
    clear(container);
    const rootText = state.root.trim();
    $('tree-root-label').textContent = rootText ? `根目录：${rootText}` : '未选择项目根目录';
    $('tree-root-label').setAttribute('title', rootText);
    if (!rootText) {
      container.appendChild(el('p', 'hint', '请先从左侧选择项目或在项目目录页输入目录。'));
      return;
    }
    renderTreeLevel('', container, 0);
  }

  function renderTreeLevel(rel, container, depth) {
    const model = treeModel.get(rel);
    if (!model) {
      container.appendChild(el('p', 'hint', depth === 0 ? '目录加载中，或点击“刷新”重试。' : '加载中…'));
      return;
    }
    if (model.exists === false) {
      container.appendChild(el('p', 'hint', '项目目录尚未创建；预览不会创建目录，导入时才会创建。'));
      return;
    }
    if (!model.entries.length) {
      container.appendChild(el('p', 'hint', '（空目录）'));
      return;
    }
    for (const entry of model.entries) {
      const wrap = el('div', 'tree-node');
      const row = el('div', 'tree-row');
      row.style.paddingLeft = `${Math.min(depth, 20) * 14}px`;
      if (entry.kind === 'dir') {
        const expanded = state.treeExpanded.has(entry.relative_path);
        const button = el('button', 'tree-item tree-dir', `${expanded ? '▾ ' : '▸ '}${entry.name}`);
        button.type = 'button';
        button.setAttribute('data-rel', entry.relative_path);
        button.setAttribute('aria-expanded', String(expanded));
        button.setAttribute('title', entry.name);
        button.addEventListener('click', () => {
          if (state.busy) return;
          if (state.treeExpanded.has(entry.relative_path)) state.treeExpanded.delete(entry.relative_path);
          else {
            state.treeExpanded.add(entry.relative_path);
            if (!treeModel.has(entry.relative_path)) void loadTreeChildren(entry.relative_path);
          }
          renderTree();
        });
        row.appendChild(button);
        wrap.appendChild(row);
        if (expanded) {
          const children = el('div', 'tree-children');
          renderTreeLevel(entry.relative_path, children, depth + 1);
          wrap.appendChild(children);
        }
      } else if (entry.kind === 'file') {
        const button = el('button', 'tree-item tree-file', entry.name);
        button.type = 'button';
        button.setAttribute('data-rel', entry.relative_path);
        button.setAttribute('title', entry.previewable ? entry.relative_path : `${entry.relative_path}（超过预览上限或特殊文件）`);
        button.addEventListener('click', () => previewTreeFile(entry));
        row.appendChild(button);
        wrap.appendChild(row);
      } else {
        const note = el('button', 'tree-item tree-link', `${entry.name}（链接/特殊项已跳过）`);
        note.type = 'button';
        note.disabled = true;
        note.setAttribute('data-rel', entry.relative_path);
        row.appendChild(note);
        wrap.appendChild(row);
      }
      container.appendChild(wrap);
    }
    if (model.nextOffset !== null && model.nextOffset !== undefined) {
      const more = el('button', 'btn small tree-more', `加载更多（已显示 ${model.entries.length}/${model.total}）`);
      more.type = 'button';
      more.setAttribute('data-tree-more', rel);
      more.addEventListener('click', () => void loadMoreTree(rel));
      container.appendChild(more);
    }
  }

  async function loadTree({ restore = false } = {}) {
    const epoch = ++treeEpoch;
    treeLoading.clear();
    const projectKey = state.projectKey;
    const rootText = state.root.trim();
    const status = $('tree-status');
    if (!rootText) {
      treeModel = new Map();
      renderTree();
      status.textContent = '选择项目后显示只读目录。';
      return;
    }
    status.textContent = '正在读取只读目录树…';
    try {
      const first = await hostCall('panel_fs_list', { root: rootText, relative_path: '', offset: 0, limit: 200 });
      if (epoch !== treeEpoch || projectKey !== state.projectKey) return;
      const nextModel = new Map();
      mergeTreePageInto(nextModel, '', first, false);
      if (first.exists !== false && restore && state.treeExpanded.size) {
        const expanded = [...state.treeExpanded].slice(0, 120);
        await Promise.all(expanded.map(async rel => {
          try {
            const value = await hostCall('panel_fs_list', { root: rootText, relative_path: rel, offset: 0, limit: 200 });
            if (epoch !== treeEpoch || projectKey !== state.projectKey) return;
            mergeTreePageInto(nextModel, rel, value, false);
          } catch { /* Collapsed or removed subdirectories stay unexpanded on restore. */ }
        }));
      }
      if (epoch !== treeEpoch || projectKey !== state.projectKey) return;
      treeModel = nextModel;
      renderTree();
      status.textContent = first.exists === false ? '目录尚未创建（预览不建目录）。' : `只读树已更新，根目录共 ${first.total} 项。`;
    } catch (error) {
      if (epoch !== treeEpoch || projectKey !== state.projectKey) return;
      treeModel = new Map();
      renderTree();
      status.textContent = `目录树读取失败：${error.message}`;
      if (/不是已确认的项目根目录/.test(error.message)) {
        $('tree-root').appendChild(el('p', 'hint', '当前输入的目录尚未确认：完成一次“预览”或从左侧选择已保存项目后即可浏览。'));
      }
    }
  }

  async function loadTreeChildren(rel) {
    if (treeLoading.has(rel)) return;
    treeLoading.add(rel);
    const epoch = treeEpoch;
    const projectKey = state.projectKey;
    const rootText = state.root.trim();
    try {
      const value = await hostCall('panel_fs_list', { root: rootText, relative_path: rel, offset: 0, limit: 200 });
      if (epoch !== treeEpoch || projectKey !== state.projectKey) return;
      mergeTreePageInto(treeModel, rel, value, false);
    } catch (error) {
      if (epoch === treeEpoch && projectKey === state.projectKey) $('tree-status').textContent = `展开失败：${error.message}`;
    } finally {
      treeLoading.delete(rel);
      if (epoch === treeEpoch && projectKey === state.projectKey) renderTree();
    }
  }

  async function loadMoreTree(rel) {
    const model = treeModel.get(rel);
    if (!model || model.nextOffset === null || model.nextOffset === undefined || treeLoading.has(`more:${rel}`)) return;
    treeLoading.add(`more:${rel}`);
    const epoch = treeEpoch;
    const projectKey = state.projectKey;
    const rootText = state.root.trim();
    try {
      const value = await hostCall('panel_fs_list', { root: rootText, relative_path: rel, offset: model.nextOffset, limit: 200 });
      if (epoch !== treeEpoch || projectKey !== state.projectKey) return;
      mergeTreePageInto(treeModel, rel, value, true);
      renderTree();
    } catch (error) {
      if (epoch === treeEpoch && projectKey === state.projectKey) $('tree-status').textContent = `加载更多失败：${error.message}`;
    } finally { treeLoading.delete(`more:${rel}`); }
  }

  function renderCodePreviewState() {
    const current = codeView.items[codeView.index] || null;
    $('code-viewer').textContent = '';
    $('code-viewer').hidden = true;
    $('code-image-wrap').hidden = true;
    $('code-image').removeAttribute('src');
    $('code-meta').textContent = '';
    const originText = { local: '本地文件', staged: '暂存文件', pasted: '粘贴代码' };
    $('code-origin').textContent = current ? (originText[current.origin] || '只读文件') : '未加载';
    $('code-file-label').textContent = current ? current.label : '从右侧目录树、已拉取批次或来源清单选择文件查看原文；只读浏览不会加入导入清单。';
    $('code-file-path').textContent = current ? (current.relativePath || current.path || '') : '';
    const select = $('code-batch-select');
    clear(select);
    codeView.items.forEach((item, index) => {
      const option = el('option', '', `${index + 1}. ${item.label}`);
      option.value = String(index);
      select.appendChild(option);
    });
    select.value = String(codeView.index);
    $('code-batch-wrap').hidden = codeView.items.length <= 1;
    $('code-error').hidden = true;
    $('code-error').textContent = '';
  }

  async function loadCodeViewItem(index) {
    const item = codeView.items[index];
    if (!item) return;
    const revision = ++codeViewRevision;
    codeView.index = index;
    renderCodePreviewState();
    const viewer = $('code-viewer');
    const imageWrap = $('code-image-wrap');
    if (item.origin === 'pasted' || item.inlineText !== undefined) {
      const text = item.text ?? item.inlineText ?? '';
      item.origin = 'pasted';
      $('code-origin').textContent = '粘贴代码';
      viewer.textContent = text;
      viewer.hidden = false;
      imageWrap.hidden = true;
      $('code-image').removeAttribute('src');
      $('code-meta').textContent = `${text.length} 字符 · 粘贴原文只读预览`;
      return;
    }
    const projectKey = state.projectKey;
    $('code-meta').textContent = '正在读取只读内容…';
    viewer.hidden = true;
    imageWrap.hidden = true;
    try {
      const args = item.stageId ? { stage_id: item.stageId }
        : item.relativePath && item.root ? { root: item.root, relative_path: item.relativePath }
          : { path: item.path };
      const value = await hostCall('panel_fs_read', args);
      if (revision !== codeViewRevision || projectKey !== state.projectKey) return;
      const originText = { local: '本地文件', staged: '暂存文件', pasted: '粘贴代码' };
      $('code-origin').textContent = originText[value.origin || item.origin] || '只读文件';
      if (value.kind === 'image') {
        $('code-image').src = value.data_url;
        imageWrap.hidden = false;
        viewer.hidden = true;
      } else {
        viewer.textContent = value.text || '';
        viewer.hidden = false;
        imageWrap.hidden = true;
        $('code-image').removeAttribute('src');
      }
      $('code-meta').textContent = `${value.bytes} B · ${value.encoding || value.mime_type || ''} · 只读预览，不改变导入清单`;
    } catch (error) {
      if (revision !== codeViewRevision || projectKey !== state.projectKey) return;
      $('code-meta').textContent = '';
      viewer.hidden = true;
      imageWrap.hidden = true;
      $('code-error').textContent = error.message;
      $('code-error').hidden = false;
    }
  }

  function openSourceEntryPreview(entry) {
    codeView = {
      items: [{ sourceId: entry.id, label: entry.filename || basename(entry.path), path: entry.path, stageId: entry.stageId || '', origin: entry.remoteName ? 'staged' : 'local' }],
      index: 0,
    };
    activateTab('code-preview');
    void loadCodeViewItem(0);
  }

  function openPastedPreview(entry) {
    codeView = { items: [{ sourceId: entry.id, label: entry.filename || `粘贴内容 #${entry.number}`, text: entry.text, origin: 'pasted' }], index: 0 };
    activateTab('code-preview');
    void loadCodeViewItem(0);
  }

  function showBatchPreview() {
    const remoteEntries = state.sources.filter(entry => entry.role !== 'attachment' && (entry.remoteSession || entry.remoteName));
    if (!remoteEntries.length) {
      setRemoteStatus('当前项目尚未拉取远程源码；请先勾选并拉取后再查看本批原文。');
      return;
    }
    codeView = {
      items: remoteEntries.map(entry => ({ sourceId: entry.id, label: entry.remoteName || entry.filename || basename(entry.path), path: entry.path, stageId: entry.stageId || '', origin: 'staged' })),
      index: 0,
    };
    activateTab('code-preview');
    void loadCodeViewItem(0);
  }

  function previewTreeFile(entry) {
    if (!state.root.trim()) return;
    codeView = {
      items: [{ label: entry.name, root: state.root.trim(), relativePath: entry.relative_path, origin: 'local' }],
      index: 0,
    };
    activateTab('code-preview');
    void loadCodeViewItem(0);
  }

  function openProjectAddDialog() {
    if (state.busy) return;
    $('project-add-name').value = '';
    $('project-add-root').value = '';
    $('project-add-note').textContent = '';
    $('project-add-note').className = 'status-line';
    $('project-notice').textContent = '';
    const dialog = $('project-add-dialog');
    if (!dialog.open) dialog.showModal();
  }

  function bindWorkspaceEvents() {
    renderTabs();
    applyPaneLayout();
    $('tab-add').addEventListener('click', () => {
      $('tab-menu').hidden = !$('tab-menu').hidden;
      $('tab-add').setAttribute('aria-expanded', String(!$('tab-menu').hidden));
    });
    const dismissMenu = () => {
      $('tab-menu').hidden = true;
      $('tab-add').setAttribute('aria-expanded', 'false');
    };
    document.addEventListener?.('keydown', event => {
      if (event.key === 'Escape' && !$('tab-menu').hidden) { dismissMenu(); $('tab-add').focus(); }
    });
    document.addEventListener?.('click', event => {
      if (!$('tab-menu').hidden && !event.target.closest('.tab-menu-wrap')) dismissMenu();
    });
    $('tab-reopen-defaults').addEventListener('click', restoreDefaultTabs);
    $('toggle-left').addEventListener('click', () => {
      state.panes.leftCollapsed = !state.panes.leftCollapsed;
      if (panelWidth() < 900 && !state.panes.leftCollapsed) state.panes.rightCollapsed = true;
      applyPaneLayout();
    });
    $('collapse-left').addEventListener('click', () => {
      state.panes.leftCollapsed = true;
      applyPaneLayout();
    });
    $('toggle-right').addEventListener('click', () => {
      state.panes.rightCollapsed = !state.panes.rightCollapsed;
      if (panelWidth() < 900 && !state.panes.rightCollapsed) state.panes.leftCollapsed = true;
      applyPaneLayout();
    });
    $('collapse-right').addEventListener('click', () => {
      state.panes.rightCollapsed = true;
      applyPaneLayout();
    });
    if (typeof window.addEventListener === 'function') {
      window.addEventListener('resize', autoPanesForWidth);
    }
    $('project-search').addEventListener('input', renderProjectList);
    $('project-add').addEventListener('click', openProjectAddDialog);
    const closeAdd = () => {
      if ($('project-add-dialog').open) $('project-add-dialog').close();
      $('project-notice').textContent = '已取消新增项目，未修改项目配置。';
    };
    $('project-add-cancel').addEventListener('click', closeAdd);
    $('project-add-cancel-x').addEventListener('click', closeAdd);
    $('project-add-browse').addEventListener('click', async () => {
      const note = $('project-add-note');
      note.textContent = '正在打开目录选择器…';
      note.className = 'status-line';
      try {
        const value = await hostCall('panel_choose_directory', { initial: $('project-add-root').value.trim() });
        if (value?.canceled || !value?.path) {
          note.textContent = '已取消目录选择，输入内容保持不变。';
          return;
        }
        $('project-add-root').value = value.path;
        note.textContent = '已填入所选目录，点击“保存并打开”后才会保存。';
      } catch (error) {
        note.textContent = `目录选择失败：${error.message}，可手工输入路径。`;
        note.className = 'status-line error';
      }
    });
    $('project-add-confirm').addEventListener('click', async () => {
      const note = $('project-add-note');
      const root = $('project-add-root').value.trim();
      const name = $('project-add-name').value.trim() || basename(root);
      if (!root) {
        note.textContent = '请填写项目路径，或点击“选择目录…”。';
        note.className = 'status-line error';
        return;
      }
      const existing = findProject(root);
      const confirmButton = $('project-add-confirm');
      confirmButton.disabled = true;
      note.textContent = '正在保存项目配置…';
      note.className = 'status-line';
      try {
        const response = await hostCall('panel_save_settings', {
          root,
          project_name: name,
          profile: existing?.profile || state.defaults.profile || 'hisui',
          routes: existing?.routes || { ...state.defaults.routes },
          cls_layout: existing?.cls_layout || state.defaults.cls_layout || 'package',
        });
        state.settings = response?.settings || state.settings;
        if ($('project-add-dialog').open) $('project-add-dialog').close();
        refreshRecentSelect();
        switchProject(root);
        renderProjectList();
        const notice = response?.root_exists === false
          ? '已保存项目配置；目录尚未创建，预览不会创建目录（将在导入时创建）。'
          : '已保存并打开项目。';
        $('project-notice').textContent = notice;
        setStatus(notice, response?.root_exists === false);
      } catch (error) {
        note.textContent = `保存项目失败：${error.message}`;
        note.className = 'status-line error';
      } finally { confirmButton.disabled = false; }
    });
    $('tree-refresh').addEventListener('click', () => void loadTree({ restore: true }));
    $('view-batch-btn').addEventListener('click', showBatchPreview);
    $('code-batch-select').addEventListener('change', () => {
      const index = Number($('code-batch-select').value);
      void loadCodeViewItem(Number.isInteger(index) && index >= 0 ? index : 0);
    });
    $('footer-sources-btn').addEventListener('click', () => activateTab('sources'));
    $('footer-code-btn').addEventListener('click', () => {
      if (codeView.items.length) return activateTab('code-preview');
      if (state.sources.some(entry => entry.remoteSession)) return showBatchPreview();
      const first = state.sources.find(entry => entry.role !== 'attachment');
      if (!first) return activateTab('code-preview');
      if (first.kind === 'text') openPastedPreview(first);
      else openSourceEntryPreview(first);
    });
    $('footer-open-plan').addEventListener('click', () => activateTab('plan'));
    $('footer-preview-btn').addEventListener('click', () => {
      if (!$('footer-preview-btn').disabled) {
        activateTab('plan');
        void runPreview();
      }
    });
    $('footer-import').addEventListener('click', () => {
      if (!$('footer-import').disabled) {
        activateTab('plan');
        void runImport();
      }
    });
  }

  async function main() {
    setConnection('', '连接中');
    setSummary('尚未预览。');
    bosInputs.date.value = hongKongDate(0);
    bosInputs.date2.value = hongKongDate(1);
    renderRequirementOrigin();
    renderLinkedRequirements();
    updateRouteInputs();
    bindWorkspaceEvents();
    autoPanesForWidth();
    renderProjectList();
    updateProjectLabels();
    renderTree();
    renderCodePreviewState();
    updateControls();
    if (window.sourceIntakeHost?.onClose) {
      window.sourceIntakeHost.onClose(() => {
        setConnection('error', '已关闭');
        state.ready = false;
        state.epoch++;
        state.busyToken++;
        state.busy = false;
        state.bosRevision++;
        state.bosApplyRevision++;
        state.bosBusy = false;
        updateControls();
        setStatus('面板已关闭。', true);
      });
    }
    try {
      const data = await hostCall('panel_state');
      state.ready = true;
      applySettings(data);
      preferences = data.prompt_preferences || preferences;
      fillPicker(preferences.selected);
      const initialSavedRoot = state.settings?.recent_roots?.[0] || Object.values(state.settings?.projects || {})[0]?.root || '';
      if (initialSavedRoot) switchProject(initialSavedRoot, { silentStatus: true });
      else applyProjectRule(findProject(rootInput.value));
      renderProjectList();
      updateProjectLabels();
      updateControls();
      setConnection('online', '已连接');
      void refreshBosStatus();
      void refreshRemoteStatus();
      const warnings = state.settings?.warnings || [];
      if (warnings.length) setStatus(warnings.join('；'));
      else setStatus('请选择项目目录并添加来源；预览不会写入文件。');
    } catch (error) {
      setConnection('error', '未连接');
      setStatus(`连接失败：${error.message}`, true);
      setSummary('无法连接 Codex 面板宿主。', 'error');
    }
  }

  const bridgeListeners = new Set();
  let bridgeNotifyScheduled = false;
  function scheduleBridgeNotify() {
    if (!bridgeListeners.size || bridgeNotifyScheduled) return;
    bridgeNotifyScheduled = true;
    setTimeout(() => {
      bridgeNotifyScheduled = false;
      for (const listener of [...bridgeListeners]) { try { listener(); } catch {} }
    }, 0);
  }
  const wrapForBridge = fn => function (...args) {
    try { return fn(...args); } finally { scheduleBridgeNotify(); }
  };
  renderSources = wrapForBridge(renderSources);
  renderProjectList = wrapForBridge(renderProjectList);
  renderRemoteFiles = wrapForBridge(renderRemoteFiles);
  renderTabs = wrapForBridge(renderTabs);
  renderBosResults = wrapForBridge(renderBosResults);
  renderMultiBosResults = wrapForBridge(renderMultiBosResults);
  renderLinkedRequirements = wrapForBridge(renderLinkedRequirements);
  renderCodePreviewState = wrapForBridge(renderCodePreviewState);
  setStatus = wrapForBridge(setStatus);
  setSummary = wrapForBridge(setSummary);
  setBosStatus = wrapForBridge(setBosStatus);
  setRemoteStatus = wrapForBridge(setRemoteStatus);
  updateControls = wrapForBridge(updateControls);
  updateProjectLabels = wrapForBridge(updateProjectLabels);
  updatePrompt = wrapForBridge(updatePrompt);
  refreshOrca = wrapForBridge(refreshOrca);

  const bridgeText = id => $(id)?.textContent || '';
  function bridgeCodeArgs(item) {
    return item.stageId ? { stage_id: item.stageId }
      : item.relativePath && item.root ? { root: item.root, relative_path: item.relativePath }
        : { path: item.path };
  }

  function bridgeSnapshot() {
    return {
      ready: state.ready, busy: state.busy,
      connectionLabel: bridgeText('connection-label'),
      root: state.root, projectKey: state.projectKey, projectName: state.projectName,
      projectNotice: bridgeText('project-notice'),
      projects: collectSavedProjects(),
      settingsProjects: state.settings?.projects || {},
      defaults: state.defaults,
      tabs: { open: state.tabs.open.slice(), active: state.tabs.active },
      statusText: bridgeText('status'), statusError: Boolean($('status')?.classList.contains('error')),
      summaryText: previewSummary.textContent, summaryClass: previewSummary.className,
      footerSourceText: $('footer-source-count').textContent,
      requirement: { id: state.requirement?.id || '', title: state.requirement?.title || '', system: state.requirement?.system || 'manual' },
      preview: state.preview ? { previewId: state.preview.preview_id, expiresAt: state.preview.expires_at, blocked: state.previewBlocked, summary: state.preview.plan?.summary || null } : null,
      canPreview: !state.busy && state.ready,
      canImport: Boolean(state.preview) && !state.previewBlocked && !state.busy && state.ready,
      conflict: conflictSelect.value,
      sources: state.sources.map(entry => {
        const item = entry.preview || {};
        const status = item.status || item.final_status || '';
        const kind = item.kind || (entry.role === 'attachment' ? 'attachment' : extensionKind(entry.filename || entry.destination || entry.path));
        const notes = [];
        if (item.destination) notes.push(`目标：${item.destination}`);
        if (item.filename) notes.push(`文件名：${item.filename}`);
        for (const note of item.notes || []) notes.push(String(note));
        if (item.error) notes.push(String(item.error));
        return {
          id: entry.id, number: entry.number, kind: entry.kind, role: entry.role || 'source',
          path: entry.path, filename: entry.filename || '', destination: entry.destination || '',
          textLength: entry.text ? entry.text.length : 0, label: sourceLabel(entry),
          kindText: KIND_TEXT[kind] || kind || '—', status, statusText: STATUS_TEXT[status] || status || '待预览', notesText: notes.join('；'),
          isImage: Boolean(entry.kind === 'path' && (entry.imageUrl || IMAGE_NAME.test(entry.path))),
          remoteName: entry.remoteName || '', remoteSession: entry.remoteSession || '', bosAuto: Boolean(entry.bosAuto),
        };
      }),
      pulledRemoteCount: state.sources.filter(entry => entry.role !== 'attachment' && (entry.remoteSession || entry.remoteName)).length,
      codeView: {
        items: codeView.items.map(item => ({ label: item.label || '', origin: item.origin || 'local' })),
        index: codeView.index, originText: bridgeText('code-origin'),
      },
      prompt: {
        preferences: { ...preferences, templates: preferences.templates.map(item => ({ ...item })) },
        selectedTemplateId: picker.value,
        builtIns: builtInPrompts.map(item => ({ id: item.id, name: item.name, body: item.body })),
        fields: { ...promptFields },
        target: target ? { ...target } : null,
        previewText: previewText.value,
        statusText: bridgeText('prompt-status'), warningText: bridgeText('prompt-warning'),
        orca: {
          visible: !$('orca-send-row').hidden, projectText: bridgeText('orca-project'),
          buttonText: $('orca-send').textContent, disabled: $('orca-send').disabled,
          statusText: bridgeText('orca-status'), statusHidden: $('orca-status').hidden,
        },
      },
      bos: {
        connectionText: bridgeText('bos-connection'), busy: state.bosBusy,
        cancelVisible: !bosCancelButton.hidden, cancelDisabled: bosCancelButton.disabled,
        statusText: bridgeText('bos-query-status'), materialStatus: bridgeText('bos-material-status'),
        inputs: Object.fromEntries(Object.entries(bosInputs).map(([key, input]) => [key, input.value])),
        multiMode: state.bosMultiMode, selected: state.bosSelected,
        results: state.bosResults.map((entry, index) => ({
          index, checked: Boolean(entry.checked), error: entry.error || '', queryFailed: Boolean(entry.queryFailed),
          record: entry.record || null,
        })),
        applyText: bosApplyButton.textContent, applyDisabled: bosApplyButton.disabled,
        appendText: bosAppendButton.textContent, appendDisabled: bosAppendButton.disabled, appendVisible: !bosAppendButton.hidden,
        linkedCountText: bosLinkedCount.textContent, linkedModeActive: linkedMode(),
        linked: state.linkedRequirements.map(item => ({
          id: item.requirement?.id || '', title: item.requirement?.title || '',
          collecting: Boolean(item.collecting), collectError: item.collectError || '',
          updatedAt: item.requirement?.updated_at || '', failuresCount: (item.materialFailures || []).length,
        })),
      },
      remote: {
        configHint: bridgeText('remote-config-hint'), manifest: state.remote.manifest || null,
        selectedIds: [...state.remote.selected], statusText: bridgeText('remote-status'),
        metaText: bridgeText('remote-meta'), metaVisible: !$('remote-meta').hidden,
        selectedCountText: bridgeText('remote-selected-count'),
        pullDisabled: $('remote-pull').disabled, pullText: $('remote-pull').textContent,
        batchDisabled: $('view-batch-btn').disabled, batchText: $('view-batch-btn').textContent, busy: state.busy,
      },
    };
  }

  async function bridgeAction(name, payload = {}) {
    switch (name) {
      case 'selectProject': return switchProject(String(payload.root || ''));
      case 'pickDirectory': return hostCall('panel_choose_directory', { initial: String(payload.initial || state.root || '') });
      case 'chooseDirectory': await chooseProjectDirectory(); return true;
      case 'addProject': {
        const root = String(payload.root || '').trim();
        const nameText = String(payload.name || '').trim() || basename(root);
        if (!root) throw new Error('请填写项目路径，或点击“选择目录…”。');
        const existing = findProject(root);
        const response = await hostCall('panel_save_settings', {
          root, project_name: nameText,
          profile: existing?.profile || state.defaults.profile || 'hisui',
          routes: existing?.routes || { ...state.defaults.routes },
          cls_layout: existing?.cls_layout || state.defaults.cls_layout || 'package',
        });
        state.settings = response?.settings || state.settings;
        refreshRecentSelect();
        switchProject(root);
        renderProjectList();
        const notice = response?.root_exists === false
          ? '已保存项目配置；目录尚未创建，预览不会创建目录（将在导入时创建）。'
          : '已保存并打开项目。';
        $('project-notice').textContent = notice;
        setStatus(notice, response?.root_exists === false);
        return { rootExists: response?.root_exists !== false, notice };
      }
      case 'activateTab': activateTab(String(payload.id || '')); return true;
      case 'closeTab': closeTab(String(payload.id || '')); return true;
      case 'clearPanel': clearPanel(); return true;
      case 'previewImport': activateTab('plan'); await runPreview(); return true;
      case 'runImport':
        if (payload.conflict) conflictSelect.value = String(payload.conflict);
        activateTab('plan'); await runImport(); return true;
      case 'setConflict': conflictSelect.value = String(payload.conflict || 'skip'); return true;
      case 'chooseSourceFiles': $('choose-files').click(); return true;
      case 'collectSourceClipboard': $('collect-clipboard').click(); return true;
      case 'chooseAttachments': $('choose-attachments').click(); return true;
      case 'addTextSource': {
        const ok = addText(String(payload.text || ''), String(payload.filename || ''));
        return { ok };
      }
      case 'updateSource': {
        const entry = state.sources.find(item => item.id === payload.id);
        if (!entry || state.busy) return false;
        if (typeof payload.filename === 'string') entry.filename = payload.filename.slice(0, 255);
        if (typeof payload.destination === 'string' && entry.role !== 'attachment') entry.destination = payload.destination.slice(0, 2048);
        invalidatePreview('来源清单已变化，请重新预览。');
        renderSources();
        return true;
      }
      case 'removeSource': {
        const entry = state.sources.find(item => item.id === payload.id);
        if (!entry || state.busy) return false;
        if (activeContentId === entry.id && $('content-preview').open) $('content-preview').close();
        state.sources = state.sources.filter(item => item.id !== entry.id);
        rowRefs.delete(entry.id);
        invalidatePreview('来源清单已变化，请重新预览。');
        renderSources();
        if (entry.remoteSession) renderRemoteFiles();
        if (codeView.items.some(item => item.sourceId === entry.id)) {
          codeViewRevision++;
          codeView = { items: [], index: 0 };
          renderCodePreviewState();
        }
        setStatus(`已删除 1 项，当前 ${state.sources.length} 项。`);
        return true;
      }
      case 'previewSource': {
        const entry = state.sources.find(item => item.id === payload.id);
        if (!entry) return { kind: 'none' };
        if (entry.kind === 'text') { openPastedPreview(entry); return { kind: 'code' }; }
        if (entry.isImage || IMAGE_NAME.test(entry.path)) {
          const value = await hostCall('panel_image_preview', { path: entry.path });
          return { kind: 'image', data_url: value.data_url };
        }
        openSourceEntryPreview(entry);
        return { kind: 'code' };
      }
      case 'showBatchPreview': showBatchPreview(); return true;
      case 'footerCode': $('footer-code-btn').click(); return true;
      case 'previewTreeFile':
        previewTreeFile({ name: String(payload.name || ''), relative_path: String(payload.relativePath || '') });
        return true;
      case 'selectCodeIndex': {
        const index = Number(payload.index);
        if (Number.isInteger(index) && codeView.items[index]) await loadCodeViewItem(index);
        return true;
      }
      case 'getCodeItemContent': {
        const index = Number.isInteger(Number(payload.index)) ? Number(payload.index) : codeView.index;
        const item = codeView.items[index];
        if (!item) return { kind: 'empty' };
        const label = item.label || '';
        if (item.origin === 'pasted' || item.inlineText !== undefined) {
          const text = item.text ?? item.inlineText ?? '';
          return { kind: 'text', text, meta: `${text.length} 字符 · 粘贴原文只读预览`, label, originText: '粘贴代码' };
        }
        const value = await hostCall('panel_fs_read', bridgeCodeArgs(item));
        const originLabels = { local: '本地文件', staged: '暂存文件', pasted: '粘贴代码' };
        return {
          kind: value.kind === 'image' ? 'image' : 'text',
          text: value.text || '', dataUrl: value.data_url || '',
          meta: `${value.bytes} B · ${value.encoding || value.mime_type || ''} · 只读预览，不改变导入清单`,
          label, originText: originLabels[value.origin || item.origin] || '只读文件',
        };
      }
      case 'syncBosInputs': {
        for (const [key, value] of Object.entries(payload.fields || {})) {
          if (bosInputs[key] && typeof value === 'string') bosInputs[key].value = value;
        }
        return true;
      }
      case 'runBosQuery': {
        for (const [key, value] of Object.entries(payload.fields || {})) {
          if (bosInputs[key] && typeof value === 'string') bosInputs[key].value = value;
        }
        await runBosQuery();
        return true;
      }
      case 'cancelBos': bosCancelButton.click(); return true;
      case 'refreshBosStatus': await refreshBosStatus(); return true;
      case 'setBosSelection': {
        const index = Number(payload.index);
        if (!Number.isInteger(index) || index < 0 || index >= state.bosResults.length) return false;
        if (state.bosMultiMode) state.bosResults[index].checked = payload.checked !== false;
        else state.bosSelected = index;
        updateControls();
        return true;
      }
      case 'applyBos': bosApplyButton.click(); return true;
      case 'appendBos': bosAppendButton.click(); return true;
      case 'removeLinked': removeLinkedRequirement(String(payload.id || '')); renderLinkedRequirements(); return true;
      case 'remoteRefresh': $('remote-refresh').click(); return true;
      case 'remotePull': $('remote-pull').click(); return true;
      case 'setRemoteSelection':
        state.remote.selected = new Set(Array.isArray(payload.ids) ? payload.ids.filter(id => typeof id === 'string') : []);
        renderRemoteFiles();
        updateControls();
        return true;
      case 'remoteSelectFiltered':
        if (typeof payload.search === 'string') $('remote-search').value = payload.search;
        $('remote-select-filtered').click();
        return true;
      case 'remoteMatch':
        $('remote-match-input').value = String(payload.text || '');
        $('remote-match').click();
        return true;
      case 'remoteClearSelection': $('remote-clear-selection').click(); return true;
      case 'selectPromptTemplate': {
        remember.checked = payload.remember !== undefined ? Boolean(payload.remember) : preferences.remember;
        picker.value = String(payload.id || 'general');
        updatePrompt();
        if (remember.checked) await savePrompts(preferences.templates, picker.value);
        fillPicker(preferences.selected || picker.value);
        return true;
      }
      case 'setPromptRemember':
        remember.checked = Boolean(payload.remember);
        return savePrompts(preferences.templates, picker.value);
      case 'savePromptTemplate': {
        const nameText = String(payload.name || '').trim();
        const bodyText = String(payload.body || '');
        if (!nameText) throw new Error('模板名称不能为空');
        if (!bodyText.trim()) throw new Error('模板正文不能为空');
        const id = String(payload.id || '').startsWith('custom-') ? String(payload.id).toLowerCase() : customId();
        const next = preferences.templates.filter(item => item.id !== id);
        next.push({ id, name: nameText, body: bodyText });
        remember.checked = preferences.remember;
        const ok = await savePrompts(next, id);
        if (!ok) throw new Error(bridgeText('prompt-warning') || '模板未保存，请检查名称和正文');
        fillPicker(id);
        return { ok: true, id };
      }
      case 'deletePromptTemplate': {
        const next = preferences.templates.filter(item => item.id !== payload.id);
        remember.checked = preferences.remember;
        const ok = await savePrompts(next, 'general');
        if (!ok) throw new Error(bridgeText('prompt-warning') || '模板删除失败');
        fillPicker('general');
        return { ok: true };
      }
      case 'updatePromptPreview': {
        previewText.value = String(payload.text || '');
        if (typeof Event === 'function') previewText.dispatchEvent(new Event('input', { bubbles: true }));
        refreshOrca();
        return true;
      }
      case 'resetPromptPreview': updatePrompt(); return previewText.value;
      case 'sendOrca': $('orca-send').click(); return true;
      default: throw new Error(`不支持的桌面面板操作：${name}`);
    }
  }

  if (typeof window !== 'undefined') {
    window.__siBridge = {
      getSnapshot: bridgeSnapshot,
      action: bridgeAction,
      onChange(listener) { bridgeListeners.add(listener); return () => bridgeListeners.delete(listener); },
    };
  }

  main();
})();
