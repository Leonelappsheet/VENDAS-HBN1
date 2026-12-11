import Tesseract from 'tesseract.js';
import { extractBarcodeFromToken } from './productMatcher';
import { normalizeCNPJDigits } from './clientMatcher';
import { parseFlexibleNumber } from '../lib/utils';

export interface OcrOrderItem {
  code?: string;
  ean: string;
  supplierCode?: string;
  quantity: number;
  description: string;
  price: number;
  manufacturer?: string;
}

export interface OcrOrderBlock {
  clientName: string;
  tradeName?: string;
  cnpj: string;
  orderNumber?: string;
  headerInfo: {
    fornecedor: string;
    condPgto: string;
    status: string;
    dataEntrega: string;
    cotacao: string;
    observacao?: string;
  };
  items: OcrOrderItem[];
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => resolve(img);
    img.onerror = (err) => reject(err);
    img.src = src;
  });
}

/**
 * Crops outer blank borders, removes red highlight boxes/annotations, and upscales
 * the document so Tesseract OCR reads small ERP table digits cleanly.
 */
export async function preprocessImageForOcr(
  source: string | HTMLCanvasElement
): Promise<HTMLCanvasElement> {
  let srcCanvas: HTMLCanvasElement;

  if (typeof source === 'string') {
    const img = await loadImageElement(source);
    srcCanvas = document.createElement('canvas');
    srcCanvas.width = img.naturalWidth || img.width;
    srcCanvas.height = img.naturalHeight || img.height;
    const ctx = srcCanvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D indisponível');
    ctx.drawImage(img, 0, 0);
  } else {
    srcCanvas = source;
  }

  const w = srcCanvas.width;
  const h = srcCanvas.height;
  const srcCtx = srcCanvas.getContext('2d');
  if (!srcCtx || w === 0 || h === 0) return srcCanvas;

  const imgData = srcCtx.getImageData(0, 0, w, h);
  const data = imgData.data;

  // 1. Strip red/pink markup borders and detect content bounding box
  let minX = w;
  let minY = h;
  let maxX = 0;
  let maxY = 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const idx = (y * w + x) * 4;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];

      // Erase red/crimson annotation rectangles (e.g. red boxes around CNPJ, Cód. Barra, Qtde)
      const isRedAnnotation = r > 80 && (r - g) > 28 && (r - b) > 28;
      if (isRedAnnotation) {
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = 255;
        continue;
      }

      // Convert to luminance
      const lum = Math.round(0.299 * r + 0.587 * g + 0.114 * b);
      // Mild contrast stretch for dark text on white paper
      const contrasted = lum > 235 ? 255 : Math.max(0, Math.min(255, Math.round((lum - 128) * 1.15 + 128)));
      data[idx] = contrasted;
      data[idx + 1] = contrasted;
      data[idx + 2] = contrasted;

      if (contrasted < 210) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  srcCtx.putImageData(imgData, 0, 0);

  // Use detected bounding box with generous padding if valid (>20% smaller than full frame or non-empty)
  let cropX = 0;
  let cropY = 0;
  let cropW = w;
  let cropH = h;
  if (maxX > minX + 40 && maxY > minY + 40) {
    const pad = 16;
    cropX = Math.max(0, minX - pad);
    cropY = Math.max(0, minY - pad);
    cropW = Math.min(w - cropX, maxX - minX + pad * 2);
    cropH = Math.min(h - cropY, maxY - minY + pad * 2);
  }

  // 2. Upscale so small ~9px table fonts reach ~30-36px height for Tesseract
  const targetWidth = Math.min(3800, Math.max(cropW * 3, 2800));
  const scale = cropW < targetWidth ? targetWidth / cropW : 1;
  const outW = Math.round(cropW * scale);
  const outH = Math.round(cropH * scale);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = outW;
  outCanvas.height = outH;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) return srcCanvas;

  outCtx.fillStyle = '#ffffff';
  outCtx.fillRect(0, 0, outW, outH);
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';
  outCtx.drawImage(srcCanvas, cropX, cropY, cropW, cropH, 0, 0, outW, outH);

  return outCanvas;
}

