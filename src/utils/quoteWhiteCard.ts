export interface QuoteWordSegment {
  text: string;
  highlight: boolean;
  color?: string;
  fontFamily?: string;
  fontWeight?: number | string;
}

export interface TextRichSpan {
  text: string;
  color?: string;
  fontFamily?: string;
  fontWeight?: number | string;
}

/**
 * Parse text for the modern editorial "Kutip Putih" card.
 * Default color for every word is solid black (`#000000`).
 * Explicit `*...*` markers are still stripped while preserving text cleanly.
 */
export function parseQuoteWhiteWords(
  rawText: string,
  richSpans?: TextRichSpan[]
): QuoteWordSegment[] {
  if (Array.isArray(richSpans) && richSpans.length > 0) {
    const out: QuoteWordSegment[] = [];
    richSpans.forEach((sp) => {
      const spText = String(sp?.text || '');
      if (!spText) return;
      const parts = spText.split(/(\s+)/);
      parts.forEach((p) => {
        if (!p) return;
        out.push({
          text: p,
          highlight: false,
          color: sp.color,
          fontFamily: sp.fontFamily,
          fontWeight: sp.fontWeight,
        });
      });
    });
    if (out.length > 0) return out;
  }

  const cleaned = String(rawText || '').trim();
  if (!cleaned) return [];

  const withoutStars = cleaned.replace(/\*([^*\n]+)\*/g, '$1');
  const words = withoutStars.split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];

  return words.map((word) => ({
    text: word,
    highlight: false,
    color: '#000000',
  }));
}

export interface DrawQuoteWhiteCardOptions {
  ctx: CanvasRenderingContext2D;
  canvasWidth: number;
  canvasHeight: number;
  text: string;
  topLabel?: string;
  richSpans?: TextRichSpan[];
  centerX: number;
  centerY: number;
  scaleMult: number;
}

/**
 * Draw the modern editorial "Kutip Putih" card directly onto a 2D export canvas,
 * matching the live preview 1:1 with solid black (#000000) default text and optional
 * per-span color/font/weight overrides.
 */
