const { request } = require('./request');

function getFileType(file = {}) {
  const raw = String(file.fileType || file.type || file.mimeType || file.mime_type || file.extension || '').toLowerCase();
  const title = String(file.title || file.name || file.fileName || file.file_name || '').toLowerCase();
  if (raw.includes('pdf') || title.endsWith('.pdf')) return 'pdf';
  if (raw.includes('word') || raw.includes('document') || title.endsWith('.doc')) return title.endsWith('.docx') ? 'docx' : 'doc';
  if (raw.includes('presentation') || raw.includes('powerpoint') || title.endsWith('.ppt')) return title.endsWith('.pptx') ? 'pptx' : 'ppt';
  if (raw.includes('spreadsheet') || raw.includes('excel') || title.endsWith('.xls')) return title.endsWith('.xlsx') ? 'xlsx' : 'xls';
  if (raw.includes('mpeg') || raw.includes('mp3') || title.endsWith('.mp3')) return 'mp3';
  if (raw.includes('png') || title.endsWith('.png')) return 'png';
  if (raw.includes('jpeg') || raw.includes('jpg') || title.endsWith('.jpg') || title.endsWith('.jpeg')) return 'jpg';
  if (raw.includes('zip') || title.endsWith('.zip')) return 'zip';
  if (title.endsWith('.gpt')) return 'gpt';
  return raw.split('/').pop() || 'file';
}

function getSignedUrl(fileId, source = 'library') {
  return request({ url: `/files/${fileId}/signed-url?source=${encodeURIComponent(source)}` });
}

// PDF 的原生预览菜单要能“发送给朋友/打印”，下载到本地的文件必须带 .pdf 后缀，
// 否则微信无法识别转发类型。仅对 PDF 使用 USER_DATA_PATH 下清理过的文件名，
// 去掉路径分隔符与非法字符；取不到用户目录时退化为原来的临时路径行为。
function pdfDownloadPath(file = {}) {
  const root = wx.env && wx.env.USER_DATA_PATH;
  if (!root) return null;
  const title = file.title || file.name || file.fileName || file.file_name || '';
  const base = String(title).replace(/[\\/:*?"<>|\r\n\t]/g, '_').trim().replace(/\.pdf$/i, '').slice(0, 60) || 'document';
  return `${root.replace(/\/+$/, '')}/${base}.pdf`;
}

function downloadAndOpenDocument(url, type, file = {}) {
  return new Promise((resolve, reject) => {
    // 仅 PDF 开启原生菜单；Office 保持 showMenu:false 的原预览行为。
    const showMenu = type === 'pdf';
    const filePath = showMenu ? pdfDownloadPath(file) : null;
    const downloadOptions = { url };
    if (filePath) downloadOptions.filePath = filePath;
    wx.downloadFile({
      ...downloadOptions,
      success(res) {
        if (res.statusCode !== 200 || (!res.tempFilePath && !filePath)) {
          const error = new Error('文件预览失败');
          error.userMessage = '文件预览失败';
          reject(error);
          return;
        }
        wx.openDocument({
          filePath: res.tempFilePath || filePath,
          fileType: ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx'].includes(type) ? type : undefined,
          showMenu,
          success: resolve,
          fail() {
            const error = new Error('文件打开失败');
            error.userMessage = '文件打开失败';
            reject(error);
          }
        });
      },
      fail(err) {
        const error = new Error(err?.errMsg || '文件预览失败');
        error.userMessage = '文件预览失败，请检查开发者工具是否关闭域名校验';
        reject(error);
      }
    });
  });
}

async function openLibraryFile(file) {
  if (!file || !file.id) {
    const error = new Error('文件信息不完整');
    error.userMessage = '文件信息不完整';
    throw error;
  }

  const type = getFileType(file);

  if (type === 'mp3') {
    const query = [
      `fileId=${encodeURIComponent(file.id)}`,
      `fileSource=${encodeURIComponent(file.fileSource || file.sourceType || 'library')}`,
      `title=${encodeURIComponent(file.title || '')}`,
      `source=${encodeURIComponent(file.sourceTitle || file.courseTitle || file.source || file.sourceText || '资料库')}`,
      `coverUrl=${encodeURIComponent(file.coverUrl || file.cover_url || '')}`
    ].join('&');
    wx.navigateTo({ url: `/pages/audio-player/index?${query}` });
    return;
  }

  const canPreviewImage = ['jpg', 'jpeg', 'png'].includes(type);
  const canPreviewDocument = ['pdf', 'doc', 'docx', 'ppt', 'pptx', 'xls', 'xlsx'].includes(type);
  if (!canPreviewImage && !canPreviewDocument) {
    const error = new Error('请前往web端用电脑下载');
    error.userMessage = '请前往web端用电脑下载';
    throw error;
  }

  const signed = await getSignedUrl(file.id, file.fileSource || file.sourceType || 'library');
  const url = signed.url || signed.signedUrl;

  if (!url) {
    const error = new Error('文件地址获取失败');
    error.userMessage = '文件地址获取失败';
    throw error;
  }

  if (canPreviewImage) {
    wx.previewImage({ urls: [url] });
    return;
  }

  await downloadAndOpenDocument(url, type, file);
}

module.exports = {
  getSignedUrl,
  openLibraryFile
};
