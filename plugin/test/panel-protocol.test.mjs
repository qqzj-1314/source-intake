import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PANEL_URI } from '../server.mjs';
import { fixture, createNative, previewArgs, readJson, writeLegacySettings } from './helpers.mjs';

const APP_ONLY = ['panel_state', 'panel_choose_directory', 'panel_choose_files', 'panel_clipboard',
  'panel_preview', 'panel_import', 'panel_save_settings', 'panel_save_prompts', 'panel_screenshot', 'panel_list_requirements',
  'panel_add_image', 'panel_image_preview', 'panel_bos_status', 'panel_bos_query', 'panel_bos_collect', 'panel_send_orca',
  'panel_remote_status', 'panel_remote_manifest', 'panel_remote_fetch', 'panel_remote_request',
  'panel_remote_v2_status', 'panel_remote_v2_submit', 'panel_remote_v2_wait',
  'panel_remote_v2_admin_overview', 'panel_remote_v2_admin_approve', 'panel_remote_v2_admin_reject',
  'panel_remote_v2_admin_set_status', 'panel_remote_v2_bind_project', 'panel_remote_v2_get_binding',
  'panel_fs_list', 'panel_fs_read'];

test('real MCP initialize/tools/resources expose the panel resource and app-only tools', async t => {
  const { client, call } = await fixture(t);
  const initialized = client.getServerVersion();
  assert.equal(initialized.name, 'source_intake');

  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['open_panel', ...APP_ONLY].sort());
  const opener = tools.find(tool => tool.name === 'open_panel');
  assert.equal(opener._meta.ui.resourceUri, PANEL_URI);
  assert.deepEqual(opener._meta['openai/ui'].entrypoints, [{ type: 'global' }, { type: 'thread' }]);
  assert.equal(opener.annotations.readOnlyHint, true);
  assert.equal(opener._meta.ui.visibility, undefined, 'open_panel stays visible to the model');
  for (const name of APP_ONLY) {
    const tool = tools.find(item => item.name === name);
    assert.deepEqual(tool._meta.ui, { resourceUri: PANEL_URI, visibility: ['app'] }, name);
  }
  const promptSaver = tools.find(tool => tool.name === 'panel_save_prompts');
  const sender = tools.find(tool => tool.name === 'panel_send_orca');
  assert.equal(sender.annotations.readOnlyHint, false);
  assert.deepEqual(Object.keys(sender.inputSchema.properties).sort(), ['prompt', 'ticket']);
  assert.equal(promptSaver.annotations.readOnlyHint, false);
  assert.deepEqual(Object.keys(promptSaver.inputSchema.properties).sort(), ['remember', 'revision', 'selected', 'templates']);
  assert.deepEqual([...promptSaver.inputSchema.required].sort(), ['remember', 'revision', 'selected', 'templates']);

  const { resources } = await client.listResources();
  assert.equal(resources[0].uri, PANEL_URI);
  assert.equal(resources[0].mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(resources[0]._meta.ui, { prefersBorder: false, csp: {} });
  const { contents } = await client.readResource({ uri: PANEL_URI });
  assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
  assert.equal(contents[0]._meta['openai/ui'].preferredDisplayMode, 'fullscreen');
  assert.deepEqual(contents[0]._meta['openai/ui'].availableDisplayModes, ['fullscreen']);
  const html = contents[0].text;
  assert.match(html, /ui\/initialize/);
  assert.match(html, /源码导入/);
  for (const id of ['root', 'choose-directory', 'recent-roots', 'requirement-id', 'requirement-title',
    'requirement-description', 'requirement-url', 'profile', 'route-csp', 'route-js', 'route-css', 'route-cls',
    'collect-clipboard', 'choose-files', 'paste-code', 'source-list', 'preview', 'import', 'conflict',
    'preview-summary', 'result', 'status', 'bos-id', 'bos-tuser', 'bos-tgroup', 'bos-date', 'bos-date2', 'bos-title',
    'bos-query', 'bos-cancel', 'bos-results', 'bos-apply', 'bos-append', 'bos-query-status', 'bos-connection', 'requirement-source', 'switch-manual',
    'bos-linked', 'bos-linked-count', 'bos-linked-list',
    'clear-panel', 'bos-material-status', 'prompt-template', 'prompt-new', 'prompt-preview',
    'prompt-editor', 'prompt-copy', 'prompt-remember', 'prompt-save', 'prompt-delete', 'orca-send', 'orca-status',
    'remote-box', 'remote-config-hint', 'remote-refresh', 'remote-pull', 'remote-selected-count', 'remote-status',
    'remote-meta', 'remote-controls', 'remote-search', 'remote-match-input', 'remote-match', 'remote-select-filtered',
    'remote-clear-selection', 'remote-files', 'remote-request-box', 'remote-req-project', 'remote-req-namespace',
    'remote-req-patterns', 'remote-req-send', 'remote-req-status', 'remote-mode-v2', 'remote-mode-manual',
    'remote-manual-pane', 'remote-v2-pane', 'remote-v2-route', 'remote-v2-device', 'remote-v2-patterns',
    'remote-v2-submit', 'remote-v2-status']) {
    assert.match(html, new RegExp(`id="${id}"`), id);
  }
  assert.match(html, /默认跳过/);
  assert.match(html, /备份后替换/);
  assert.match(html, /hisui/);
  assert.match(html, /flat/);
  assert.match(html, /function normalizeBosRequirement/);
  assert.match(html, /Asia\/Hong_Kong/);
  assert.doesNotMatch(html, /<script src="\/panel\.js"/);
  assert.doesNotMatch(html, /navigator\.clipboard/);
  assert.doesNotMatch(html, /localStorage/);
  assert.match(html, /textContent/);

  const opened = await call('open_panel');
  assert.equal(opened.isError, undefined);
  assert.match(opened.content[0].text, /源码导入面板已打开/);

  const script = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  assert.doesNotMatch(script, /innerHTML|insertAdjacentHTML|outerHTML|document\.write/,
    'source and settings are rendered through DOM text nodes only');
  assert.match(script, /textContent/);
  const bridge = await readFile(new URL('../panel-bridge.js', import.meta.url), 'utf8');
  assert.match(bridge, /2026-01-26/);
  assert.match(bridge, /ui\/initialize/);
});