function fixOcrDigits(raw: string): string {
  return raw
    .replace(/[OoQD]/g, '0')
    .replace(/[Il|!]/g, '1')
    .replace(/[Zz]/g, '2')
    .replace(/[Ss]/g, '5')
    .replace(/[Bb]/g, '8');
}

/**
 * Parses a single item line from AM Farma / FastReport / ERP "PEDIDO DE COMPRA" OCR or PDF text.
 * Resilient to noisy OCR tokens in Estoq. / Preço / Total (e.g. `4 24 = VATA 785,04` or `o 12 83,28 999 36` or `6) 3 212,88 638,64`).
 */
export function parseFlexibleAmFarmaOcrLine(rawLine: string): OcrOrderItem | null {
  let line = rawLine
    .replace(/^[\s'":;|•\-—.]+/, '')
    .replace(/^[iIl]\s+(?=\d{4,8}\s+\d{8,14})/, '')
    .replace(/([0-9])\s+([0-9]{2})\s*\.?$/, '$1,$2') // fix OCR space instead of comma in final Total like "999 36" -> "999,36"
    .replace(/\.+$/, '')
    .trim();

  if (!line || line.length < 15) return null;
  if (/^(qtde\s+produtos|itens:|total:|observa|data:|raz[ãa]o|nome\s+fantasia|c[óo]digo\s+c[óo]d)/i.test(line)) {
    return null;
  }

  // Locate EAN (prefer 12-14 digit EAN starting with 789/790/0, or second digit group after Código)
  const leadingMatch = line.match(/^(?:(\d{3,8})\s+)?(\d{8,22})\s+(?:[—\-]+\s+)?(?:(\d{3,10})\s+)?(.+)$/);
  if (!leadingMatch) return null;

  let code = leadingMatch[1] || '';
  const rawBarcodeToken = leadingMatch[2];
  if (!code && rawBarcodeToken.length > 14) {
    const glued = rawBarcodeToken.match(/^(\d{4,8})(\d{13})$/);
    if (glued) code = glued[1];
  }

  const ean = extractBarcodeFromToken(rawBarcodeToken);
  if (!ean || ean.length < 8) return null;

  const supplierCode = leadingMatch[3] || '';
  let rest = leadingMatch[4].trim();

  // Extract manufacturer token if present (e.g. "DANONE/FORMULAS", "DANONE", "UNILEVER", etc.)
  let manufacturer = '';
  const mfrIndexMatch = rest.match(/\s+([A-Z]{3,}[A-Z0-9\.\-&]*\/[A-Z0-9\.\-&\/]+)\s+(.*)$/i);
  let descPart = rest;
  let tailPart = '';

  if (mfrIndexMatch && mfrIndexMatch.index !== undefined) {
    descPart = rest.substring(0, mfrIndexMatch.index).trim();
    manufacturer = mfrIndexMatch[1].trim();
    tailPart = mfrIndexMatch[2].trim();
  } else {
    // Fallback: split right before numeric tail `<Estoq> <Qtde> <Price> <Total>`
    const tailMatch = rest.match(/^(.*?)\s+(-?\d+|[-oO]|6\))\s+(\d{1,5})\s+(?:[=~\-]+\s+)?([^\s]+)\s+(\d[\d\.,]*)\s*$/);
    if (tailMatch) {
      descPart = tailMatch[1].trim();
      tailPart = `${tailMatch[2]} ${tailMatch[3]} ${tailMatch[4]} ${tailMatch[5]}`;
    } else {
      const cleanTailMatch = rest.match(/^(.*?)\s+(-?\d+(?:[.,]\d+)?)\s+(\d+(?:[.,]\d+)?)\s+(\d[\d\.]*,\d{2})\s+(\d[\d\.]*,\d{2})\s*$/);
      if (cleanTailMatch) {
        descPart = cleanTailMatch[1].trim();
        tailPart = `${cleanTailMatch[2]} ${cleanTailMatch[3]} ${cleanTailMatch[4]} ${cleanTailMatch[5]}`;
      }
    }
  }

  if (!tailPart) return null;

  // Clean trailing OCR noise inside tailPart and extract columns right-to-left
  // Tail format expected: <Estoq.> <Qtde> <Preço> <Total>
  const tailTokens = tailPart.replace(/[=]+/g, ' ').trim().split(/\s+/).filter(Boolean);
  if (tailTokens.length < 3) return null;

  let totalVal = 0;
  let priceVal = 0;
  let qtdeVal = 0;

  // Last token is Total (e.g. 785,04 / 999,36 / 708,12 / 638,64)
  const lastToken = tailTokens[tailTokens.length - 1];
  totalVal = parseFlexibleNumber(lastToken);

  // Second-to-last token is Preço (e.g. 32,71 / 83,28 / 59,01 / 212,88 OR OCR noise like "VATA")
  const prevToken = tailTokens[tailTokens.length - 2];
  const parsedPrev = /[0-9]/.test(prevToken) ? parseFlexibleNumber(prevToken) : 0;
  priceVal = parsedPrev;

  // Third-to-last token (or searching backwards from index -3) is Qtde (clean positive integer)!
  // Note: tailTokens[0] is Estoq. (e.g. "4", "0", "-", "o", "6)"), so prefer index length - 3 when length >= 4
  const qtdeCandidateIdx = tailTokens.length >= 4 ? tailTokens.length - 3 : tailTokens.length - 2;
  for (let i = qtdeCandidateIdx; i >= 0; i--) {
    const tok = tailTokens[i];
    if (/^\d{1,5}$/.test(tok)) {
      const n = parseInt(tok, 10);
      if (n > 0) {
        qtdeVal = n;
        break;
      }
    }
    const decMatch = tok.match(/^(\d{1,5})[.,]0+$/);
    if (decMatch) {
      const n = parseInt(decMatch[1], 10);
      if (n > 0) {
        qtdeVal = n;
        break;
      }
    }
  }

  // If price wasn't readable by OCR (e.g. "VATA") but Total & Qtde were, derive unit price
  if ((!priceVal || priceVal <= 0) && totalVal > 0 && qtdeVal > 0) {
    priceVal = Math.round((totalVal / qtdeVal) * 100) / 100;
  }

  if (qtdeVal <= 0) return null;

  // Strip known trailing manufacturer from descPart if manufacturer wasn't separated yet
  if (!manufacturer) {
    const knownMfrs = ['DANONE', 'UNILEVER', 'KIMBERLY-CLARK', 'KIMBERLY', 'KENVUE', 'OMRON', 'JOHNSON'];
    for (const km of knownMfrs) {
      if (descPart.toUpperCase().endsWith(' ' + km)) {
        manufacturer = km;
        descPart = descPart.substring(0, descPart.length - km.length - 1).trim();
        break;
      }
    }
  }

  // Fix common OCR typo in weights like "4006" -> "400G" when inside product name
  const cleanedDesc = descPart
    .replace(/\b(\d{2,4})6\b/g, '$1G')
    .replace(/\s+/g, ' ')
    .trim();

  return {
    code,
    ean,
    supplierCode,
    quantity: qtdeVal,
    description: cleanedDesc || `EAN ${ean}`,
    price: priceVal || 0,
    manufacturer
  };
}

/**
 * Extracts structured order blocks (client CNPJ/name, order metadata, items + quantities)
 * from raw OCR text across supported ERP layouts.
 */
export function parseOcrOrderText(rawText: string): OcrOrderBlock[] {
  const lines = rawText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return [];

  // Multi-client WinThor 210 ("210 - Emitir Pedido de Compra") block splitter
  if (/empresa\s+\d+\s+.+?cnpj/i.test(rawText) || /210\s*[-–]\s*emitir\s+pedido\s+de\s+compra/i.test(rawText)) {
    const blocks: OcrOrderBlock[] = [];
    let currentBlock: OcrOrderBlock | null = null;
    let activeOrderNumber = '';
    let activeDate = '';
    let inFornecedor = false;
    let inFooter = false;

    const winthorProdRegex = /^\s*(?:([A-Za-z0-9\-\.\/]{2,15})\s+)?(\d{8,14})\s+(\d{1,10})\s+(.*?)\s+(-?\d+(?:[.,]\d+)?)(?:\s+-?\d+(?:[.,]\d+)?){2,4}\s+([A-Za-z0-9\/\-]{1,12})\s+([A-Za-z]{1,6})\s+(\d+(?:[.,]\d+)?)\s+([\d\.,]+)\s+([\d\.,]+)\s+([\d\.,]+)\s*$/;

    for (const line of lines) {
      const ordMatch = line.match(/N[úu]mero\s*(?:do\s*)?Pedido\s*[:#]?\s*([0-9A-Za-z\-_]+)/i);
      if (ordMatch) activeOrderNumber = ordMatch[1].trim();
      const dtMatch = line.match(/Data\s*:\s*(\d{2}\/\d{2}\/\d{4})/i);
      if (dtMatch) activeDate = dtMatch[1].trim();

      const empMatch = line.match(/^Empresa\s+(\d+)\s+(.+?)(?:\s+CNPJ:\s*([\d\.\/\-]+))?$/i);
      if (empMatch) {
        inFornecedor = false;
        inFooter = false;
        const lojaNum = empMatch[1].trim();
        const name = empMatch[2].replace(/\bCOMPRA\s+MERC\.?/gi, '').replace(/[\s\.\-–—]+$/, '').replace(/\s+/g, ' ').trim();
        const cnpj = empMatch[3] ? normalizeCNPJDigits(fixOcrDigits(empMatch[3])) : '';
        currentBlock = {
          clientName: name || `Loja ${lojaNum}`,
          tradeName: name || '',
          cnpj,
          orderNumber: activeOrderNumber,
          headerInfo: {
            fornecedor: 'NAZARIA DISTRIBUIDORA',
            condPgto: '',
            status: 'Pendente',
            dataEntrega: activeDate,
            cotacao: activeOrderNumber ? `Pedido #${activeOrderNumber}` : `Loja ${lojaNum}`,
            observacao: ''
          },
          items: []
        };
        blocks.push(currentBlock);
        continue;
      }

      if (/^Fornecedor\b/i.test(line)) { inFornecedor = true; continue; }
      if (/^(?:C[óo]d\.?\s*F[áa]b\.?|Disp\.|GiroMes|Emb\s+Un\s+Pedida)/i.test(line)) { inFornecedor = false; continue; }
      if (/^(?:PesoLiq|PesoBruto|Qtd\.?\s*Itens|Volumes|Cubagem|Observa[çc][õo]es|Assinatura)/i.test(line)) { inFooter = true; continue; }
      if (inFornecedor || inFooter) continue;

      const wm = line.match(winthorProdRegex);
      if (wm && currentBlock) {
        const ean = extractBarcodeFromToken(wm[2]);
        const qty = Math.max(1, Math.round(parseFlexibleNumber(wm[8])));
        const price = parseFlexibleNumber(wm[9]);
        if (ean && !currentBlock.items.some(i => i.ean === ean)) {
          currentBlock.items.push({
            code: wm[3],
            supplierCode: wm[1] || '',
            ean,
            quantity: qty,
            description: wm[4].trim(),
            price
          });
        }
      }
    }

    const validBlocks = blocks.filter(b => b.items.length > 0);
    if (validBlocks.length > 0) return validBlocks;
  }

  let cnpj = '';
  const cnpjLineMatch = rawText.match(/CNPJ\s*[:\.]?\s*([0-9\.\/\-OoIl|]{11,22})/i);
  if (cnpjLineMatch) {
    cnpj = normalizeCNPJDigits(fixOcrDigits(cnpjLineMatch[1]));
  }
  if (!cnpj) {
    const formattedCnpj = rawText.match(/(\d{2}\.\d{3}\.\d{3}\/\d{4}-\d{2})/);
    if (formattedCnpj) cnpj = normalizeCNPJDigits(formattedCnpj[1]);
  }

  let clientName = '';
  const razaoMatch = rawText.match(/Raz[ãa]o\s+Social\s*[:\.]?\s*([^\n\r]+)/i);
  if (razaoMatch) {
    clientName = razaoMatch[1]
      .split(/CNPJ|IE\s*:|Telefone|Nome\s+Fantasia/i)[0]
      .replace(/[\s\-–—]+$/, '')
      .trim();
  }

  let tradeName = '';
  const fantasiaMatch = rawText.match(/Nome\s+Fantasia\s*[:\.]?\s*([^\n\r]+)/i);
  if (fantasiaMatch) {
    tradeName = fantasiaMatch[1]
      .split(/Endere[çc]o|CNPJ|Data|Pedido/i)[0]
      .replace(/[\s\-–—]+$/, '')
      .trim();
  }

  const orderMatch = rawText.match(/(?:N[úu]mero\s*(?:do\s*)?Pedido|Pedido\s*n[º°\.]*|N[º°\.]*\s*Pedido)\s*[:#]?\s*([0-9A-Za-z\-_]+)/i);
  const orderNumber = orderMatch ? orderMatch[1].trim() : '';

  const dateMatch = rawText.match(/(?:Data|Dt\.\s*Emiss[ãa]o(?:\s*Pedido)?)\s*[:\.]?\s*(\d{2}\/\d{2}\/\d{4})/i);
  const dataEntrega = dateMatch ? dateMatch[1].trim() : '';

  const obsMatch = rawText.match(/Observa[çc][ãa]o\s*[:\.]?\s*(?:[—\-]+\s*)?([^\n\r]+)/i);
  const observacao = obsMatch ? obsMatch[1].trim() : '';

  const items: OcrOrderItem[] = [];
  for (const line of lines) {
    const parsed = parseFlexibleAmFarmaOcrLine(line);
    if (parsed && !items.some(i => i.ean === parsed.ean)) {
      items.push(parsed);
    }
  }

  if (items.length === 0) {
    // Secondary fallback: Nazaria / generic EAN + trailing quantity patterns
    for (const line of lines) {
      const genericMatch = line.match(/(\d{8,14})\s+(.+?)\s+(\d{1,5})(?:\s+[\d\.,]+)?\s*$/);
      if (genericMatch) {
        const ean = extractBarcodeFromToken(genericMatch[1]);
        const qty = parseInt(genericMatch[3], 10);
        if (ean && qty > 0 && !items.some(i => i.ean === ean)) {
          items.push({
            ean,
            quantity: qty,
            description: genericMatch[2].trim(),
            price: 0
          });
        }
      }
    }
  }

  if (items.length === 0) return [];

  return [
    {
      clientName: clientName || tradeName || 'Cliente Não Identificado',
      tradeName,
      cnpj,
      orderNumber,
      headerInfo: {
        fornecedor: items[0]?.manufacturer || 'PEDIDO DE COMPRA',
        condPgto: '',
        status: 'Pendente',
        dataEntrega,
        cotacao: orderNumber ? `Pedido nº ${orderNumber}` : 'OCR LOCAL',
        observacao
      },
      items
    }
  ];
}

export async function recognizeOrderWithLocalOcr(
  source: string | HTMLCanvasElement
): Promise<{ orders: OcrOrderBlock[]; rawText: string }> {
  const preprocessedCanvas = await preprocessImageForOcr(source);
  let text = '';
  try {
    const result = await Tesseract.recognize(preprocessedCanvas, 'por');
    text = result?.data?.text || '';
  } catch (porErr) {
    console.warn('[LocalOCR] Falha com idioma por, tentando eng:', porErr);
    const result = await Tesseract.recognize(preprocessedCanvas, 'eng');
    text = result?.data?.text || '';
  }

  const orders = parseOcrOrderText(text);
  return { orders, rawText: text };
}
