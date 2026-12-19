const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { test } = require('node:test');
const { createRequire } = require('node:module');

const filesPath = path.join(__dirname, '../services/files.js');

function loadFiles({ userDataPath = '/data/user', signedUrl = 'https://example.test/signed' } = {}) {
  const calls = [];
  let downloadArgs = null;
  let openArgs = null;
  const wx = {
    env: userDataPath ? { USER_DATA_PATH: userDataPath } : {},
    downloadFile(options) {
      calls.push(['download', options]);
      downloadArgs = options;
      options.success({ statusCode: 200, tempFilePath: options.filePath || '/tmp/downloaded' });
    },
    openDocument(options) {
      calls.push(['openDocument', options]);
      openArgs = options;
      options.success();
    },
    navigateTo(options) { calls.push(['navigateTo', options]); },
    previewImage(options) { calls.push(['previewImage', options]); }
  };
  const moduleObject = { exports: {} };
  const nodeRequire = createRequire(filesPath);
  vm.runInNewContext(fs.readFileSync(filesPath, 'utf8'), {
    require(spec) {
      if (spec === './request') return { request: async () => ({ url: signedUrl }) };
      return nodeRequire(spec);
    },
    wx,
    console,
    module: moduleObject
  });
  return {
    api: moduleObject.exports,
    calls,
    get downloadArgs() { return downloadArgs; },
    get openArgs() { return openArgs; }
  };
}

test('PDF preview opens the native menu with a safe .pdf download path', async () => {
  const env = loadFiles();
  await env.api.openLibraryFile({ id: 'f1', title: '我的谱子/第 2 页.pdf', fileType: 'pdf' });
  assert.equal(env.openArgs.showMenu, true);
  assert.equal(env.openArgs.fileType, 'pdf');
  assert.equal(env.downloadArgs.filePath, '/data/user/我的谱子_第 2 页.pdf');
  assert.equal(env.openArgs.filePath, env.downloadArgs.filePath);
});

test('Office preview keeps showMenu false and the original temp path', async () => {
  const cases = [
    ['报告.docx', 'docx', 'docx'],
    ['表格.xlsx', 'xlsx', 'xlsx'],
    ['演示.pptx', 'pptx', 'pptx']
  ];
  for (const [title, fileType, expected] of cases) {
    const env = loadFiles();
    await env.api.openLibraryFile({ id: 'f2', title, fileType });
    assert.equal(env.openArgs.showMenu, false);
    assert.equal(env.openArgs.fileType, expected);
    assert.equal(env.downloadArgs.filePath, undefined);
    assert.equal(env.openArgs.filePath, '/tmp/downloaded');
  }
});

test('PDF menu still opens without a user data path', async () => {
  const env = loadFiles({ userDataPath: null });
  await env.api.openLibraryFile({ id: 'f3', title: 'a.pdf', fileType: 'application/pdf' });
  assert.equal(env.openArgs.showMenu, true);
  assert.equal(env.downloadArgs.filePath, undefined);
  assert.equal(env.openArgs.filePath, '/tmp/downloaded');
});

test('PDF download filename strips separators and illegal characters', async () => {
  const env = loadFiles();
  await env.api.openLibraryFile({ id: 'f4', title: 'a/b\\c:d.pdf', fileType: 'pdf' });
  assert.equal(env.downloadArgs.filePath, '/data/user/a_b_c_d.pdf');
});

test('PDF download filename falls back to document when title is empty', async () => {
  const env = loadFiles();
  await env.api.openLibraryFile({ id: 'f5', fileType: 'pdf' });
  assert.equal(env.downloadArgs.filePath, '/data/user/document.pdf');
});