test('panel settings take precedence when legacy and current keys use different separators', async t => {
  const { root, settingsDir, call } = await fixture(t);
  const project = join(root, '项目');
  const legacyKey = project.replace(/[\\/]/g, separator => separator === '/' ? '\\' : '/').toLowerCase();
  const legacyPath = await writeLegacySettings(settingsDir, {
    projects: { [legacyKey]: { root: project, project_name: '旧名称', profile: 'flat' } },
  });
  const before = await readFile(legacyPath);
  const saved = await call('panel_save_settings', { root: project, project_name: '新名称', profile: 'hisui' });
  assert.equal(saved.isError, undefined, saved.content?.[0]?.text);
  const { settings } = (await call('panel_state')).structuredContent;
  const projects = Object.values(settings.projects);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].project_name, '新名称');
  assert.equal(projects[0].profile, 'hisui');
  assert.deepEqual(await readFile(legacyPath), before);
});

test('panel_state merges legacy preferences; panel_save_settings never overwrites the old settings file', async t => {
  const { root, settingsDir, call } = await fixture(t);
  const legacyPath = await writeLegacySettings(settingsDir, {
    version: 1,
    recent_roots: ['D:\\旧项目'],
    projects: {
      'd:\\旧项目': { root: 'D:\\旧项目', project_name: '旧项目', profile: 'flat', routes: { csp: '', js: 'old/js' } },
    },
  });
  const legacyBefore = await readFile(legacyPath);

  const initial = (await call('panel_state')).structuredContent;
  assert.deepEqual(initial.settings.recent_roots, ['D:\\旧项目']);
  assert.equal(initial.settings.projects['d:\\旧项目'].project_name, '旧项目');
  assert.equal(initial.settings.projects['d:\\旧项目'].cls_layout, 'package');
  assert.equal(initial.settings.paths.legacy_exists, true);
  assert.equal(initial.defaults.profile, 'hisui');
  assert.deepEqual(initial.prompt_preferences, { remember: true, selected: 'general', templates: [], revision: '' });
  await assert.rejects(access(join(settingsDir, 'panel-settings.json')), { code: 'ENOENT' },
    'reading preferences must not create the panel settings file');
  await assert.rejects(access(join(settingsDir, 'prompt-preferences.json')), { code: 'ENOENT' },
    'reading preferences must not create the prompt preferences file');

  const newRoot = join(root, '新项目');
  const saved = await call('panel_save_settings', {
    root: newRoot,
    project_name: '新项目',
    profile: 'flat',
    routes: { csp: '', js: 'new/js', css: '', cls: '' },
    cls_layout: 'fullname',
  });
  assert.equal(saved.isError, undefined);
  assert.equal(saved.structuredContent.settings.recent_roots[0], newRoot);
  const merged = (await call('panel_state')).structuredContent;
  assert.ok(merged.settings.recent_roots.includes('D:\\旧项目'), 'legacy recent roots stay visible');
  const project = Object.values(merged.settings.projects).find(value => value.project_name === '新项目');
  assert.equal(project.profile, 'flat');
  assert.equal(project.cls_layout, 'fullname');
  assert.equal(project.routes.js, 'new/js');
  const panelSettings = await readJson(join(settingsDir, 'panel-settings.json'));
  assert.equal(panelSettings.version, 1);
  assert.ok(!JSON.stringify(panelSettings).includes('BOS-'), 'no requirement or source content is stored in preferences');
  assert.deepEqual(await readFile(legacyPath), legacyBefore, 'the old desktop settings file is only read');
});

