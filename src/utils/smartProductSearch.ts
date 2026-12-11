import { Order, Product } from '../types';
import { formatOrderDateBR, normalizeEAN, parseOrderDate } from '../lib/utils';

export interface ProductLastPurchaseSummary {
  dateStr: string;
  quantity: number;
  finalPrice: number;
  discountPercent: number;
}

export interface ProductSearchEntry {
  product: Product;
  idNorm: string;
  idNoZeros: string;
  eanDigits: string;
  eanNoZeros: string;
  descNorm: string;
  catNorm: string;
  mfgNorm: string;
  normText: string;
  compactText: string;
  alphaWords: string[];
}

export interface ParsedSmartQuery {
  rawNorm: string;
  fullCompact: string;
  tokens: Array<{
    raw: string;
    compact: string;
    isNumeric: boolean;
  }>;
}

export function normalizeSearchText(value?: string | number | null): string {
  if (value === undefined || value === null) return '';
  return String(value)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function toCompactAlnum(value: string): string {
  return value.replace(/[^a-z0-9]/g, '');
}

function levenshteinDistanceMax1(a: string, b: string): boolean {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > 1) return false;
  if (a === b) return true;

  if (lenA === lenB) {
    let diffs = 0;
    for (let i = 0; i < lenA; i++) {
      if (a.charCodeAt(i) !== b.charCodeAt(i)) {
        diffs++;
        if (diffs > 1) return false;
      }
    }
    return true;
  }

  // Ensure `shorter` is strictly shorter by 1 char
  const shorter = lenA < lenB ? a : b;
  const longer = lenA < lenB ? b : a;
  let i = 0;
  let j = 0;
  let skipped = false;

  while (i < shorter.length && j < longer.length) {
    if (shorter.charCodeAt(i) === longer.charCodeAt(j)) {
      i++;
      j++;
    } else {
      if (skipped) return false;
      skipped = true;
      j++;
    }
  }
  return true;
}

export function buildLastPurchaseLookup(
  lastOrders: Order[],
  products: Product[]
): Map<string, ProductLastPurchaseSummary> {
  const map = new Map<string, ProductLastPurchaseSummary>();
  if (!lastOrders || lastOrders.length === 0 || !products || products.length === 0) return map;

  const prodById = new Map<string, Product>();
  const prodByEan = new Map<string, Product>();
  const prodByDesc = new Map<string, Product>();

  products.forEach(p => {
    const idClean = String(p.id || '').trim();
    const idNoZero = idClean.replace(/^0+/, '');
    if (idClean) prodById.set(idClean, p);
    if (idNoZero) prodById.set(idNoZero, p);

    if (p.ean) {
      const eanNorm = normalizeEAN(p.ean);
      const eanDigits = String(p.ean).replace(/\D/g, '').replace(/^0+/, '');
      if (eanNorm) prodByEan.set(eanNorm, p);
      if (eanDigits.length >= 6) prodByEan.set(eanDigits, p);
    }

    const descNorm = normalizeSearchText(p.description);
    if (descNorm.length > 5 && !prodByDesc.has(descNorm)) {
      prodByDesc.set(descNorm, p);
    }
  });

  const sortedOrders = [...lastOrders]
    .filter(o => String(o.status || '').toLowerCase() !== 'cancelado')
    .sort((a, b) => {
      const diff = parseOrderDate(b.date) - parseOrderDate(a.date);
      if (diff !== 0) return diff;
      return String(b.id || '').localeCompare(String(a.id || ''));
    });

  for (const order of sortedOrders) {
    const formattedDate = formatOrderDateBR(order.date, false);
    for (const item of order.items || []) {
      if (!item || !(Number(item.quantity) > 0)) continue;
      const iId = String(item.id || '').trim();
      const iIdNoZero = iId.replace(/^0+/, '');
      const iEanNorm = item.ean ? normalizeEAN(item.ean) : '';
      const iEanDigits = String(item.ean || '').replace(/\D/g, '').replace(/^0+/, '');
      const iDescNorm = normalizeSearchText(item.description);

      const matchedProd =
        (iId && prodById.get(iId)) ||
        (iIdNoZero && prodById.get(iIdNoZero)) ||
        (iEanNorm && prodByEan.get(iEanNorm)) ||
        (iEanDigits.length >= 6 && prodByEan.get(iEanDigits)) ||
        (iDescNorm.length > 5 && prodByDesc.get(iDescNorm));

      if (matchedProd && !map.has(matchedProd.id)) {
        const finalPrice = Number(item.finalPrice || 0) || Number(matchedProd.finalPrice || 0);
        const itemSalePrice = Number(item.salePrice || 0);
        let discountPercent = Number(item.discount || 0);
        if (discountPercent <= 0) {
          if (itemSalePrice > finalPrice && itemSalePrice > 0) {
            discountPercent = ((itemSalePrice - finalPrice) / itemSalePrice) * 100;
          } else if (matchedProd.salePrice > finalPrice && matchedProd.salePrice > 0) {
            discountPercent = ((matchedProd.salePrice - finalPrice) / matchedProd.salePrice) * 100;
          }
        }
        map.set(matchedProd.id, {
          dateStr: formattedDate,
          quantity: Number(item.quantity) || 0,
          finalPrice,
          discountPercent: Math.round(Math.max(0, discountPercent) * 100) / 100,
        });
      }
    }
  }

  return map;
}

