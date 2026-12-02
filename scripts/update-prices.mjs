#!/usr/bin/env node
/**
 * Daily Fukuoka Flight + Hotel Price Updater
 *
 * Fetches TPE -> FUK direct round-trip flights and 4.0+★ Fukuoka city hotels
 * via SerpApi (Google Flights & Google Hotels engines), calculates per-person
 * and solo totals, updates data/prices.json atomically, and appends errors to
 * data/update.log without overwriting existing valid data.
 *
 * Usage:
 *   node scripts/update-prices.mjs                  # Live update (requires SERPAPI_API_KEY)
 *   node scripts/update-prices.mjs --force-hotels   # Force refresh hotel prices
 *   node scripts/update-prices.mjs --validate       # Validate current data/prices.json
 *   node scripts/update-prices.mjs --dry-run        # Simulate pipeline without API calls or writes
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const DATA_FILE = path.join(ROOT_DIR, 'data', 'prices.json');
const LOG_FILE = path.join(ROOT_DIR, 'data', 'update.log');
const CONFIG_FILE = path.join(ROOT_DIR, 'config', 'search-windows.json');

const ARGS = new Set(process.argv.slice(2));
const IS_VALIDATE = ARGS.has('--validate');
const IS_DRY_RUN = ARGS.has('--dry-run');
const FORCE_HOTELS = ARGS.has('--force-hotels') || process.env.FORCE_HOTEL_REFRESH === 'true';
const SERPAPI_ENDPOINT = 'https://serpapi.com/search.json';

function getTaipeiNow() {
  const now = new Date();
  const fmtDate = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Taipei',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
  const fmtTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Taipei',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).format(now);
  return {
    date: fmtDate,
    timestamp: `${fmtDate} ${fmtTime} +08:00`,
  };
}

function appendLog(level, message) {
  const { timestamp } = getTaipeiNow();
  const line = `[${timestamp}] [${level}] ${message}\n`;
  fs.mkdirSync(path.dirname(LOG_FILE), { recursive: true });
  fs.appendFileSync(LOG_FILE, line, 'utf8');
  const stream = level === 'ERROR' ? process.stderr : process.stdout;
  stream.write(line);
}

function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function validatePricesSchema(data) {
  if (!data || typeof data !== 'object') {
    throw new Error('Root JSON must be an object');
  }
  const deals = data.latestDeals || data.deals;
  if (!Array.isArray(deals) || deals.length === 0) {
    throw new Error('latestDeals must be a non-empty array');
  }
  if (!data.baseline || typeof data.baseline.lowestTotal !== 'number') {
    throw new Error('baseline.lowestTotal must be a number');
  }
  if (!Array.isArray(data.history) || data.history.length === 0) {
    throw new Error('history must be a non-empty array');
  }
  for (const deal of deals) {
    if (!deal.departDate || !deal.returnDate) {
      throw new Error(`Deal ${deal.id || '(unknown)'} missing departDate/returnDate`);
    }
    if (!deal.flight || typeof deal.flight.price !== 'number' || deal.flight.price <= 0) {
      throw new Error(`Deal ${deal.id} has invalid flight.price`);
    }
    if (!deal.hotel || typeof deal.hotel.price !== 'number' || deal.hotel.price <= 0) {
      throw new Error(`Deal ${deal.id} has invalid hotel.price`);
    }
    if (typeof deal.perPersonTotal !== 'number' || typeof deal.totalPrice !== 'number') {
      throw new Error(`Deal ${deal.id} missing perPersonTotal/totalPrice`);
    }
  }
  return true;
}

function normalizeTime(raw) {
  if (!raw) return '00:00';
  const match = String(raw).match(/(\d{1,2}:\d{2})/);
  return match ? match[1].padStart(5, '0') : '00:00';
}

function classifyCarrier(airline, lccList) {
  const name = String(airline || '').toLowerCase();
  const isLcc = lccList.some((item) => name.includes(item.toLowerCase()));
  return isLcc ? 'LCC' : 'FSC';
}

async function fetchSerpApi(params, apiKey) {
  const url = new URL(SERPAPI_ENDPOINT);
  for (const [k, v] of Object.entries({ ...params, api_key: apiKey })) {
    if (v !== undefined && v !== null && v !== '') {
      url.searchParams.set(k, String(v));
    }
  }

  const res = await fetch(url, {
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(30000),
  });

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`SerpApi HTTP ${res.status}: ${body.slice(0, 200)}`);
  }

  const json = await res.json();
  if (json.error) {
    throw new Error(`SerpApi error: ${json.error}`);
  }
  if (String(json.search_metadata?.status || '').toLowerCase().includes('error')) {
    throw new Error(`SerpApi search status error: ${json.search_metadata?.status}`);
  }
  return json;
}

async function queryBestFlight(win, config, apiKey) {
  const json = await fetchSerpApi(
    {
      engine: 'google_flights',
      departure_id: config.route.departureId,
      arrival_id: config.route.arrivalId,
      outbound_date: win.departDate,
      return_date: win.returnDate,
      type: 1,
      stops: config.route.nonstopOnly ? 1 : 0,
      bags: 1,
      currency: config.route.currency,
      hl: config.route.hl,
      gl: config.route.gl,
    },
    apiKey
  );

  const candidates = [...(json.best_flights || []), ...(json.other_flights || [])]
    .filter((item) => typeof item.price === 'number' && item.price > 0 && Array.isArray(item.flights) && item.flights.length > 0);

  if (candidates.length === 0) {
    throw new Error(`No nonstop flights found for ${win.departDate} ~ ${win.returnDate}`);
  }

  candidates.sort((a, b) => a.price - b.price);
  const best = candidates[0];
  const leg = best.flights[0];
  const airline = leg.airline || '未知航空';
  const flightNumber = String(leg.flight_number || '').replace(/\s+/g, '');

  return {
    airline,
    carrierType: classifyCarrier(airline, config.lccAirlines || []),
    flightNumber,
    departureTime: normalizeTime(leg.departure_airport?.time),
    arrivalTime: normalizeTime(leg.arrival_airport?.time),
    route: `${config.route.departureId} → ${config.route.arrivalId}`,
    direct: true,
    baggage: '含 1 件託運行李',
    price: Math.round(best.price),
    bookingUrl: json.search_metadata?.google_flights_url || '',
  };
}

async function queryBestHotel(win, config, apiKey) {
  const json = await fetchSerpApi(
    {
      engine: 'google_hotels',
      q: config.hotel.query,
      check_in_date: win.departDate,
      check_out_date: win.returnDate,
      adults: config.route.adults || 2,
      currency: config.route.currency,
      hl: config.route.hl,
      gl: config.route.gl,
      rating: 8, // 4.0★+
      sort_by: 3, // Lowest price
    },
    apiKey
  );

  const properties = (json.properties || [])
    .map((prop) => {
      const totalRate =
        prop.total_rate?.extracted_lowest ??
        (prop.rate_per_night?.extracted_lowest ? prop.rate_per_night.extracted_lowest * win.nights : null);
      const rating = Number(prop.overall_rating || 0);
      return {
        name: prop.name,
        stars: Number(prop.extracted_hotel_class || 3),
        rating,
        roomType: '雙人房',
        dealBadge: prop.deal_description || prop.deal || '',
        nights: win.nights,
        price: totalRate ? Math.round(totalRate) : 0,
        bookingUrl: prop.link || json.search_metadata?.google_hotels_url || '',
      };
    })
    .filter((h) => h.name && h.price > 0 && h.rating >= (config.hotel.minRating || 4.0));

  if (properties.length === 0) {
    throw new Error(`No 4.0★+ hotels found for ${win.departDate} ~ ${win.returnDate}`);
  }

  properties.sort((a, b) => a.price - b.price);
  const best = properties[0];
  return {
    ...best,
    pricePerPerson: Math.round(best.price / 2),
    pricePerNight: Math.round(best.price / win.nights),
  };
}

function shouldReuseCachedHotel(prevDeal, todayDate, intervalDays) {
  if (FORCE_HOTELS || !prevDeal?.hotel?.price || !prevDeal.recordedDate) {
    return false;
  }
  const prevMs = Date.parse(`${prevDeal.recordedDate}T00:00:00Z`);
  const todayMs = Date.parse(`${todayDate}T00:00:00Z`);
  if (Number.isNaN(prevMs) || Number.isNaN(todayMs)) return false;
  const diffDays = Math.floor((todayMs - prevMs) / (1000 * 60 * 60 * 24));
  return diffDays >= 0 && diffDays < intervalDays;
}

async function sendPriceAlertIfTriggered(webhookUrl, bestDeal, threshold, todayDate) {
  if (!webhookUrl || !threshold || bestDeal.perPersonTotal > threshold) return;
  const content = [
    `✈️ 福岡機加酒降價通知（${todayDate}）`,
    `最低組合：${bestDeal.departDate} ~ ${bestDeal.returnDate}（${bestDeal.durationLabel}）`,
    `每人機加酒：NT$${bestDeal.perPersonTotal.toLocaleString('zh-TW')}（低於門檻 NT$${threshold.toLocaleString('zh-TW')}）`,
    `航班：${bestDeal.flight.airline} ${bestDeal.flight.flightNumber}（NT$${bestDeal.flight.price.toLocaleString('zh-TW')}）`,
    `飯店：${bestDeal.hotel.name}（${bestDeal.hotel.stars}★/${bestDeal.hotel.rating} · 雙人房 NT$${bestDeal.hotel.price.toLocaleString('zh-TW')}）`,
    bestDeal.flight.bookingUrl ? `購票：${bestDeal.flight.bookingUrl}` : '',
  ]
    .filter(Boolean)
    .join('\n');

  await fetch(webhookUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ content, text: content }),
    signal: AbortSignal.timeout(10000),
  }).catch((err) => appendLog('WARN', `Webhook alert failed: ${err.message}`));
}

function buildUpdatedDataset(existing, config, fetchedDeals, today) {
  const prevByDateKey = new Map();
  for (const d of existing.latestDeals || existing.deals || []) {
    prevByDateKey.set(`${d.departDate}_${d.returnDate}`, d);
  }

  const baseline = existing.baseline;
  const ranked = [...fetchedDeals]
    .map((item) => {
      const soloTotal = item.flight.price + item.hotel.price;
      const perPersonTotal = Math.round(item.flight.price + item.hotel.price / 2);
      const prev = prevByDateKey.get(`${item.departDate}_${item.returnDate}`);
      const basePerPerson = prev?.baselinePerPerson ?? baseline.lowestPerPerson;
      const baseSolo = prev?.baselinePrice ?? baseline.lowestTotal;
      const prevPerPerson = prev?.perPersonTotal ?? basePerPerson;

      return {
        id: item.id,
        departDate: item.departDate,
        returnDate: item.returnDate,
        month: item.departDate.slice(0, 7),
        days: item.days,
        nights: item.nights,
        durationLabel: `${item.days}天${item.nights}夜`,
        flight: item.flight,
        hotel: {
          ...item.hotel,
          pricePerPerson: Math.round(item.hotel.price / 2),
          pricePerNight: Math.round(item.hotel.price / item.nights),
        },
        perPersonTotal,
        perPersonPerDay: Math.round(perPersonTotal / item.days),
        baselinePerPerson: basePerPerson,
        deltaPerPersonFromBaseline: perPersonTotal - basePerPerson,
        deltaPerPersonFromPrev: perPersonTotal - prevPerPerson,
        totalPrice: soloTotal,
        pricePerDay: Math.round(soloTotal / item.days),
        baselinePrice: baseSolo,
        deltaFromBaseline: soloTotal - baseSolo,
        recordedDate: today.date,
      };
    })
    .sort((a, b) => a.perPersonTotal - b.perPersonTotal)
    .slice(0, config.selection.topCount || 5);

  const lowestPP = ranked[0].perPersonTotal;
  const lowestSolo = Math.min(...ranked.map((d) => d.totalPrice));
  const lowestFlight = Math.min(...ranked.map((d) => d.flight.price));
  const lowestHotel = Math.min(...ranked.map((d) => d.hotel.price));
  const lowestHotelPP = Math.min(...ranked.map((d) => d.hotel.pricePerPerson));
  const avgPP = Math.round(ranked.reduce((s, d) => s + d.perPersonTotal, 0) / ranked.length);
  const avgSolo = Math.round(ranked.reduce((s, d) => s + d.totalPrice, 0) / ranked.length);

  const latestDeals = ranked.map((d, i) => ({
    ...d,
    rank: i + 1,
    diffFromLowestPerPerson: d.perPersonTotal - lowestPP,
    diffFromLowestSolo: d.totalPrice - lowestSolo,
  }));

  const best = latestDeals[0];
  const historyEntry = {
    date: today.date,
    lowestPerPerson: lowestPP,
    averagePerPerson: avgPP,
    lowestTotal: lowestSolo,
    averageTotal: avgSolo,
    lowestFlight,
    lowestHotel,
    lowestHotelPerPerson: lowestHotelPP,
    dealCount: latestDeals.length,
    bestDealSummary: `${best.departDate} ~ ${best.returnDate} (${best.durationLabel}) ${best.flight.airline} ${best.flight.flightNumber} + ${best.hotel.name}`,
  };

  const historyMap = new Map((existing.history || []).map((h) => [h.date, h]));
  historyMap.set(today.date, historyEntry);
  const history = [...historyMap.values()].sort((a, b) => a.date.localeCompare(b.date));

  return {
    meta: {
      ...(existing.meta || {}),
      lastUpdated: today.timestamp,
      targetTopCount: config.selection.topCount || 5,
    },
    last_updated: today.timestamp,
    baseline,
    latestDeals,
    history,
  };
}

async function main() {
  if (IS_VALIDATE) {
    const current = readJsonFile(DATA_FILE);
    validatePricesSchema(current);
    console.log(`OK: ${DATA_FILE} is valid (${current.latestDeals.length} deals, ${current.history.length} history entries).`);
    return;
  }

  const today = getTaipeiNow();
  const existing = readJsonFile(DATA_FILE);
  validatePricesSchema(existing);
  const config = readJsonFile(CONFIG_FILE);

  if (IS_DRY_RUN) {
    const simulated = buildUpdatedDataset(existing, config, existing.latestDeals, today);
    validatePricesSchema(simulated);
    console.log(`DRY-RUN OK (${today.timestamp}): ${simulated.latestDeals.length} deals validated, lowest per-person NT$${simulated.latestDeals[0].perPersonTotal}.`);
    return;
  }

  const apiKey = process.env.SERPAPI_API_KEY;
  if (!apiKey) {
    appendLog('ERROR', 'Missing SERPAPI_API_KEY environment variable. Existing data/prices.json preserved.');
    process.exitCode = 0; // Keep workflow safe without corrupting data
    return;
  }

  const prevByDateKey = new Map();
  for (const d of existing.latestDeals || []) {
    prevByDateKey.set(`${d.departDate}_${d.returnDate}`, d);
  }

  const fetchedDeals = [];
  const errors = [];

  for (const win of config.windows || []) {
    const dateKey = `${win.departDate}_${win.returnDate}`;
    const prevDeal = prevByDateKey.get(dateKey);
    try {
      const flight = await queryBestFlight(win, config, apiKey);
      let hotel;
      if (shouldReuseCachedHotel(prevDeal, today.date, config.hotel.refreshIntervalDays ?? 2)) {
        hotel = prevDeal.hotel;
      } else {
        hotel = await queryBestHotel(win, config, apiKey);
      }

      fetchedDeals.push({
        id: prevDeal?.id || win.id,
        departDate: win.departDate,
        returnDate: win.returnDate,
        days: win.days,
        nights: win.nights,
        flight,
        hotel,
      });
    } catch (err) {
      errors.push(`${win.departDate}~${win.returnDate}: ${err.message}`);
    }
  }

  if (fetchedDeals.length === 0) {
    appendLog('ERROR', `All ${config.windows.length} search windows failed (${errors.join(' | ')}). Existing data/prices.json preserved.`);
    return;
  }

  const updated = buildUpdatedDataset(existing, config, fetchedDeals, today);
  validatePricesSchema(updated);

  const tmpFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmpFile, `${JSON.stringify(updated, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpFile, DATA_FILE);

  const best = updated.latestDeals[0];
  appendLog(
    'INFO',
    `Updated ${updated.latestDeals.length} deals. Lowest per-person: NT$${best.perPersonTotal} (${best.departDate}~${best.returnDate} ${best.flight.airline} ${best.flight.flightNumber} + ${best.hotel.name}).${errors.length ? ` Partial warnings: ${errors.join(' | ')}` : ''}`
  );

  await sendPriceAlertIfTriggered(
    process.env.WEBHOOK_URL,
    best,
    config.selection.alertPerPersonTwd,
    today.date
  );
}

main().catch((err) => {
  appendLog('ERROR', `Unhandled updater error: ${err.message}. Existing data/prices.json preserved.`);
  process.exitCode = 1;
});