test('native clipboard and file pickers run only on user-triggered tools and respect cancellation', async t => {
  const { root, call, native } = await fixture(t, {
    native: createNative({
      clipboard: () => ({ ok: true, kind: 'files', files: ['C:\\来源\\a.csp', 'C:\\来源\\b.js'] }),
      chooseDirectory: () => ({ ok: true, canceled: false, path: join(root, '已选目录') }),
      chooseFiles: () => ({ ok: true, canceled: false, paths: ['C:\\来源\\a.csp'] }),
    }),
  });
  const targetPath = join(root, '已选目录');
  assert.equal(native.calls.length, 0, 'connecting and reading state never touches the native clipboard');
  await call('panel_state');
  assert.equal(native.calls.length, 0);
  await assert.rejects(access(targetPath), { code: 'ENOENT' });

  const clipboard = (await call('panel_clipboard')).structuredContent;
  assert.equal(clipboard.kind, 'files');
  assert.deepEqual(clipboard.files, ['C:\\来源\\a.csp', 'C:\\来源\\b.js']);
  const directory = (await call('panel_choose_directory', { initial: root })).structuredContent;
  assert.equal(directory.canceled, false);
  assert.equal(directory.path, targetPath);
  await assert.rejects(access(targetPath), { code: 'ENOENT' }, 'choosing a directory never creates it');
  const files = (await call('panel_choose_files', { initial: root })).structuredContent;
  assert.deepEqual(files.paths, ['C:\\来源\\a.csp']);
  assert.equal(native.calls.length, 3);

  const cancelledFixture = await fixture(t, {
    native: createNative({
      chooseDirectory: () => ({ ok: true, canceled: true, path: null }),
      chooseFiles: () => ({ ok: true, canceled: true, paths: [] }),
    }),
  });
  const cancelledDirectory = (await cancelledFixture.call('panel_choose_directory')).structuredContent;
  assert.deepEqual(cancelledDirectory, { canceled: true, path: null });
  const cancelledFiles = (await cancelledFixture.call('panel_choose_files')).structuredContent;
  assert.deepEqual(cancelledFiles, { canceled: true, paths: [] });
  assert.equal(cancelledFixture.native.calls.length, 2);
});

