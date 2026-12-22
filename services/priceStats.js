/**
 * services/priceStats.js
 * Расчет финансовой и ценовой статистики для экспонатов на хранении и плана закупок
 */

// Базовые справочные курсы валют для единого сведения баланса
export const CURRENCY_RATES_TO_USD = {
  USD: 1.0,
  EUR: 1.08,
  RUB: 1 / 95,      // ~0.01053
  CNY: 0.14,
  THB: 0.028
};

export const USD_TO_RUB = 95.0;

function parseNumericPrice(val) {
  if (val === null || val === undefined || val === '') return null;
  if (typeof val === 'number') return isNaN(val) ? null : val;
  const cleaned = String(val).replace(/\s+/g, '').replace(',', '.');
  const num = parseFloat(cleaned);
  return isNaN(num) ? null : num;
}

function convertToUsd(amount, currency = 'USD') {
  if (amount === null || isNaN(amount)) return 0;
  const curr = String(currency || 'USD').toUpperCase();
  const rate = CURRENCY_RATES_TO_USD[curr] || 1.0;
  return amount * rate;
}

function convertToRub(amount, currency = 'USD') {
  const usd = convertToUsd(amount, currency);
  return usd * USD_TO_RUB;
}

export function formatMoney(amount, currency = 'USD') {
  if (amount === null || amount === undefined || isNaN(amount)) return '0';
  const rounded = Math.round(amount * 100) / 100;
  const parts = rounded.toLocaleString('ru-RU', {
    minimumFractionDigits: rounded % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2
  });
  const curr = String(currency || '').toUpperCase();
  const symbol = curr === 'RUB' ? '₽' : (curr === 'USD' ? '$' : (curr === 'EUR' ? '€' : (curr === 'CNY' ? '¥' : curr)));
  return `${parts} ${symbol}`.trim();
}

/**
 * Главная функция расчета комплексной статистики
 * @param {Array} toys - Экспонаты музея на хранении
 * @param {Array} wishlistItems - Позиции в вишлисте / закупках
 */
