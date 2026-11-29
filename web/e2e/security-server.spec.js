// E2E bảo mật chạy với SERVER GO THẬT (webServer thứ hai, port 8903):
// token phiên S3, Host/Origin middleware, X-Frame-Options/frame-ancestors,
// CSP headers, confirm context-menu S6, graceful shutdown S2.
// Server nhúng bản web đã sync → app ở gốc `/` (không có prefix /web/).
const { test, expect } = require('@playwright/test');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const APP = 'http://127.0.0.1:8903';
const APP_8904 = 'http://127.0.0.1:8904';
const FIXTURE = path.join(__dirname, 'fixtures', 'sample.pdf');
const GO_DIR = path.join(__dirname, '..', '..', 'go');
const SERVER_BIN = path.join(os.tmpdir(), 'pdfcraft-e2e-server' + (process.platform === 'win32' ? '.exe' : ''));

function waitForServer(url, timeoutMs) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const probe = () => {
      const req = http.get(url, (res) => {
        res.resume();
        if (res.statusCode === 200) return resolve();
        retry();
      });
      req.on('error', retry);
    };
    const retry = () => {
      if (Date.now() - started > timeoutMs) return reject(new Error('Server không sẵn sàng: ' + url));
      setTimeout(probe, 500);
    };
    probe();
  });
}