export function buildProductSearchEntry(
  product: Product,
  isFavorite: boolean = false,
  lastPurchase?: ProductLastPurchaseSummary
): ProductSearchEntry {
  const idNorm = normalizeSearchText(product.id);
  const idNoZeros = idNorm.replace(/^0+/, '');
  const eanRaw = String(product.ean || '').trim();
  const eanDigits = eanRaw.replace(/\D/g, '');
  const eanNoZeros = eanDigits.replace(/^0+/, '');
  const descNorm = normalizeSearchText(product.description);
  const catNorm = normalizeSearchText(product.category);
  const mfgNorm = normalizeSearchText(product.manufacturer);

  const finalPrice = Number(product.finalPrice) || 0;
  const salePrice = Number(product.salePrice) || 0;
  const discount = Number(product.discount) || 0;
  const economy = salePrice > finalPrice && finalPrice > 0 ? salePrice - finalPrice : 0;

  const finalBr = finalPrice.toFixed(2).replace('.', ',');
  const finalEn = finalPrice.toFixed(2);
  const saleBr = salePrice > 0 ? salePrice.toFixed(2).replace('.', ',') : '';
  const saleEn = salePrice > 0 ? salePrice.toFixed(2) : '';
  const econBr = economy > 0.01 ? economy.toFixed(2).replace('.', ',') : '';
  const econEn = economy > 0.01 ? economy.toFixed(2) : '';

  const discRounded = Math.round(discount * 100) / 100;
  const discInt = Math.round(discount);
  const discBr = discRounded > 0 ? discRounded.toString().replace('.', ',') : '';
  const discEn = discRounded > 0 ? discRounded.toString() : '';

  const stockNum = Number(product.stock) || 0;
  const stockKeywords = stockNum > 0
    ? `${stockNum} em estoque disponivel`
    : '0 sem estoque indisponivel zerado';

  const typeKeywords =
    product.type === 'offer'
      ? 'oferta ofertas promocao promo'
      : product.type === 'new'
      ? 'lancamento lancamentos novidade novo'
      : '';

  const discountKeywords =
    discount > 0 && discount < 100
      ? `${discBr}% ${discEn}% ${discInt}% ${discInt}% off ${discBr}% off desconto ${discInt} off promocao oferta`
      : '';

  const economyKeywords = econBr
    ? `poupe ${econBr} ${econEn} economiza economia r$ ${econBr} r$${econBr}`
    : '';

  const expiryKeywords = product.discountExpiryDate
    ? `validade ${product.discountExpiryDate} ${formatOrderDateBR(product.discountExpiryDate, false)}`
    : '';

  const favKeywords = isFavorite ? 'favorito favoritos' : '';

  const lastPurchaseKeywords = lastPurchase
    ? (() => {
        const lpBr = lastPurchase.finalPrice.toFixed(2).replace('.', ',');
        const lpEn = lastPurchase.finalPrice.toFixed(2);
        const lpDisc = Math.round(lastPurchase.discountPercent);
        return `ultima compra ja comprou ${lastPurchase.dateStr} ${lastPurchase.quantity} unidade unidades r$ ${lpBr} r$${lpBr} ${lpEn} ${lpDisc}%`;
      })()
    : '';

  const cxEmbRaw = String(product.cxEmb ?? '').trim();
  const cxEmbNorm = normalizeSearchText(cxEmbRaw);

  const parts = [
    descNorm,
    `id ${idNorm}`,
    idNoZeros && idNoZeros !== idNorm ? idNoZeros : '',
    eanDigits ? `ean ${eanDigits} codigo barras ${eanDigits}` : '',
    eanNoZeros && eanNoZeros !== eanDigits ? eanNoZeros : '',
    mfgNorm ? `marca ${mfgNorm} fabricante ${mfgNorm} industria ${mfgNorm}` : '',
    catNorm ? `categoria ${catNorm} status ${catNorm}` : '',
    cxEmbNorm && cxEmbNorm !== '0' ? `cx emb ${cxEmbNorm} cx ${cxEmbNorm} caixa ${cxEmbNorm} embalagem ${cxEmbNorm}` : '',
    `preco final ${finalBr} ${finalEn} r$ ${finalBr} r$${finalBr} r$ ${finalEn} r$${finalEn}`,
    saleBr ? `de ${saleBr} ${saleEn} r$ ${saleBr} r$${saleBr} r$ ${saleEn} r$${saleEn}` : '',
    economyKeywords,
    discountKeywords,
    `estoque ${stockKeywords}`,
    typeKeywords,
    expiryKeywords,
    favKeywords,
    lastPurchaseKeywords,
  ].filter(Boolean);

  const normText = parts.join(' ');
  const compactText = toCompactAlnum(normText);

  const alphaWordSet = new Set<string>();
  const rawWords = `${descNorm} ${catNorm} ${mfgNorm}`.split(/[^a-z0-9]+/);
  for (const w of rawWords) {
    if (w.length >= 3 && !/^\d+$/.test(w)) {
      alphaWordSet.add(w);
    }
  }

  return {
    product,
    idNorm,
    idNoZeros,
    eanDigits,
    eanNoZeros,
    descNorm,
    catNorm,
    mfgNorm,
    normText,
    compactText,
    alphaWords: Array.from(alphaWordSet),
  };
}

