const { chromium } = require('playwright-core');
const fs = require('fs');
const path = require('path');

function loadConfig() {
  const fileCfg = JSON.parse(
    fs.readFileSync(path.join(__dirname, 'config.json'), 'utf8')
  );
  return {
    from: (process.env.VJ_FROM || fileCfg.from || 'SGN').trim().toUpperCase(),
    to: (process.env.VJ_TO || fileCfg.to || 'VCL').trim().toUpperCase(),
    date: (process.env.VJ_DATE || fileCfg.date || '2027-02-02').trim(),
    adults: 2,
    thresholdPrice:
      parseInt(process.env.VJ_THRESHOLD || fileCfg.thresholdPrice, 10) || 3500000,
    forceNotify: String(process.env.FORCE_NOTIFY || 'false').toLowerCase() === 'true',
    telegramBotToken: (process.env.TELEGRAM_BOT_TOKEN || '').trim(),
    telegramChatId: (process.env.TELEGRAM_CHAT_ID || '').trim(),
  };
}

function findChromeExecutable() {
  if (process.env.CHROME_PATH && fs.existsSync(process.env.CHROME_PATH)) {
    return process.env.CHROME_PATH;
  }
  const candidates = [
    // Ubuntu / GitHub Actions pre-installed Google Chrome
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium-browser',
    '/usr/bin/chromium',
    // Windows
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error('Không tìm thấy trình duyệt Chrome/Chromium trên hệ thống.');
}

function fmtVND(amount) {
  return Number(amount || 0).toLocaleString('vi-VN') + ' VND';
}

function fmtDateVN(isoDate) {
  const [y, m, d] = isoDate.split('-');
  return `${d}/${m}/${y}`;
}

function normalizeFareType(identifier) {
  if (!identifier) return null;
  const low = identifier.toLowerCase();
  if (low.includes('business')) return 'Business';
  if (low.includes('skyboss')) return 'SkyBoss';
  if (low.includes('deluxe')) return 'Deluxe';
  if (low.includes('eco')) return 'Eco';
  return identifier;
}

function parseFlightStream(rawArr, targetDate, adults = 2) {
  const arr = Array.isArray(rawArr)
    ? rawArr
    : rawArr?.data || rawArr?.travelOptions || [];

  const flights = [];
  for (const item of arr) {
    if (item.departureDate !== targetDate) continue;
    const segs = item.flights || [];
    const firstSeg = segs[0] || {};
    const lastSeg = segs[segs.length - 1] || firstSeg;

    const airline = firstSeg.airlineCode?.code || 'VJ';
    const flightNumber = `${airline}${firstSeg.flightNumber || ''}`;
    const departTime = (firstSeg.departure?.localScheduledTime || '').slice(11, 16);
    const arriveTime = (lastSeg.arrival?.localScheduledTime || '').slice(11, 16);

    let cheapestFare = null;
    for (const fo of item.fareOptions || []) {
      const typeName = normalizeFareType(
        fo.fareType?.identifier || fo.fareType?.description
      );
      if (!typeName) continue;

      const avail = typeof fo.availability === 'number' ? fo.availability : 0;
      if (avail < adults) continue;

      const charges = fo.fareCharges || [];
      const faCharge = charges.find((c) => c.chargeType?.code === 'FA');
      const basePrice = faCharge?.currencyAmounts?.[0]?.baseAmount ?? 0;
      if (basePrice <= 0) continue;

      const totalPerPerson = charges.reduce(
        (sum, c) => sum + (c.currencyAmounts?.[0]?.totalAmount ?? 0),
        0
      );

      if (!cheapestFare || basePrice < cheapestFare.basePrice) {
        cheapestFare = {
          fareType: typeName,
          seatsLeft: avail,
          basePrice,
          totalPerPerson,
          totalAllPassengers: totalPerPerson * adults,
        };
      }
    }

    flights.push({
      departureDate: item.departureDate,
      flightNumber,
      departTime,
      arriveTime,
      cheapestFare,
    });
  }

  return flights.sort((a, b) => a.departTime.localeCompare(b.departTime));
}

async function selectAirport(page, code, fieldLabel, inputPlaceholder) {
  const upperCode = code.trim().toUpperCase();

  for (let attempt = 0; attempt < 2; attempt++) {
    const codeLocator = page.getByText(upperCode, { exact: true }).first();
    if (!(await codeLocator.isVisible().catch(() => false))) {
      const btn = page.locator('button', { hasText: fieldLabel }).first();
      if (await btn.isVisible().catch(() => false)) {
        await btn.click();
        await page.waitForTimeout(800);
      }
    }

    const searchInput = page
      .locator(`input[placeholder*="${inputPlaceholder}"]:visible`)
      .first();
    if (await searchInput.isVisible().catch(() => false)) {
      await searchInput.fill(upperCode);
      await page.waitForTimeout(500);
    }

    const target = page.getByText(upperCode, { exact: true }).first();
    if (await target.isVisible().catch(() => false)) {
      await target.click();
      await page.waitForTimeout(700);
      return;
    }
    await page.waitForTimeout(600);
  }

  const target = page.getByText(upperCode, { exact: true }).first();
  await target.waitFor({ state: 'visible', timeout: 10000 });
  await target.click();
  await page.waitForTimeout(700);
}

async function selectCalendarDate(page, targetDateStr) {
  const [yearStr, monthStr, dayStr] = targetDateStr.split('-');
  const targetMonth = parseInt(monthStr, 10);
  const targetDay = parseInt(dayStr, 10);
  const mPad = String(targetMonth).padStart(2, '0');
  const dPad = String(targetDay).padStart(2, '0');

  async function hasCalendarHeader() {
    return page.evaluate(() =>
      Array.from(document.querySelectorAll('*')).some((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        return /Tháng\s+\d{1,2}/.test(t) && /202\d/.test(t) && t.length < 30;
      })
    );
  }

  let calOpen = false;
  for (let w = 0; w < 6; w++) {
    if (await hasCalendarHeader()) { calOpen = true; break; }
    await page.waitForTimeout(300);
  }
  if (!calOpen) {
    for (let attempt = 0; attempt < 3; attempt++) {
      // If a promo modal popped up and made #root inert (while calendar is NOT open), close it with Escape
      const isInert = await page.evaluate(() => Boolean(document.querySelector('[inert]')));
      if (isInert && !(await hasCalendarHeader())) {
        await page.keyboard.press('Escape');
        await page.waitForTimeout(500);
      }
      await page.locator('button', { hasText: 'Ngày đi' }).first().click({ timeout: 8000 }).catch(() => {});
      await page.waitForTimeout(800);
      if (await hasCalendarHeader()) break;
    }
  }

  for (let step = 0; step < 18; step++) {
    const found = await page.evaluate(
      ({ m1, m2, y }) =>
        Array.from(document.querySelectorAll('*')).some((el) => {
          const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
          return (
            (t.includes(`Tháng ${m1}`) || t.includes(`Tháng ${m2}`)) &&
            t.includes(y) &&
            t.length < 30
          );
        }),
      { m1: mPad, m2: String(targetMonth), y: yearStr }
    );
    if (found) break;

    const clickedNext = await page.evaluate(() => {
      const headers = Array.from(document.querySelectorAll('*')).filter((el) => {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) return false;
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        return /Tháng\s+\d{1,2}/.test(t) && /202\d/.test(t) && t.length < 30;
      });
      if (!headers.length) return { ok: false, reason: 'NO_HEADERS' };
      headers.sort(
        (a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x
      );
      let row = headers[0];
      for (let i = 0; i < 4; i++) {
        if (row && row.querySelectorAll('button').length >= 2) break;
        row = row?.parentElement;
      }
      const btns = Array.from(row?.querySelectorAll('button') || []).filter(
        (b) => {
          const r = b.getBoundingClientRect();
          return r.width > 0 && r.height > 0 && !b.disabled;
        }
      );
      if (!btns.length) return { ok: false, reason: 'NO_BTNS:' + (headers[0].innerText || '') };
      btns.sort((a, b) => b.getBoundingClientRect().x - a.getBoundingClientRect().x);
      btns[0].click();
      return { ok: true };
    });

    if (!clickedNext.ok) {
      throw new Error(`Không tìm thấy nút chuyển tháng trên lịch Vietjet (${clickedNext.reason}).`);
    }
    await page.waitForTimeout(450);
  }

  const clickRes = await page.evaluate(
    ({ m1, m2, y, d1, d2 }) => {
      const monthTitle = Array.from(document.querySelectorAll('*')).find((el) => {
        const t = (el.innerText || '').replace(/\s+/g, ' ').trim();
        return (
          (t.includes(`Tháng ${m1}`) || t.includes(`Tháng ${m2}`)) &&
          t.includes(y) &&
          t.length < 30
        );
      });
      if (!monthTitle) return { ok: false, reason: 'NO_MONTH_TITLE' };
      let container = monthTitle.parentElement;
      for (let i = 0; i < 5; i++) {
        if (container && container.querySelectorAll('button').length >= 25) break;
        container = container?.parentElement;
      }
      if (!container) return { ok: false, reason: 'NO_CONTAINER' };
      const dayBtn = Array.from(container.querySelectorAll('button')).find((btn) => {
        if (!btn.offsetParent || btn.disabled) return false;
        const firstLine = (btn.innerText || '').trim().split('\n')[0].trim();
        return firstLine === d1 || firstLine === d2;
      });
      if (!dayBtn) return { ok: false, reason: 'NO_DAY_BTN' };
      dayBtn.click();
      return { ok: true };
    },
    { m1: mPad, m2: String(targetMonth), y: yearStr, d1: dPad, d2: String(targetDay) }
  );

  if (!clickRes.ok) {
    throw new Error(`Không chọn được ngày ${targetDateStr} (${clickRes.reason}).`);
  }
  await page.waitForTimeout(600);
}

async function fetchVietjetFlights(cfg) {
  const executablePath = findChromeExecutable();
  console.log(`Using Chrome: ${executablePath}`);

  const browser = await chromium.launch({
    executablePath,
    headless: true,
    args: [
      '--headless=new',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--window-size=1280,900',
      '--disable-blink-features=AutomationControlled',
    ],
  });

  try {
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      locale: 'vi-VN',
    });

    const page = await context.newPage();

    // Prevent flash-sale/promo image & Smartech notification popups from making #root inert
    await page.route('**/api/v1/img-popup*', (route) => route.abort());
    await page.route('**/*netcoresmartech.com/**', (route) => route.abort());

    let rawStream = null;
    const streamPromise = new Promise((resolve) => {
      page.on('response', async (res) => {
        const url = res.url();
        if (url.includes('vietjet-api.vietjetair.com/bookingv2/api/v1/')) {
          console.log('API:', res.status(), url.split('/').slice(-2).join('/'));
        }
        if (url.includes('travel-option/search-flight-stream') && res.status() === 200) {
          try {
            const text = await res.text();
            rawStream = JSON.parse(text);
            resolve(rawStream);
          } catch {
            // ignore
          }
        }
      });
    });

    await page.goto('https://www.vietjetair.com/vi', {
      waitUntil: 'domcontentloaded',
      timeout: 30000,
    });

    // Helper to dismiss cookie banner whenever it appears (cookie banner makes #root inert!)
    async function dismissCookieIfVisible(timeoutMs = 10000) {
      try {
        const acceptBtn = page
          .locator('button', { hasText: 'Chấp nhận tất cả Cookie' })
          .first();
        await acceptBtn.waitFor({ state: 'visible', timeout: timeoutMs });
        await acceptBtn.click();
        await page.waitForTimeout(500);
      } catch {
        // ignore if no cookie banner
      }
    }

    await dismissCookieIfVisible(10000);

    const fromBtn = page.locator('button', { hasText: 'Điểm khởi hành' }).first();
    await fromBtn.waitFor({ state: 'visible', timeout: 15000 });
    await fromBtn.click();
    await page.waitForTimeout(700);
    await fromBtn.click();
    await page.waitForTimeout(800);

    await selectAirport(page, cfg.from, 'Điểm khởi hành', 'Điểm khởi hành');
    await selectAirport(page, cfg.to, 'Điểm đến', 'Điểm đến');
    await selectCalendarDate(page, cfg.date);

    if (cfg.adults > 1) {
      const addBtn = page.locator('button[aria-label="Thêm hành khách"]').first();
      await addBtn.waitFor({ state: 'visible', timeout: 5000 });
      for (let i = 1; i < cfg.adults; i++) {
        await addBtn.click();
        await page.waitForTimeout(200);
      }
    }

    await page.locator('button', { hasText: 'Tìm chuyến bay' }).first().click();

    await Promise.race([
      streamPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Hết thời gian chờ search-flight-stream (35s).')), 35000)
      ),
    ]);

    return parseFlightStream(rawStream, cfg.date, cfg.adults);
  } finally {
    await browser.close();
  }
}