test.describe('SecurityServer S2/S3/S6/S7/S15 — server thật', () => {
  // Build binary MỘT LẦN rồi spawn trực tiếp — KHÔNG dùng `go run` cho test
  // shutdown: trên Linux CI `go run` không exit sau khi binary con đã tắt
  // (bằng chứng CI 29/11: log binary in "Đã tắt. Cảm ơn..." nhưng event exit
  // của go run không firing trong 30s).
  let binReady;
  test.beforeAll(() => {
    const { execSync } = require('child_process');
    binReady = execSync(`go build -o "${SERVER_BIN}" ./cmd/pdfcraft`, { cwd: GO_DIR, stdio: 'pipe' });
  });

  test('S3: token 64-hex được nhúng vào index, không lộ vào asset JS', async ({ page }) => {
    await page.goto(APP + '/');
    const token = await page.evaluate(() =>
      document.querySelector('meta[name="pdfcraft-token"]')?.content || '');
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    const appJs = await page.request.get(APP + '/app.js');
    expect(await appJs.text()).not.toContain(token);
  });

  test('S3: mọi request /api/* đều mang X-PDFCraft-Token', async ({ page }) => {
    const apiRequests = [];
    page.on('request', (req) => {
      if (req.url().includes('/api/')) apiRequests.push(req);
    });
    await page.goto(APP + '/');
    await expect(page.locator('.page-card')).toHaveCount(0); // trang tải xong
    await expect.poll(() => apiRequests.length, { timeout: 10000 }).toBeGreaterThan(0);
    for (const req of apiRequests) {
      expect(req.headers()['x-pdfcraft-token']).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  test('S7: header X-Frame-Options DENY trên response thật, iframe bị từ chối hiển thị', async ({ page }) => {
    const index = await page.request.get(APP + '/');
    expect(index.headers()['x-frame-options']).toBe('DENY');

    // Chromium chặn qua CSP frame-ancestors (ưu tiên cao hơn XFO):
    // console error "violates the following Content Security Policy directive:
    // \"frame-ancestors 'none'\"" + net::ERR_BLOCKED_BY_RESPONSE.
    const consoleMessages = [];
    page.on('console', (msg) => consoleMessages.push(msg.text()));
    const blocked = [];
    page.on('requestfailed', (req) => {
      if (req.url() === APP + '/') blocked.push((req.failure() || {}).errorText);
    });
    await page.route('**/iframe-host.html', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<html><body><iframe src="${APP}/"></iframe></body></html>`,
    }));
    await page.goto(APP + '/iframe-host.html');
    await expect.poll(() =>
      consoleMessages.some((t) => t.includes("frame-ancestors 'none'")), { timeout: 10000 },
    ).toBe(true);
    await expect.poll(() => blocked.some((e) => e === 'net::ERR_BLOCKED_BY_RESPONSE'), { timeout: 10000 }).toBe(true);
  });

  test('S5+S15: core flow upload → export không có console error và không có CSP violation', async ({ page }) => {
    await page.addInitScript(() => {
      window.__cspViolations = [];
      window.addEventListener('securitypolicyviolation', (e) => {
        window.__cspViolations.push(e.violatedDirective + ':' + e.blockedURI);
      });
    });
    const consoleErrors = [];
    page.on('console', (msg) => { if (msg.type() === 'error') consoleErrors.push(msg.text()); });

    await page.goto(APP + '/');
    await page.setInputFiles('#fileInput', FIXTURE);
    await expect(page.locator('.page-card')).toHaveCount(3, { timeout: 30000 });

    const downloadPromise = page.waitForEvent('download', { timeout: 30000 });
    await page.locator('#btnExportPdf').click();
    const download = await downloadPromise;
    expect(await download.suggestedFilename()).toMatch(/\.pdf$/i);

    expect(consoleErrors).toEqual([]);
    expect(await page.evaluate(() => window.__cspViolations)).toEqual([]);
  });

  test('S6: nút context-menu có confirm, POST mang token, UI đổi trạng thái', async ({ page }) => {
    const dialogs = [];
    page.on('dialog', async (d) => {
      dialogs.push(d.message());
      await d.accept();
    });
    let capturedHeaders = null;
    await page.route('**/api/context-menu/install', (route) => {
      capturedHeaders = route.request().headers();
      route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true }) });
    });
    await page.route('**/api/context-menu/uninstall', (route) => {
      capturedHeaders = route.request().headers();
      route.fulfill({ contentType: 'application/json', body: JSON.stringify({ success: true }) });
    });

    await page.goto(APP + '/');
    const before = await page.locator('#txtContextMenu').textContent();
    await page.locator('#btnToggleContextMenu').click();

    expect(dialogs.length).toBe(1);
    expect(await page.evaluate(() => document.querySelector('#txtContextMenu').textContent)).not.toBe(before);
    expect(capturedHeaders['x-pdfcraft-token']).toMatch(/^[0-9a-f]{64}$/);
    await expect(page.locator('#toast.active')).toBeVisible();
  });

  test('S2: nút thoát hiện thông báo và tắt server graceful (instance riêng 8904)', async ({ page }) => {
    test.setTimeout(120000);
    await binReady;
    const { spawn } = require('child_process');
    const child = spawn(SERVER_BIN, ['ui', '--port', '8904', '--no-browser']);
    // Gắn listener exit NGAY SAU spawn: server thoát rất nhanh sau POST
    // (Shutdown xong in "Đã tắt..." rồi return) — nếu gắn muộn (sau poll 202
    // + page.close) event exit đã bắn xong và promise không bao giờ resolve.
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    const serverLog = [];
    child.stdout.on('data', (d) => serverLog.push(d.toString()));
    child.stderr.on('data', (d) => serverLog.push(d.toString()));
    try {
      await waitForServer(APP_8904 + '/', 90000);

      const dialogs = [];
      page.on('dialog', async (d) => {
        dialogs.push(d.message());
        await d.accept();
      });
      await page.goto(APP_8904 + '/');
      // Chặn response để biết status thật của POST shutdown (UI hiện thông
      // báo kể cả khi server từ chối — không được dùng nó làm bằng chứng).
      const shutdownResponses = [];
      page.on('response', (res) => {
        if (res.url().endsWith('/api/shutdown')) shutdownResponses.push(res.status());
      });
      await page.locator('#btnQuitApp').click();

      expect(dialogs.some((m) => m.includes('đóng và thoát'))).toBe(true);
      await expect(page.locator('body')).toContainText('Đã đóng ứng dụng PDF Craft');
      await expect.poll(() => shutdownResponses[0], { timeout: 10000 }).toBe(202);

      // Nhả connection trình duyệt để server.Shutdown không phải đợi
      // keep-alive/in-flight connection.
      await page.close();

      const code = await Promise.race([
        exited,
        new Promise((_, rej) => setTimeout(() => rej(new Error('Server không thoát sau 30s; log server: ' + serverLog.join('').slice(-1500))), 30000)),
      ]);
      expect(code).toBe(0);
    } finally {
      child.kill('SIGTERM');
    }
  });
});