export function parseSmartSearchQuery(rawQuery: string): ParsedSmartQuery {
  const norm = normalizeSearchText(rawQuery)
    // Turn standalone or leading % separators (e.g. "NEOS%FPS70" or "%SOLAR%") into spaces,
    // while keeping "30%" attached to digits intact.
    .replace(/([^\d])%/g, '$1 ')
    .replace(/^%/, ' ')
    .trim();

  const preliminaryTokens = norm.split(/[\s:;|\\]+/).filter(Boolean);
  const rawTokens: string[] = [];

  for (const tok of preliminaryTokens) {
    if (tok.includes('/') && !/^\d{1,2}\/\d{1,2}(?:\/\d{2,4})?$/.test(tok)) {
      rawTokens.push(...tok.split('/').filter(Boolean));
    } else {
      rawTokens.push(tok);
    }
  }

  const tokens = rawTokens.map(tok => ({
    raw: tok,
    compact: toCompactAlnum(tok),
    isNumeric: /^\d+$/.test(tok),
  }));

  return {
    rawNorm: norm,
    fullCompact: toCompactAlnum(norm),
    tokens,
  };
}

export function scoreProductSearch(entry: ProductSearchEntry, query: ParsedSmartQuery): number {
  if (query.tokens.length === 0) return 1;

  let tokenScore = 0;

  for (const token of query.tokens) {
    const t = token.raw;
    const tCompact = token.compact;

    if (entry.normText.includes(t)) {
      tokenScore += 30;
      continue;
    }

    if (tCompact.length >= 2 && entry.compactText.includes(tCompact)) {
      tokenScore += 25;
      continue;
    }

    // For non-numeric tokens, allow:
    // 1) Abbreviation expansion: e.g. user types "controle" or "neostrata" matching product "cont" or "neos"
    // 2) 1-char typo tolerance on words >= 5 chars (e.g. "minezol" -> "minesol")
    if (!token.isNumeric && t.length >= 4) {
      const abbrevMatch = entry.alphaWords.some(w => w.length >= 4 && t.startsWith(w));
      if (abbrevMatch) {
        tokenScore += 12;
        continue;
      }

      if (t.length >= 5) {
        const fuzzyMatch = entry.alphaWords.some(w => w.length >= 4 && levenshteinDistanceMax1(t, w));
        if (fuzzyMatch) {
          tokenScore += 6;
          continue;
        }
      }
    }

    return 0;
  }

  // Bonus ranking signals for ordering best matches first
  let bonus = tokenScore;
  const qNorm = query.rawNorm;
  const qCompact = query.fullCompact;
  const qNoZeros = qCompact.replace(/^0+/, '');

  if (entry.idNorm && (entry.idNorm === qNorm || (qNoZeros && entry.idNoZeros === qNoZeros))) {
    bonus += 1000;
  } else if (entry.eanDigits && qCompact.length >= 4 && (entry.eanDigits === qCompact || (qNoZeros && entry.eanNoZeros === qNoZeros))) {
    bonus += 950;
  } else if (qCompact.length >= 3 && (entry.idNorm.startsWith(qCompact) || entry.eanDigits.startsWith(qCompact))) {
    bonus += 500;
  }

  if (entry.descNorm.startsWith(qNorm)) {
    bonus += 350;
  } else if (entry.descNorm.includes(qNorm)) {
    bonus += 220;
  }

  if (entry.catNorm === qNorm || entry.mfgNorm === qNorm) {
    bonus += 180;
  } else if (entry.catNorm.includes(qNorm) || entry.mfgNorm.includes(qNorm)) {
    bonus += 120;
  }

  return bonus;
}