export function drawQuoteWhiteCardOnCanvas({
  ctx,
  canvasWidth,
  canvasHeight,
  text,
  topLabel,
  richSpans,
  centerX,
  centerY,
  scaleMult,
}: DrawQuoteWhiteCardOptions): void {
  const tokens = parseQuoteWhiteWords(text, richSpans);
  if (tokens.length === 0) return;

  const s = (canvasWidth / 720) * Math.max(0.35, Math.min(2.5, scaleMult || 1));
  const cleanLabel = String(topLabel || '').trim().toUpperCase();
  const baseFontFamily = "'Plus Jakarta Sans', sans-serif";
  const baseFontWeight = 800;
  const hasExplicitSpans = Array.isArray(richSpans) && richSpans.length > 0;

  ctx.save();

  // Proportional wide white card (~90% of canvas width, scaled safely)
  const cardW = Math.min(
    Math.round(canvasWidth * 0.92),
    Math.max(
      Math.round(canvasWidth * 0.56),
      Math.round(canvasWidth * 0.9 * Math.min(1.02, Math.max(0.65, scaleMult || 1)))
    )
  );
  const padX = Math.round(28 * s);
  const padTop = Math.round(30 * s);
  const padBottom = Math.round(22 * s);
  const maxTextW = Math.max(120, cardW - padX * 2);

  let fontSize = Math.max(14, Math.round(31 * s));

  const fontForTok = (tok: QuoteWordSegment, fSize: number) =>
    `${tok.fontWeight || baseFontWeight} ${fSize}px ${tok.fontFamily || baseFontFamily}`;

  // Build word-level chunks (each chunk holds contiguous sub-segments without whitespace so mixed spans inside one word stay glued)
  type StyledPiece = { text: string; color: string; fontFamily: string; fontWeight: number | string };
  type WordChunk = StyledPiece[];

  const wordChunks: WordChunk[] = [];
  if (hasExplicitSpans) {
    let curWord: WordChunk = [];
    tokens.forEach((tok) => {
      if (/^\s+$/.test(tok.text)) {
        if (curWord.length > 0) {
          wordChunks.push(curWord);
          curWord = [];
        }
      } else if (tok.text) {
        curWord.push({
          text: tok.text,
          color: tok.color || '#000000',
          fontFamily: tok.fontFamily || baseFontFamily,
          fontWeight: tok.fontWeight || baseFontWeight,
        });
      }
    });
    if (curWord.length > 0) wordChunks.push(curWord);
  } else {
    tokens.forEach((tok) => {
      if (!tok.text.trim()) return;
      wordChunks.push([
        {
          text: tok.text,
          color: tok.color || '#000000',
          fontFamily: tok.fontFamily || baseFontFamily,
          fontWeight: tok.fontWeight || baseFontWeight,
        },
      ]);
    });
  }

  const measurePiece = (piece: StyledPiece, fSize: number) => {
    ctx.font = `${piece.fontWeight} ${fSize}px ${piece.fontFamily}`;
    return ctx.measureText(piece.text).width;
  };
  const measureChunk = (chunk: WordChunk, fSize: number) =>
    chunk.reduce((sum, p) => sum + measurePiece(p, fSize), 0);

  const wrapChunks = (fSize: number): WordChunk[][] => {
    ctx.font = `${baseFontWeight} ${fSize}px ${baseFontFamily}`;
    const spW = ctx.measureText(' ').width;
    const lines: WordChunk[][] = [];
    let currentLine: WordChunk[] = [];
    let currentW = 0;

    for (const chunk of wordChunks) {
      const chW = measureChunk(chunk, fSize);
      const nextW = currentLine.length === 0 ? chW : currentW + spW + chW;
      if (nextW <= maxTextW || currentLine.length === 0) {
        currentLine.push(chunk);
        currentW = nextW;
      } else {
        lines.push(currentLine);
        currentLine = [chunk];
        currentW = chW;
      }
    }
    if (currentLine.length > 0) lines.push(currentLine);
    return lines;
  };

  let lines = wrapChunks(fontSize);
  while (lines.length > 3 && fontSize > 13) {
    fontSize = Math.max(13, Math.round(fontSize * 0.9));
    lines = wrapChunks(fontSize);
  }
  if (lines.length > 3) {
    lines = lines.slice(0, 3);
  }

  const lineHeight = Math.round(fontSize * 1.28);
  const cardH = Math.max(Math.round(78 * s), lines.length * lineHeight + padTop + padBottom);
  const badgeRadius = Math.max(14, Math.round(23 * s));
  const labelFontSize = Math.max(11, Math.round(20 * s));
  const labelGap = cleanLabel ? Math.round(labelFontSize * 0.95 + badgeRadius + 8 * s) : 0;

  const cardX = Math.max(12, Math.min(canvasWidth - cardW - 12, centerX - cardW / 2));
  const minCardY = 16 + badgeRadius + (cleanLabel ? labelFontSize + 12 : 0);
  const maxCardY = Math.max(minCardY, canvasHeight - cardH - 16);
  const cardY = Math.max(minCardY, Math.min(maxCardY, centerY - cardH / 2));
  const cardMidX = cardX + cardW / 2;
  const cardRadius = Math.round(20 * s);

  // 1) Optional uppercase white bold top label with dark outline
  if (cleanLabel) {
    const labelY = cardY - badgeRadius - Math.round(14 * s);
    ctx.save();
    ctx.font = `900 ${labelFontSize}px ${baseFontFamily}`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.lineJoin = 'round';
    ctx.lineWidth = Math.max(3, Math.round(5.5 * s));
    ctx.strokeStyle = '#0A192F';
    ctx.shadowColor = 'rgba(0, 0, 0, 0.55)';
    ctx.shadowBlur = Math.round(8 * s);
    ctx.strokeText(cleanLabel, cardMidX, Math.min(cardY - labelGap * 0.35, labelY), cardW);
    ctx.shadowBlur = 0;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillText(cleanLabel, cardMidX, Math.min(cardY - labelGap * 0.35, labelY), cardW);
    ctx.restore();
  }

  // 2) Wide white editorial card with soft drop shadow
  ctx.save();
  ctx.shadowColor = 'rgba(10, 25, 47, 0.28)';
  ctx.shadowBlur = Math.round(24 * s);
  ctx.shadowOffsetY = Math.round(8 * s);
  ctx.fillStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.roundRect(cardX, cardY, cardW, cardH, cardRadius);
  ctx.fill();
  ctx.restore();

  // Subtle card hairline border
  ctx.save();
  ctx.lineWidth = Math.max(1, Math.round(1.5 * s));
  ctx.strokeStyle = 'rgba(226, 232, 240, 0.95)';
  ctx.beginPath();
  ctx.roundRect(cardX, cardY, cardW, cardH, cardRadius);
  ctx.stroke();
  ctx.restore();

  // 3) Overlapping black circular quote badge centered on top border
  ctx.save();
  ctx.shadowColor = 'rgba(10, 25, 47, 0.35)';
  ctx.shadowBlur = Math.round(12 * s);
  ctx.shadowOffsetY = Math.round(4 * s);
  ctx.fillStyle = '#000000';
  ctx.beginPath();
  ctx.arc(cardMidX, cardY, badgeRadius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  ctx.save();
  ctx.lineWidth = Math.max(2, Math.round(3 * s));
  ctx.strokeStyle = '#FFFFFF';
  ctx.beginPath();
  ctx.arc(cardMidX, cardY, badgeRadius, 0, Math.PI * 2);
  ctx.stroke();

  ctx.font = `900 ${Math.round(badgeRadius * 1.95)}px 'Playfair Display', Georgia, serif`;
  ctx.fillStyle = '#FFFFFF';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText('”', cardMidX, cardY + Math.round(badgeRadius * 0.38));
  ctx.restore();

  // 4) Centered bold solid black (#000000) text by default, honoring per-span color/font/weight overrides
  ctx.font = fontForTok({ text: ' ', highlight: false }, fontSize);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  const spaceW = ctx.measureText(' ').width;
  const firstLineY = cardY + padTop + lineHeight / 2;

  lines.forEach((lineChunks, lineIdx) => {
    const chunkWidths = lineChunks.map((ch) => measureChunk(ch, fontSize));
    const totalW =
      chunkWidths.reduce((acc, val) => acc + val, 0) + Math.max(0, lineChunks.length - 1) * spaceW;
    let cursorX = cardMidX - totalW / 2;
    const lineY = firstLineY + lineIdx * lineHeight;

    lineChunks.forEach((chunk, chIdx) => {
      chunk.forEach((piece) => {
        ctx.font = `${piece.fontWeight} ${fontSize}px ${piece.fontFamily}`;
        ctx.fillStyle = piece.color || '#000000';
        ctx.fillText(piece.text, cursorX, lineY);
        cursorX += ctx.measureText(piece.text).width;
      });
      if (chIdx < lineChunks.length - 1) cursorX += spaceW;
    });
  });

  ctx.restore();
}