export function calculatePriceStatistics(toys = [], wishlistItems = []) {
  // -------------------------------------------------------------
  // 1. СТАТИСТИКА ПО ЭКСПОНАТАМ НА ХРАНЕНИИ (МУЗЕЙНЫЙ ФОНД)
  // -------------------------------------------------------------
  const totalToys = toys.length;
  let toysWithMarketPrice = 0;
  let toysWithPurchasePrice = 0;

  let storageMarketUsd = 0;
  let storagePurchaseUsd = 0;

  // Разбивка по валютам
  const storageByCurrency = {};

  // Распределение по залам
  const storageByHall = {};

  let maxValuedToy = null;
  let minValuedToy = null;
  let maxMarketUsd = -1;
  let minMarketUsd = Infinity;

    let matchedCount = 0;
    let matchedPurchaseUsd = 0;
    let matchedMarketUsd = 0;

    toys.forEach(t => {
      const mPrice = parseNumericPrice(t.market_price);
      const pPrice = parseNumericPrice(t.purchase_price);
      const curr = String(t.currency || 'USD').toUpperCase();
      const hall = (t.hall || t.room_id || 'Не указан').trim();

      if (!storageByCurrency[curr]) {
        storageByCurrency[curr] = {
          market_sum: 0,
          purchase_sum: 0,
          count: 0
        };
      }
      storageByCurrency[curr].count++;

      if (!storageByHall[hall]) {
        storageByHall[hall] = {
          name: hall,
          market_usd: 0,
          purchase_usd: 0,
          count: 0
        };
      }
      storageByHall[hall].count++;

      const effectiveMarketPrice = (mPrice !== null && mPrice > 0) ? mPrice : (pPrice !== null && pPrice > 0 ? pPrice : null);

      if (effectiveMarketPrice !== null && effectiveMarketPrice > 0) {
        toysWithMarketPrice++;
        const mUsd = convertToUsd(effectiveMarketPrice, curr);
        storageMarketUsd += mUsd;
        storageByCurrency[curr].market_sum += effectiveMarketPrice;
        storageByHall[hall].market_usd += mUsd;

        if (mUsd > maxMarketUsd) {
          maxMarketUsd = mUsd;
          maxValuedToy = {
            id: t.id,
            name: t.name || 'Без названия',
            brand: t.brand || '',
            price: effectiveMarketPrice,
            currency: curr,
            usd_val: mUsd,
            photo: t.photo_thumb || (t.image_path ? `/photos/${t.image_path}` : null)
          };
        }
        if (mUsd < minMarketUsd) {
          minMarketUsd = mUsd;
          minValuedToy = {
            id: t.id,
            name: t.name || 'Без названия',
            brand: t.brand || '',
            price: effectiveMarketPrice,
            currency: curr,
            usd_val: mUsd
          };
        }
      }

      if (pPrice !== null && pPrice > 0) {
        toysWithPurchasePrice++;
        const pUsd = convertToUsd(pPrice, curr);
        storagePurchaseUsd += pUsd;
        storageByCurrency[curr].purchase_sum += pPrice;
        storageByHall[hall].purchase_usd += pUsd;
      }

      // Если у экспоната заполнены обе цены — учитываем в парном ROI
      if (pPrice !== null && pPrice > 0 && effectiveMarketPrice !== null && effectiveMarketPrice > 0) {
        matchedCount++;
        matchedPurchaseUsd += convertToUsd(pPrice, curr);
        matchedMarketUsd += convertToUsd(effectiveMarketPrice, curr);
      }
    });

    const storageMarketRub = storageMarketUsd * USD_TO_RUB;
    const storagePurchaseRub = storagePurchaseUsd * USD_TO_RUB;
    const storageGainUsd = storageMarketUsd - storagePurchaseUsd;
    const storageGainRub = storageGainUsd * USD_TO_RUB;
    
    // ROI по парным сопоставимым позициям (где есть и закупка, и рынок)
    const matchedGainUsd = matchedMarketUsd - matchedPurchaseUsd;
    const matchedRoiPct = matchedPurchaseUsd > 0
      ? Math.round((matchedGainUsd / matchedPurchaseUsd) * 1000) / 10
      : 0;

    // Общий ROI фонда
    const storageRoiPct = matchedPurchaseUsd > 0
      ? matchedRoiPct
      : (storagePurchaseUsd > 0 ? Math.round((storageGainUsd / storagePurchaseUsd) * 1000) / 10 : 0);

    const storageAvgMarketUsd = toysWithMarketPrice > 0 ? storageMarketUsd / toysWithMarketPrice : 0;
    const storageAvgPurchaseUsd = toysWithPurchasePrice > 0 ? storagePurchaseUsd / toysWithPurchasePrice : 0;

    const storageStats = {
      total_count: totalToys,
      market_count: toysWithMarketPrice,
      purchase_count: toysWithPurchasePrice,
      matched_count: matchedCount,
      coverage_market_pct: totalToys > 0 ? Math.round((toysWithMarketPrice / totalToys) * 100) : 0,
      coverage_purchase_pct: totalToys > 0 ? Math.round((toysWithPurchasePrice / totalToys) * 100) : 0,
      
      // В базовой валюте (USD и RUB)
      total_market_usd: Math.round(storageMarketUsd * 100) / 100,
      total_market_rub: Math.round(storageMarketRub),
      total_purchase_usd: Math.round(storagePurchaseUsd * 100) / 100,
      total_purchase_rub: Math.round(storagePurchaseRub),

      gain_usd: Math.round(storageGainUsd * 100) / 100,
      gain_rub: Math.round(storageGainRub),
      roi_pct: storageRoiPct,
      matched_roi_pct: matchedRoiPct,
      matched_gain_usd: Math.round(matchedGainUsd * 100) / 100,

      avg_market_usd: Math.round(storageAvgMarketUsd * 100) / 100,
      avg_market_rub: Math.round(storageAvgMarketUsd * USD_TO_RUB),
      avg_purchase_usd: Math.round(storageAvgPurchaseUsd * 100) / 100,

      formula_explanation: 'Прирост (ROI) = ((Рыночная стоимость − Цена покупки) / Цена покупки) × 100%',

      max_toy: maxValuedToy,
      min_toy: minMarketUsd !== Infinity ? minValuedToy : null,

      by_currency: storageByCurrency,
      by_hall: Object.values(storageByHall).sort((a, b) => b.market_usd - a.market_usd)
    };

  // -------------------------------------------------------------
  // 2. СТАТИСТИКА ПО ЗАКУПКАМ И ВИШЛИСТУ
  // -------------------------------------------------------------
  const totalWishlist = wishlistItems.length;
  let wishlistPricedCount = 0;

  let wlTotalUsd = 0;
  let wlActiveUsd = 0; // searching + negotiating
  let wlSearchingUsd = 0;
  let wlNegotiatingUsd = 0;
  let wlBoughtUsd = 0;
  let wlRejectedUsd = 0;

  let wlHighUsd = 0;
  let wlMediumUsd = 0;
  let wlLowUsd = 0;

  const wlStatusCounts = {
    searching: 0,
    negotiating: 0,
    bought: 0,
    rejected: 0
  };

  const wlByCurrency = {};
  let maxWlItem = null;
  let maxWlUsd = -1;

  wishlistItems.forEach(w => {
    const price = parseNumericPrice(w.price);
    const curr = String(w.currency || 'USD').toUpperCase();
    const status = String(w.status || 'searching').toLowerCase();
    const priority = String(w.priority || 'medium').toLowerCase();

    if (wlStatusCounts[status] !== undefined) {
      wlStatusCounts[status]++;
    }

    if (!wlByCurrency[curr]) {
      wlByCurrency[curr] = {
        total_sum: 0,
        active_sum: 0,
        bought_sum: 0,
        count: 0,
        priced_count: 0
      };
    }
    wlByCurrency[curr].count++;

    if (price !== null && price > 0) {
      wishlistPricedCount++;
      wlByCurrency[curr].priced_count++;
      wlByCurrency[curr].total_sum += price;

      const pUsd = convertToUsd(price, curr);
      wlTotalUsd += pUsd;

      if (status === 'searching') {
        wlSearchingUsd += pUsd;
        wlActiveUsd += pUsd;
        wlByCurrency[curr].active_sum += price;
      } else if (status === 'negotiating') {
        wlNegotiatingUsd += pUsd;
        wlActiveUsd += pUsd;
        wlByCurrency[curr].active_sum += price;
      } else if (status === 'bought') {
        wlBoughtUsd += pUsd;
        wlByCurrency[curr].bought_sum += price;
      } else if (status === 'rejected') {
        wlRejectedUsd += pUsd;
      }

      if (priority === 'high') wlHighUsd += pUsd;
      else if (priority === 'low') wlLowUsd += pUsd;
      else wlMediumUsd += pUsd;

      if (pUsd > maxWlUsd) {
        maxWlUsd = pUsd;
        maxWlItem = {
          id: w.id,
          title: w.title || 'Без названия',
          brand: w.brand || '',
          price,
          currency: curr,
          status,
          priority,
          usd_val: pUsd
        };
      }
    }
  });

  const wlAvgPriceUsd = wishlistPricedCount > 0 ? wlTotalUsd / wishlistPricedCount : 0;
  const wlActiveAvgUsd = (wlStatusCounts.searching + wlStatusCounts.negotiating) > 0
    ? wlActiveUsd / (wlStatusCounts.searching + wlStatusCounts.negotiating)
    : 0;

  const wishlistStats = {
    total_count: totalWishlist,
    priced_count: wishlistPricedCount,
    coverage_pct: totalWishlist > 0 ? Math.round((wishlistPricedCount / totalWishlist) * 100) : 0,

    // Бюджеты
    total_budget_usd: Math.round(wlTotalUsd * 100) / 100,
    total_budget_rub: Math.round(wlTotalUsd * USD_TO_RUB),

    active_budget_usd: Math.round(wlActiveUsd * 100) / 100,
    active_budget_rub: Math.round(wlActiveUsd * USD_TO_RUB),

    searching_usd: Math.round(wlSearchingUsd * 100) / 100,
    searching_rub: Math.round(wlSearchingUsd * USD_TO_RUB),
    searching_count: wlStatusCounts.searching,

    negotiating_usd: Math.round(wlNegotiatingUsd * 100) / 100,
    negotiating_rub: Math.round(wlNegotiatingUsd * USD_TO_RUB),
    negotiating_count: wlStatusCounts.negotiating,

    bought_usd: Math.round(wlBoughtUsd * 100) / 100,
    bought_rub: Math.round(wlBoughtUsd * USD_TO_RUB),
    bought_count: wlStatusCounts.bought,

    rejected_usd: Math.round(wlRejectedUsd * 100) / 100,
    rejected_rub: Math.round(wlRejectedUsd * USD_TO_RUB),
    rejected_count: wlStatusCounts.rejected,

    // По приоритетам
    high_priority_usd: Math.round(wlHighUsd * 100) / 100,
    high_priority_rub: Math.round(wlHighUsd * USD_TO_RUB),

    medium_priority_usd: Math.round(wlMediumUsd * 100) / 100,
    medium_priority_rub: Math.round(wlMediumUsd * USD_TO_RUB),

    low_priority_usd: Math.round(wlLowUsd * 100) / 100,
    low_priority_rub: Math.round(wlLowUsd * USD_TO_RUB),

    // Средний чек
    avg_price_usd: Math.round(wlAvgPriceUsd * 100) / 100,
    avg_price_rub: Math.round(wlAvgPriceUsd * USD_TO_RUB),
    active_avg_usd: Math.round(wlActiveAvgUsd * 100) / 100,

    max_item: maxWlItem,
    by_currency: wlByCurrency
  };

  // -------------------------------------------------------------
  // 3. СРАВНИТЕЛЬНЫЙ БАЛАНС (ХРАНЕНИЕ VS ЗАКУПКИ)
  // -------------------------------------------------------------
  const combinedTotalUsd = storageMarketUsd + wlActiveUsd;
  const combinedTotalRub = combinedTotalUsd * USD_TO_RUB;
  const expansionRatioPct = storageMarketUsd > 0
    ? Math.round((wlActiveUsd / storageMarketUsd) * 1000) / 10
    : 0;

  const comparisonStats = {
    storage_market_usd: Math.round(storageMarketUsd * 100) / 100,
    storage_market_rub: Math.round(storageMarketRub),

    wishlist_active_usd: Math.round(wlActiveUsd * 100) / 100,
    wishlist_active_rub: Math.round(wlActiveUsd * USD_TO_RUB),

    combined_total_usd: Math.round(combinedTotalUsd * 100) / 100,
    combined_total_rub: Math.round(combinedTotalRub),

    expansion_ratio_pct: expansionRatioPct,
    total_managed_units: totalToys + totalWishlist,
    storage_units: totalToys,
    wishlist_units: totalWishlist
  };

  return {
    storage: storageStats,
    wishlist: wishlistStats,
    comparison: comparisonStats,
    meta: {
      generated_at: new Date().toISOString(),
      usd_rub_rate: USD_TO_RUB
    }
  };
}
