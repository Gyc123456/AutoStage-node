import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from '@playwright/test';
import AdmZip from 'adm-zip';
import { addReportPage, reportEntry } from './report-html.mjs';
import { applyReviews, reviewedArchive } from './runner/manual-review.mjs';

test('探索报告按四类展示对应截图，长短说明、不同画幅和缺图按行对齐', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  const zip = new AdmZip();
  const steps = [
    { id: 20, reason: '核对表格、图表和计算结果。'.repeat(12), screenshot: 'case-1-20.png' },
    { id: 23, reason: '重置表格', screenshot: 'case-1-23.png' },
    { id: 24, reason: '读取下一页', error: '页面已关闭', evidenceNote: '本步截图未能采集' }
  ];
  for (const [index, step] of steps.slice(0, 2).entries()) {
    const clip = index === 0 ? { width: 80, height: 30 } : { width: 30, height: 80 };
    zip.addFile('evidence/' + step.screenshot, await page.screenshot({ clip: { x: 0, y: 0, ...clip } }));
  }
  const finding = (kind, title, evidence) => ({ kind, title, evidence, actual: '页面值', expected: '期望值', basis: '核对记录', reproduction: ['打开表格'] });
  const run = { executionMode: 'exploration', exploration: {
    steps, uncovered: [], questions: [], browserErrors: ['运行日志'], browserErrorSteps: [20],
    findings: [finding('observation', '一般观察', [20]), finding('passed', '已核对项', [23]), finding('suspected', '待复核项', [20, 23, 24])]
  } };
  addReportPage(zip, run);
  await page.route('http://report.test/**', route => {
    const file = decodeURIComponent(new URL(route.request().url()).pathname.slice(1));
    const entry = zip.getEntry(file);
    const contentType = file.endsWith('.css') ? 'text/css' : file.endsWith('.png') ? 'image/png' : 'text/html; charset=utf-8';
    return entry ? route.fulfill({ contentType, body: entry.getData() }) : route.fulfill({ status: 404 });
  });
  await page.goto('http://report.test/' + encodeURIComponent(reportEntry));
  assert.deepEqual(await page.locator('.report-group > h2').allTextContents(), ['测试说明', '通过用例', '疑似问题', '异常问题']);
  assert.equal(await page.locator('#overview').getByRole('heading', { name: '一般观察' }).count(), 1);
  assert.equal(await page.locator('#passed img').getAttribute('src'), 'evidence/case-1-23.png');
  assert.deepEqual(await page.locator('#errors .evidence-frame img').evaluateAll(images => images.map(img => img.getAttribute('src'))),
    ['evidence/case-1-23.png', 'evidence/case-1-20.png']);
  assert.match(await page.locator('#errors').textContent(), /异常前最近一次截图/);
  const figures = page.locator('#suspected figure');
  assert.equal(await figures.count(), 3);
  assert.equal(await figures.last().locator('.evidence-missing').textContent(), steps[2].evidenceNote);
  const bounds = () => figures.evaluateAll(items => items.map(figure => {
    const frame = figure.querySelector('.evidence-frame').getBoundingClientRect();
    const text = document.createRange();
    text.selectNodeContents(figure.querySelector('figcaption'));
    return { top: frame.top, bottom: frame.bottom, left: frame.left, lines: text.getClientRects().length };
  }));
  const [left, right, nextRow] = await bounds();
  assert.ok(left.lines > right.lines);
  assert.ok(right.left > left.left && nextRow.top > left.bottom);
  assert.equal(left.top, right.top);
  assert.equal(left.bottom, right.bottom);
  await page.setViewportSize({ width: 360, height: 780 });
  const [first, second] = await bounds();
  assert.equal(first.left, second.left);
  assert.ok(second.top > first.bottom);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 360);
});

test('历史报告重新下载按最终判定分类，保留原始自动报告、证据和人工记录', () => {
  const old = new AdmZip();
  old.addFile('index.html', Buffer.from('原生 Playwright 报告'));
  old.addFile('evidence/case-1-0.png', Buffer.from('原始证据'));
  const raw = { results: [{ title: '用例 <A>', status: 'failed', screenshots: [{ name: '执行后', file: 'case-1-0.png' }] }] };
  const bytes = old.toBuffer();
  const current = reviewedArchive(bytes, raw);
  assert.strictEqual(reviewedArchive(current, raw), current);
  const reviewed = applyReviews(raw, { 0: [{ status: 'passed', reason: '已复核', at: '2026-11-25' }] });
  const zip = new AdmZip(reviewedArchive(bytes, reviewed));
  const automatic = zip.readAsText('comparison.html');
  const final = zip.readAsText(reportEntry);
  assert.match(automatic.split('id="errors">')[1], /用例 &lt;A&gt;/);
  assert.match(final.split('id="passed">')[1].split('<\/section>')[0], /已复核[\s\S]*case-1-0\.png/);
  assert.match(final.split('id="errors">')[1], /本轮没有记录异常问题/);
  assert.equal(zip.readAsText('manual-review.html'), final);
  assert.deepEqual(zip.readFile('index.html'), old.readFile('index.html'));
  assert.deepEqual(zip.readFile('evidence/case-1-0.png'), old.readFile('evidence/case-1-0.png'));
  assert.equal(new AdmZip(bytes).getEntry(reportEntry), null);
});
