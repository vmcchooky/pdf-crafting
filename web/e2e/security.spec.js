// E2E bảo mật S4/S16 — chạy trên static server 8901 (không cần backend):
// mọi hành vi được kiểm tra đều là client-side (validator + loader project).
// Payload project được build runtime từ fixture PDF (không commit base64 nặng).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');

const FIXTURE = path.join(__dirname, 'fixtures', 'sample.pdf');
const PNG_1PX =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function buildProjectPayload(overrides = {}) {
  const data = fs.readFileSync(FIXTURE).toString('base64');
  const payload = {
    app: 'pdfcraft',
    version: 1,
    sources: [{ name: 'sample.pdf', data, fileSize: fs.statSync(FIXTURE).size }],
    pages: [
      { source: 0, pageIndex: 0, title: 'T1', rotation: 0, groupIds: [], stamps: [] },
      { source: 0, pageIndex: 1, title: 'T2', rotation: 0, groupIds: [], stamps: [] },
      { source: 0, pageIndex: 2, title: 'T3', rotation: 0, groupIds: [], stamps: [] },
    ],
    groups: [],
    docMeta: {},
  };
  return { ...payload, ...overrides };
}

function projectFile(payload) {
  return {
    name: 'project.pdfcraft.json',
    mimeType: 'application/json',
    buffer: Buffer.from(typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8'),
  };
}

async function openAppWithSample(page) {
  await page.goto('/web/index.html');
  await page.setInputFiles('#fileInput', FIXTURE);
  await expect(page.locator('.page-card')).toHaveCount(3, { timeout: 30000 });
}

async function loadProject(page, payload) {
  await page.setInputFiles('#projectFileInput', projectFile(payload));
}

test.describe('Security S4/S16 — project hardening', () => {
  test.beforeEach(async ({ page }) => {
    // Mọi confirm (ví dụ "Mở project sẽ thay thế 3 trang...") đều được chấp nhận.
    page.on('dialog', (d) => d.accept());
    await openAppWithSample(page);
  });

  test('S4: group name chứa HTML hiển thị như text, dấu (stamp) từ project render đúng', async ({ page }) => {
    const xssName = '<img src=x onerror="window.__xss=1">';
    const base = buildProjectPayload({
      groups: [{ id: 'g1', name: xssName, color: '#3366ff' }],
    });
    base.pages[0].groupIds = ['g1'];
    base.pages[0].stamps = [{
      id: 'st_1',
      dataUrl: PNG_1PX,
      relX: 0.2, relY: 0.2, relW: 0.3, relH: 0.1,
      opacity: 1, rotation: 0,
    }];
    await loadProject(page, base);

    await expect(page.locator('#toast')).toContainText('Đã khôi phục project', { timeout: 15000 });
    await expect(page.locator('.page-card')).toHaveCount(3);
    // Tên nhóm hiện như text nguyên văn (textContent), không parse HTML.
    const chips = await page.locator('#groupChips .group-chip').allTextContents();
    expect(chips.join('\n')).toContain(xssName);
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();

    // Dấu từ project render trên stage Sign Studio bằng DOM API (S4 sink).
    await page.locator('#btnOpenSignStudio').click();
    await expect(page.locator('.stamp-box-img')).toHaveCount(1, { timeout: 15000 });
    expect(await page.locator('.stamp-box-img').getAttribute('src')).toMatch(/^data:image\/png;base64,/);
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  });

  test('S4: color sai định dạng bị reject, state cũ giữ nguyên', async ({ page }) => {
    await loadProject(page, buildProjectPayload({
      groups: [{ id: 'g1', name: 'Nhóm độc', color: 'red;background:url(javascript:alert(1))' }],
    }));

    await expect(page.locator('#toast')).toContainText('File project không hợp lệ', { timeout: 10000 });
    await expect(page.locator('#toast')).toContainText('#RRGGBB');
    await expect(page.locator('.page-card')).toHaveCount(3);
    expect(await page.evaluate(() => window.__xss)).toBeUndefined();
  });

  test('S16: pageIndex vượt số trang thật bị reject, state cũ giữ nguyên', async ({ page }) => {
    const pages = buildProjectPayload().pages;
    pages[0].pageIndex = 999;
    await loadProject(page, buildProjectPayload({ pages }));

    await expect(page.locator('#toast')).toContainText('Lỗi khi mở project', { timeout: 15000 });
    await expect(page.locator('.page-card')).toHaveCount(3);
  });

  test('S16: JSON lỗi cú pháp bị reject, state cũ giữ nguyên', async ({ page }) => {
    await loadProject(page, '{ "app": "pdfcraft", không phải JSON');

    // Toast chỉ hiển thị 3.5s — timeout rộng hơn để không miss khi máy load.
    await expect(page.locator('#toast')).toContainText('File project không đọc được', { timeout: 10000 });
    await expect(page.locator('.page-card')).toHaveCount(3);
  });

  test('S16: project vượt 512 MB bị chặn trước khi đọc nội dung', async ({ page }) => {
    // Mock File.size trong trang live: loadProjectFile phải chặn theo size
    // TRƯỚC file.text() — payload nhỏ nhưng "size" là 600 MB.
    await page.evaluate(() => {
      Object.defineProperty(File.prototype, 'size', {
        get() { return 600 * 1024 * 1024; },
        configurable: true,
      });
    });
    await loadProject(page, buildProjectPayload());

    await expect(page.locator('#toast')).toContainText('File project quá lớn', { timeout: 10000 });
    await expect(page.locator('#toast')).toContainText('512 MB');
    await expect(page.locator('.page-card')).toHaveCount(3);
  });

  test('S9: upload nhiều file PDF cùng lúc tạo đủ trang', async ({ page }) => {
    await page.setInputFiles('#fileInput', [FIXTURE, FIXTURE, FIXTURE]);
    await expect(page.locator('.page-card')).toHaveCount(9, { timeout: 60000 });
  });
});