test('pasted source containing HTML script fragments is planned as text and never echoed as executable markup', async t => {
  const { root, call } = await fixture(t);
  const text = '<script>alert("注入")</script>\nconst value = 1;\n';
  const response = await call('panel_preview', previewArgs(root, [
    { text, filename: 'demo.js' },
  ]));
  assert.equal(response.isError, undefined, response.content?.[0]?.text);
  const fields = response.structuredContent;
  assert.match(fields.preview_id, /^[0-9a-f-]{36}$/);
  const item = fields.plan.items[0];
  assert.equal(item.status, 'ready');
  assert.equal(item.kind, 'js');
  assert.equal(item.filename, 'demo.js');
  assert.equal(item.destination, 'frontend/scripts/dhcnewpro/dhcemc/demo.js');
  assert.ok(!JSON.stringify(fields).includes('alert("注入")'), 'the preview response does not carry pasted source markup as HTML');
  const source = await readFile(new URL('../panel.js', import.meta.url), 'utf8');
  assert.match(source, /textContent/);
  assert.doesNotMatch(source, /innerHTML/);

  const invalid = await call('panel_preview', previewArgs(root, [{ text: '', filename: 'empty.js' }]));
  assert.equal(invalid.isError, true);
  const missing = await call('panel_preview', previewArgs(root, [{ path: join(root, '不存在.csp') }]));
  assert.equal(missing.structuredContent?.plan?.items?.[0]?.status, 'invalid');
});

const CUSTOM_ID = 'custom-11111111-1111-4111-8111-111111111111';

test('panel_save_prompts persists custom templates independently with revision optimism', async t => {
  const { root, settingsDir, call } = await fixture(t);
  const templates = [{ id: CUSTOM_ID, name: ' 我的模板 ', body: '{{project}}\r\n需求 {{requirement_id}}\n  保留空格 $notVar\n' }];
  const saved = await call('panel_save_prompts', { remember: true, selected: CUSTOM_ID, templates, revision: '' });
  assert.equal(saved.isError, undefined, saved.content?.[0]?.text);
  const prefs = saved.structuredContent.prompt_preferences;
  assert.equal(prefs.remember, true);
  assert.equal(prefs.selected, CUSTOM_ID);
  assert.deepEqual(prefs.templates, [{ id: CUSTOM_ID, name: '我的模板', body: templates[0].body }],
    'custom template body is stored verbatim without variable interpolation');
  assert.ok(typeof prefs.revision === 'string' && prefs.revision.length > 0);
  assert.deepEqual((await call('panel_state')).structuredContent.prompt_preferences, prefs);
  assert.deepEqual(await readJson(join(settingsDir, 'prompt-preferences.json')), prefs);
  await assert.rejects(access(join(settingsDir, 'panel-settings.json')), { code: 'ENOENT' },
    'saving prompts does not create or modify project preferences');

  const stale = await call('panel_save_prompts', {
    remember: true, selected: 'codex', templates: [], revision: '',
  });
  assert.equal(stale.isError, true);
  assert.match(stale.content[0].text, /重新读取|更新/);
  assert.deepEqual(await readJson(join(settingsDir, 'prompt-preferences.json')), prefs,
    'a stale revision never overwrites saved prompts');

  const updated = await call('panel_save_prompts', {
    remember: false, selected: 'codex', templates, revision: prefs.revision,
  });
  assert.equal(updated.isError, undefined, updated.content?.[0]?.text);
  const updatedPrefs = updated.structuredContent.prompt_preferences;
  assert.equal(updatedPrefs.remember, false);
  assert.equal(updatedPrefs.selected, 'general', 'memory off always stores the general template');
  assert.deepEqual(updatedPrefs.templates, prefs.templates);
  assert.notEqual(updatedPrefs.revision, prefs.revision);

  const builtin = await call('panel_save_prompts', {
    remember: true, selected: 'orca-review', templates: [], revision: updatedPrefs.revision,
  });
  assert.equal(builtin.isError, undefined, builtin.content?.[0]?.text);
  assert.equal(builtin.structuredContent.prompt_preferences.selected, 'orca-review');

  const newRoot = join(root, '项目目录');
  const projectSaved = await call('panel_save_settings', {
    root: newRoot, project_name: '新项目', profile: 'flat', routes: {}, cls_layout: 'package',
  });
  assert.equal(projectSaved.isError, undefined, projectSaved.content?.[0]?.text);
  const afterProject = (await call('panel_state')).structuredContent;
  assert.deepEqual(afterProject.prompt_preferences, builtin.structuredContent.prompt_preferences,
    'saving project settings never alters prompt preferences');
  const panelSettings = await readJson(join(settingsDir, 'panel-settings.json'));
  assert.ok(!JSON.stringify(panelSettings).includes('prompt'), 'project settings file stays free of prompt preferences');
  assert.ok(!JSON.stringify(builtin.structuredContent.prompt_preferences).includes(newRoot),
    'prompt preferences file stays free of project settings');

  let revision = builtin.structuredContent.prompt_preferences.revision;
  for (const id of ['general', 'codex', 'qoder', 'board', 'orca-standard', 'orca-review',
    'orca-parallel', 'orca-team', 'analysis', 'resume']) {
    const response = await call('panel_save_prompts', { remember: true, selected: id, templates: [], revision });
    assert.equal(response.isError, undefined, `${id}: ${response.content?.[0]?.text}`);
    assert.equal(response.structuredContent.prompt_preferences.selected, id);
    revision = response.structuredContent.prompt_preferences.revision;
  }
});