async function sendTelegramMessage(token, chatId, htmlText) {
  if (!token || !chatId) {
    console.log('[Telegram] Chưa cấu hình TELEGRAM_BOT_TOKEN hoặc TELEGRAM_CHAT_ID — bỏ qua gửi tin nhắn.');
    return;
  }
  const url = `https://api.telegram.org/bot${token}/sendMessage`;
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: htmlText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    }),
  });
  const body = await resp.json().catch(() => ({}));
  if (!resp.ok || !body.ok) {
    throw new Error(`Gửi Telegram thất bại: ${JSON.stringify(body)}`);
  }
  console.log('[Telegram] Đã gửi thông báo thành công!');
}

async function main() {
  const cfg = loadConfig();
  console.log(
    `Kiểm tra VietjetAir: ${cfg.from} -> ${cfg.to} | Ngày ${cfg.date} | ${cfg.adults} người lớn | Ngưỡng < ${fmtVND(cfg.thresholdPrice)}`
  );

  const flights = await fetchVietjetFlights(cfg);
  console.log(`Tìm thấy ${flights.length} chuyến bay trong ngày ${cfg.date}:`);
  for (const fl of flights) {
    const f = fl.cheapestFare;
    console.log(
      `  - ${fl.flightNumber} (${fl.departTime}->${fl.arriveTime}): ${
        f ? `${f.fareType} ${fmtVND(f.basePrice)} (còn ${f.seatsLeft} chỗ, 2ng gồm thuế: ${fmtVND(f.totalAllPassengers)})` : 'Hết chỗ'
      }`
    );
  }

  const matched = flights.filter(
    (fl) => fl.cheapestFare && fl.cheapestFare.basePrice < cfg.thresholdPrice
  );

  if (matched.length > 0) {
    const lines = matched.map((fl) => {
      const f = fl.cheapestFare;
      return (
        `✈️ <b>${fl.flightNumber}</b> (${fl.departTime} → ${fl.arriveTime})\n` +
        `   • Hạng <b>${f.fareType}</b>: <b>${fmtVND(f.basePrice)}</b>/vé (còn ${f.seatsLeft} chỗ)\n` +
        `   • Tổng 2 người gồm thuế phí: <b>${fmtVND(f.totalAllPassengers)}</b>`
      );
    });

    const msg =
      `🎉 <b>CÓ ${matched.length} VÉ RẺ VIETJET ${cfg.from} → ${cfg.to}</b>\n` +
      `📅 Ngày: <b>${fmtDateVN(cfg.date)}</b> | 👥 <b>2 Người lớn</b>\n` +
      `🎯 Thấp hơn ngưỡng: <b>${fmtVND(cfg.thresholdPrice)}</b>\n\n` +
      lines.join('\n\n') +
      `\n\n👉 <a href="https://www.vietjetair.com/vi">Đặt vé ngay trên VietjetAir.com</a>`;

    await sendTelegramMessage(cfg.telegramBotToken, cfg.telegramChatId, msg);
  } else if (cfg.forceNotify) {
    const lines = flights.length
      ? flights.map((fl) => {
          const f = fl.cheapestFare;
          return f
            ? `• <b>${fl.flightNumber}</b> (${fl.departTime}→${fl.arriveTime}): ${f.fareType} <b>${fmtVND(f.basePrice)}</b> (còn ${f.seatsLeft} chỗ)`
            : `• <b>${fl.flightNumber}</b> (${fl.departTime}→${fl.arriveTime}): Hết chỗ`;
        })
      : ['Không có chuyến bay nào trong ngày này.'];

    const msg =
      `ℹ️ <b>Báo cáo kiểm tra Vietjet ${cfg.from} → ${cfg.to}</b>\n` +
      `📅 Ngày: <b>${fmtDateVN(cfg.date)}</b> | 👥 2 Người lớn\n` +
      `🎯 Ngưỡng săn vé: &lt; ${fmtVND(cfg.thresholdPrice)} (chưa có vé rẻ hơn)\n\n` +
      lines.join('\n');

    await sendTelegramMessage(cfg.telegramBotToken, cfg.telegramChatId, msg);
  } else {
    console.log(`Chưa có vé nào thấp hơn ${fmtVND(cfg.thresholdPrice)} — không gửi Telegram.`);
  }
}

main().catch((err) => {
  console.error('[ERROR]', err);
  process.exit(1);
});