test('panel_save_prompts enforces strict template, name, body, id and selection validation', async t => {
  const { call } = await fixture(t);
  const uuid = index => `custom-${String(index).padStart(8, '0')}-2222-4222-8222-${String(index).padStart(12, '0')}`;
  const save = args => call('panel_save_prompts', { remember: true, selected: 'general', templates: [], revision: '', ...args });
  const invalid = async (args, message) => {
    const response = await save(args);
    assert.equal(response.isError, true, message);
  };
  const template = (overrides = {}) => ({ id: CUSTOM_ID, name: '模板一', body: '正文', ...overrides });

  await invalid({ templates: [template({ id: 'general' })] }, 'built-in id is reserved');
  await invalid({ templates: [template({ id: 'custom-123' })] }, 'custom id must be custom- plus uuid');
  await invalid({ templates: Array.from({ length: 31 }, (_, index) => template({ id: uuid(index), name: `模板${index}` })) },
    'at most 30 custom templates');
  await invalid({ templates: [template({ name: '' })] }, 'empty name');
  await invalid({ templates: [template({ name: '   ' })] }, 'blank name');
  await invalid({ templates: [template({ name: '字'.repeat(51) })] }, 'name longer than 50');
  await invalid({ templates: [template({ body: '' })] }, 'empty body');
  await invalid({ templates: [template({ body: ' \r\n\t ' })] }, 'blank body');
  await invalid({ templates: [template({ body: '字'.repeat(12001) })] }, 'body longer than 12000');
  await invalid({ templates: [template(), template({ id: uuid(1), name: '模板一' })] }, 'duplicate name');
  await invalid({ templates: [template(), template({ id: uuid(1), name: ' 模板一 ' })] }, 'duplicate trimmed name');
  await invalid({ templates: [template(), template({ name: '另一个', id: CUSTOM_ID.toUpperCase() })] }, 'duplicate id');
  await invalid({ selected: 'missing-template' }, 'selected template must exist');
  await invalid({ selected: CUSTOM_ID }, 'selected custom template must be provided');

  const structural = async (args, message) => {
    const response = await call('panel_save_prompts', args);
    assert.equal(response.isError, true, message);
    assert.match(response.content[0].text, /Input validation error|Invalid arguments/i, message);
  };
  await structural({
    remember: true, selected: 'general', templates: [], revision: '', extra: true,
  }, 'unknown top-level fields are rejected by the schema');
  await structural({
    remember: true, selected: 'general', templates: [],
  }, 'all four top-level fields are required');
  await structural({
    prompt_preferences: { remember: true, selected: 'general', templates: [], revision: '' },
  }, 'nested payloads are rejected');
  await structural({
    remember: true, selected: 'general', templates: [{ id: CUSTOM_ID, name: '模板一', body: '正文', extra: 1 }], revision: '',
  }, 'template objects only accept id, name and body');
  await structural({
    remember: 'yes', selected: 'general', templates: [], revision: '',
  }, 'remember must be a boolean');

  const boundary = await save({
    templates: [
      template({ name: '字'.repeat(50), body: '字'.repeat(12000) }),
      { id: uuid(1), name: ' 变量模板 ', body: '{{a}} ${b} %c% {{unclosed}' },
    ],
    selected: CUSTOM_ID,
  });
  assert.equal(boundary.isError, undefined, boundary.content?.[0]?.text);
  const boundaryPrefs = boundary.structuredContent.prompt_preferences;
  assert.equal(boundaryPrefs.templates.length, 2);
  assert.equal(boundaryPrefs.templates[0].name.length, 50);
  assert.equal(boundaryPrefs.templates[0].body.length, 12000);
  assert.equal(boundaryPrefs.templates[1].name, '变量模板');
  assert.equal(boundaryPrefs.templates[1].body, '{{a}} ${b} %c% {{unclosed}');

  const thirtyFirst = await save({
    revision: boundaryPrefs.revision,
    templates: Array.from({ length: 31 }, (_, index) => template({ id: uuid(index), name: `模板${index}` })),
  });
  assert.equal(thirtyFirst.isError, true);
  const thirty = await save({
    revision: boundaryPrefs.revision,
    selected: uuid(0),
    templates: Array.from({ length: 30 }, (_, index) => template({ id: uuid(index), name: `模板${index}` })),
  });
  assert.equal(thirty.isError, undefined, thirty.content?.[0]?.text);
  assert.equal(thirty.structuredContent.prompt_preferences.templates.length, 30);
});

test('corrupt prompt preferences fall back to defaults without blocking the panel and can recover', async t => {
  const { root, settingsDir, call } = await fixture(t);
  const legacyPath = await writeLegacySettings(settingsDir, {
    version: 1,
    recent_roots: ['D:\\旧项目'],
    projects: { 'd:\\旧项目': { root: 'D:\\旧项目', project_name: '旧项目' } },
  });
  const legacyBefore = await readFile(legacyPath);
  const promptPath = join(settingsDir, 'prompt-preferences.json');
  await mkdir(settingsDir, { recursive: true });
  await writeFile(promptPath, '{broken json', 'utf8');

  const broken = await call('panel_state');
  assert.equal(broken.isError, undefined, broken.content?.[0]?.text);
  const brokenState = broken.structuredContent;
  assert.deepEqual(brokenState.prompt_preferences, { remember: true, selected: 'general', templates: [], revision: '' });
  assert.deepEqual(brokenState.settings.recent_roots, ['D:\\旧项目'], 'project preferences stay readable');
  assert.equal(brokenState.settings.projects['d:\\旧项目'].project_name, '旧项目');

  await writeFile(promptPath, JSON.stringify({ remember: true, selected: 'general', templates: 'bad', revision: 'old' }), 'utf8');
  assert.deepEqual((await call('panel_state')).structuredContent.prompt_preferences,
    { remember: true, selected: 'general', templates: [], revision: '' }, 'malformed stored preferences fall back to defaults');

  const recovered = await call('panel_save_prompts', {
    remember: true, selected: CUSTOM_ID,
    templates: [{ id: CUSTOM_ID, name: '恢复模板', body: '恢复正文' }], revision: '',
  });
  assert.equal(recovered.isError, undefined, recovered.content?.[0]?.text);
  assert.deepEqual(await readJson(promptPath), recovered.structuredContent.prompt_preferences);
  assert.deepEqual(await readFile(legacyPath), legacyBefore, 'legacy settings are never rewritten');
  assert.deepEqual((await call('panel_state')).structuredContent.prompt_preferences,
    recovered.structuredContent.prompt_preferences);
  await assert.rejects(access(join(settingsDir, 'panel-settings.json')), { code: 'ENOENT' });
  const projectRoot = join(root, '项目');
  assert.equal((await call('panel_save_settings', { root: projectRoot })).isError, undefined);
  assert.deepEqual((await call('panel_state')).structuredContent.settings.recent_roots[0], projectRoot);
});
