import PDFDocument from 'pdfkit';
import type { AuditRunDetail, AuditTrendPoint } from './audit-runs.service';

export type AuditReportFormat = 'executive' | 'technical' | 'compliance';

const MARGIN = 50;

const COLORS = {
  text: '#18181b',
  muted: '#52525b',
  faint: '#a1a1aa',
  border: '#e4e4e7',
  cardBg: '#f4f4f5',
  white: '#ffffff',
  accent: '#4f46e5',
  green: '#16a34a',
  amber: '#d97706',
  red: '#dc2626',
} as const;

function healthColor(score: number | null): string {
  if (score === null) return COLORS.faint;
  if (score >= 80) return COLORS.green;
  if (score >= 60) return COLORS.amber;
  return COLORS.red;
}

function healthLabel(score: number | null): string {
  if (score === null) return 'No data yet';
  if (score >= 80) return 'Healthy';
  if (score >= 60) return 'Needs attention';
  return 'At risk';
}

const SEVERITY_COLOR: Record<string, string> = {
  critical: COLORS.red,
  high: COLORS.red,
  medium: COLORS.amber,
  low: COLORS.faint,
};
function severityColor(s: string | null | undefined): string {
  return s ? (SEVERITY_COLOR[s] ?? COLORS.faint) : COLORS.faint;
}
function severityLabel(s: string | null | undefined): string {
  return s ? s[0].toUpperCase() + s.slice(1) : 'Unrated';
}
const SEVERITY_RANK: Record<string, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};
function severityRank(s: string | null | undefined): number {
  return s ? (SEVERITY_RANK[s] ?? 0) : 0;
}
function isUrgent(s: string | null | undefined): boolean {
  return s === 'critical' || s === 'high';
}

// Owner-confirmed assignment always wins over the AI's starting-point guess -- same "never
// conflate a suggestion with a decision" rule as severity. A real person assigned to a
// contradiction outranks a free-text department, which outranks the suggestion; the
// suggestion is labeled explicitly as such since it was never actually assigned by anyone.
function ownerLabel(
  assignedUserEmail: string | null,
  assignedOwner: string | null,
  suggestedOwner: string | null,
): string | null {
  if (assignedUserEmail)
    return assignedOwner
      ? `${assignedUserEmail} (${assignedOwner})`
      : assignedUserEmail;
  if (assignedOwner) return assignedOwner;
  if (suggestedOwner)
    return `${suggestedOwner} (AI-suggested, not yet assigned)`;
  return null;
}

function scopeDescription(run: AuditRunDetail): string {
  return run.scope === 'all'
    ? 'Entire Knowledge Base'
    : `${run.documentIds.length} selected document(s)`;
}

interface TopRisk {
  label: string;
  severity: string | null;
}

function countCriticalFindings(run: AuditRunDetail): number {
  const fromContradictions = run.contradictions.filter((c) =>
    isUrgent(c.severity ?? c.suggestedSeverity),
  ).length;
  const fromGaps = run.gaps.filter((g) => isUrgent(g.severity)).length;
  return fromContradictions + fromGaps;
}

function buildTopRisks(run: AuditRunDetail, limit = 10): TopRisk[] {
  const fromContradictions: TopRisk[] = run.contradictions.map((c) => ({
    label:
      c.issueTitle ??
      (c.concept?.name ? `${c.concept.name} Conflict` : 'Unnamed Conflict'),
    severity: c.severity ?? c.suggestedSeverity,
  }));
  const fromGaps: TopRisk[] = run.gaps.map((g) => ({
    label:
      g.occurrenceCount > 1
        ? `${g.findingTitle} (asked ${g.occurrenceCount}×)`
        : g.findingTitle,
    severity: g.severity,
  }));
  // No severity rating exists for outdated documents (unlike contradictions/gaps, this
  // heuristic never asks an LLM to judge anything -- see audit-runs.service.ts) -- left
  // unrated (null) rather than inventing a scale, which sorts them after every rated risk.
  const fromOutdated: TopRisk[] = run.outdatedDocuments.map((d) => ({
    label: `"${d.title}" has not been reviewed in ${d.daysSinceEffective} days`,
    severity: null,
  }));
  return [...fromContradictions, ...fromGaps, ...fromOutdated]
    .sort((a, b) => severityRank(b.severity) - severityRank(a.severity))
    .slice(0, limit);
}

/**
 * Truncates to fit maxWidth in the doc's currently-set font/size, appending an ellipsis --
 * measured directly via widthOfString rather than relying on pdfkit's built-in `ellipsis`
 * option, which (at least combined with `lineBreak: false`) was observed to wrap onto a second
 * line instead of truncating, overflowing the fixed-height table row it was drawn into.
 */
function fitToWidth(
  doc: PDFKit.PDFDocument,
  text: string,
  maxWidth: number,
): string {
  if (doc.widthOfString(text) <= maxWidth) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = `${text.slice(0, mid)}…`;
    if (doc.widthOfString(candidate) <= maxWidth) low = mid;
    else high = mid - 1;
  }
  return `${text.slice(0, low)}…`;
}

/**
 * Standard PDF fonts (Helvetica et al.) only cover WinAnsi/Latin-1 -- Unicode arrows (↓ ↑ →)
 * render as garbled glyph-not-found boxes. Drawing a small filled triangle (or a flat dash for
 * "unchanged") sidesteps font coverage entirely. Returns the arrow's width so the caller can
 * advance its cursor.
 */
function drawTrendArrow(
  doc: PDFKit.PDFDocument,
  x: number,
  centerY: number,
  direction: 'down' | 'up' | 'flat',
  color: string,
): number {
  const size = 8;
  doc.fillColor(color);
  if (direction === 'down') {
    doc
      .polygon(
        [x, centerY - size / 2],
        [x + size, centerY - size / 2],
        [x + size / 2, centerY + size / 2],
      )
      .fill();
  } else if (direction === 'up') {
    doc
      .polygon(
        [x, centerY + size / 2],
        [x + size, centerY + size / 2],
        [x + size / 2, centerY - size / 2],
      )
      .fill();
  } else {
    doc.rect(x, centerY - 1, size, 2).fill();
  }
  return size;
}

function formatShortDate(d: Date): string {
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

/** Draws the shared masthead: brand mark, report title, and audit/date metadata line. */
function drawBrandHeader(
  doc: PDFKit.PDFDocument,
  run: AuditRunDetail,
  organizationName: string | undefined,
  contentWidth: number,
): void {
  doc
    .fillColor(COLORS.accent)
    .font('Helvetica-Bold')
    .fontSize(9)
    .text('SYNTHEA SCHOLAR', MARGIN, MARGIN, { characterSpacing: 1.2 });
  doc
    .fillColor(COLORS.text)
    .font('Helvetica-Bold')
    .fontSize(20)
    .text('Knowledge Audit Report', MARGIN, doc.y + 2, { width: contentWidth });
  const metaParts = [
    organizationName,
    `Audit #${run.number}`,
    `Generated ${run.createdAt.toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' })}`,
  ].filter(Boolean);
  doc
    .fillColor(COLORS.muted)
    .font('Helvetica')
    .fontSize(9)
    .text(metaParts.join('   ·   '), MARGIN, doc.y + 4, {
      width: contentWidth,
    });

  const ruleY = doc.y + 12;
  doc
    .moveTo(MARGIN, ruleY)
    .lineTo(MARGIN + contentWidth, ruleY)
    .strokeColor(COLORS.border)
    .lineWidth(1)
    .stroke();
  doc.y = ruleY + 16;
  doc.x = MARGIN;
}

function drawComplianceMeta(
  doc: PDFKit.PDFDocument,
  run: AuditRunDetail,
  organizationName: string | undefined,
  contentWidth: number,
): void {
  const boxY = doc.y;
  const lines = [
    organizationName ? `Organization: ${organizationName}` : undefined,
    `Audit run: #${run.number} (${run.id})`,
    `Scope: ${scopeDescription(run)}`,
    `Run by: ${run.createdByEmail ?? 'unknown'}`,
    `Generated: ${run.createdAt.toLocaleString()}`,
  ].filter((l): l is string => Boolean(l));

  doc
    .roundedRect(MARGIN, boxY, contentWidth, 14 + lines.length * 13, 4)
    .fillColor(COLORS.cardBg)
    .fill();
  doc.fillColor(COLORS.muted).font('Helvetica').fontSize(9);
  lines.forEach((line, i) => {
    doc.text(line, MARGIN + 12, boxY + 8 + i * 13, {
      width: contentWidth - 24,
    });
  });
  doc.y = boxY + 14 + lines.length * 13 + 16;
  doc.x = MARGIN;
}

/** The hero element: one big colored percentage, minimal supporting text. */
function drawHeroScore(
  doc: PDFKit.PDFDocument,
  run: AuditRunDetail,
  contentWidth: number,
): void {
  const score = run.healthScore;
  const color = healthColor(score);
  const boxY = doc.y;
  const boxHeight = 108;

  doc
    .roundedRect(MARGIN, boxY, contentWidth, boxHeight, 8)
    .fillColor(COLORS.cardBg)
    .fill();
  doc
    .fillColor(COLORS.muted)
    .font('Helvetica-Bold')
    .fontSize(10)
    .text('KNOWLEDGE HEALTH SCORE', MARGIN, boxY + 18, {
      width: contentWidth,
      align: 'center',
      characterSpacing: 1,
    });
  doc
    .fillColor(color)
    .font('Helvetica-Bold')
    .fontSize(50)
    .text(score !== null ? `${score}%` : '—', MARGIN, boxY + 34, {
      width: contentWidth,
      align: 'center',
    });
  doc
    .fillColor(color)
    .font('Helvetica-Bold')
    .fontSize(11)
    .text(healthLabel(score), MARGIN, boxY + 88, {
      width: contentWidth,
      align: 'center',
    });

  doc.y = boxY + boxHeight + 20;
  doc.x = MARGIN;
}

/** "How did you get 57%?" -- the weighted factors behind the headline score, so it's defensible in a client meeting rather than an unexplained number. Skipped entirely on runs from before this field existed (nothing to show, not a zero). */
function drawHealthScoreBreakdown(
  doc: PDFKit.PDFDocument,
  breakdown: AuditRunDetail['healthScoreBreakdown'],
  contentWidth: number,
): void {
  if (breakdown.length === 0) return;

  doc
    .fillColor(COLORS.muted)
    .font('Helvetica-Bold')
    .fontSize(9)
    .text('HOW THIS SCORE WAS CALCULATED', MARGIN, doc.y, {
      characterSpacing: 0.75,
    });
  doc.y += 16;
  doc.x = MARGIN;

  const labelWidth = contentWidth * 0.6;
  const penaltyWidth = contentWidth - labelWidth;
  const rowHeight = 18;

  for (const factor of breakdown) {
    doc.x = MARGIN;
    doc
      .fillColor(COLORS.text)
      .font('Helvetica')
      .fontSize(9)
      .text(
        `${factor.label} (${factor.numerator}/${factor.denominator})`,
        MARGIN,
        doc.y,
        { width: labelWidth, lineBreak: false },
      );
    const penalty = factor.penaltyPoints.toFixed(1);
    doc
      .fillColor(factor.penaltyPoints > 0 ? COLORS.red : COLORS.muted)
      .font('Helvetica-Bold')
      .fontSize(9)
      .text(`-${penalty} pts`, MARGIN + labelWidth, doc.y, {
        width: penaltyWidth,
        align: 'right',
      });
    doc.y += rowHeight;
  }

  doc
    .moveTo(MARGIN, doc.y)
    .lineTo(MARGIN + contentWidth, doc.y)
    .strokeColor(COLORS.border)
    .lineWidth(1)
    .stroke();
  doc.y += 6;
  doc.x = MARGIN;
  const totalPenalty = breakdown.reduce((sum, f) => sum + f.penaltyPoints, 0);
  doc
    .fillColor(COLORS.text)
    .font('Helvetica-Bold')
    .fontSize(9)
    .text('Final Score', MARGIN, doc.y, {
      width: labelWidth,
      lineBreak: false,
    });
  doc.text(
    `${Math.max(0, Math.min(100, Math.round(100 - totalPenalty)))}%`,
    MARGIN + labelWidth,
    doc.y,
    { width: penaltyWidth, align: 'right' },
  );
  doc.y += rowHeight + 12;
  doc.x = MARGIN;
}

/** Four KPI stat cards in a single row -- big numbers, one-line labels, no prose. */
function drawKpiCards(
  doc: PDFKit.PDFDocument,
  run: AuditRunDetail,
  criticalFindings: number,
  contentWidth: number,
): void {
  const cards = [
    {
      label: 'Documents Audited',
      value: run.documentCount,
      color: COLORS.text,
    },
    {
      label: 'Critical Findings',
      value: criticalFindings,
      color: criticalFindings > 0 ? COLORS.red : COLORS.text,
    },
    {
      label: 'Knowledge Gaps',
      value: run.gapCount,
      color: run.gapCount > 0 ? COLORS.amber : COLORS.text,
    },
    {
      label: 'Contradictions',
      value: run.contradictionCount,
      color: run.contradictionCount > 0 ? COLORS.red : COLORS.text,
    },
    {
      label: 'Outdated Documents',
      value: run.outdatedCount,
      color: run.outdatedCount > 0 ? COLORS.amber : COLORS.text,
    },
  ];
  const gap = 12;
  const cardWidth = (contentWidth - gap * (cards.length - 1)) / cards.length;
  const cardHeight = 72;
  const rowY = doc.y;

  cards.forEach((card, i) => {
    const x = MARGIN + i * (cardWidth + gap);
    doc
      .roundedRect(x, rowY, cardWidth, cardHeight, 6)
      .fillColor(COLORS.cardBg)
      .fill();
    doc
      .fillColor(card.color)
      .font('Helvetica-Bold')
      .fontSize(24)
      .text(String(card.value), x + 12, rowY + 14, { width: cardWidth - 24 });
    doc
      .fillColor(COLORS.muted)
      .font('Helvetica')
      .fontSize(8.5)
      .text(card.label, x + 12, rowY + 48, { width: cardWidth - 24 });
  });

  doc.y = rowY + cardHeight + 24;
  doc.x = MARGIN;
}

/**
 * The "killer feature": Knowledge Health as a hand-drawn line chart, plus Contradictions as a
 * row of big numbers linked by colored trend arrows -- turns a one-off audit snapshot into a
 * continuous-improvement view. Skipped entirely once there isn't at least 2 audits of history.
 */
function drawTrend(
  doc: PDFKit.PDFDocument,
  trend: AuditTrendPoint[],
  contentWidth: number,
): void {
  // Contradiction counts are always real numbers, but healthScore predates this feature on
  // older runs -- chart only the points that actually have a score rather than plotting a
  // missing value as a fake 0%, which would read as "this audit scored zero."
  const healthPoints = trend.filter((t) => t.healthScore !== null);
  if (trend.length < 2 && healthPoints.length < 2) return;

  doc
    .fillColor(COLORS.text)
    .font('Helvetica-Bold')
    .fontSize(13)
    .text('Trend Analysis', MARGIN, doc.y, { width: contentWidth });
  doc
    .fillColor(COLORS.muted)
    .font('Helvetica')
    .fontSize(9)
    .text(
      'How your knowledge base has changed across recent audits.',
      MARGIN,
      doc.y + 2,
      { width: contentWidth },
    );
  doc.y += 14;
  doc.x = MARGIN;

  if (healthPoints.length >= 2) {
    const chartTop = doc.y;
    const chartHeight = 80;
    const scores = healthPoints.map((t) => t.healthScore as number);
    const minScore = Math.min(...scores, 0);
    const maxScore = Math.max(...scores, 100);
    const span = maxScore - minScore || 1;
    const points = healthPoints.map((t, i) => {
      const x = MARGIN + (contentWidth / (healthPoints.length - 1)) * i;
      const ratio = ((t.healthScore as number) - minScore) / span;
      const y = chartTop + chartHeight - ratio * chartHeight;
      return { x, y, t };
    });

    doc
      .moveTo(MARGIN, chartTop + chartHeight)
      .lineTo(MARGIN + contentWidth, chartTop + chartHeight)
      .strokeColor(COLORS.border)
      .lineWidth(1)
      .stroke();

    doc.moveTo(points[0].x, points[0].y);
    for (const p of points.slice(1)) doc.lineTo(p.x, p.y);
    doc.strokeColor(COLORS.accent).lineWidth(2).stroke();

    for (const p of points) {
      doc.circle(p.x, p.y, 3).fillColor(COLORS.accent).fill();
      doc
        .fillColor(COLORS.text)
        .font('Helvetica-Bold')
        .fontSize(8.5)
        .text(`${p.t.healthScore}%`, p.x - 22, Math.max(MARGIN, p.y - 16), {
          width: 44,
          align: 'center',
        });
      doc
        .fillColor(COLORS.faint)
        .font('Helvetica')
        .fontSize(7.5)
        .text(
          formatShortDate(p.t.createdAt),
          p.x - 22,
          chartTop + chartHeight + 8,
          { width: 44, align: 'center' },
        );
    }

    doc.y = chartTop + chartHeight + 30;
    doc.x = MARGIN;
  }

  if (trend.length < 2) return;

  doc
    .fillColor(COLORS.muted)
    .font('Helvetica-Bold')
    .fontSize(9)
    .text('CONTRADICTIONS OVER TIME', MARGIN, doc.y, {
      characterSpacing: 0.75,
    });
  doc.y += 18;
  doc.x = MARGIN;

  const rowY = doc.y;
  const arrowCenterY = rowY + 10;
  let cursorX = MARGIN;
  doc.font('Helvetica-Bold').fontSize(20);
  const counts = trend.map((t) => t.contradictionCount);
  counts.forEach((count, i) => {
    const text = String(count);
    doc
      .font('Helvetica-Bold')
      .fontSize(20)
      .fillColor(COLORS.text)
      .text(text, cursorX, rowY, { continued: false, lineBreak: false });
    cursorX += doc.widthOfString(text) + 10;
    if (i < counts.length - 1) {
      const next = counts[i + 1];
      const improving = next < count;
      const worsening = next > count;
      const direction = improving ? 'down' : worsening ? 'up' : 'flat';
      const arrowColor = improving
        ? COLORS.green
        : worsening
          ? COLORS.red
          : COLORS.faint;
      const arrowWidth = drawTrendArrow(
        doc,
        cursorX,
        arrowCenterY,
        direction,
        arrowColor,
      );
      cursorX += arrowWidth + 14;
    }
  });

  doc.y = rowY + 30;
  doc.x = MARGIN;
}

/** Page 2: a plain, scannable Risk / Severity table -- the triage worklist. */
function drawTopRisksTable(
  doc: PDFKit.PDFDocument,
  risks: TopRisk[],
  contentWidth: number,
): void {
  doc
    .fillColor(COLORS.text)
    .font('Helvetica-Bold')
    .fontSize(18)
    .text('Top Risks', MARGIN, MARGIN, { width: contentWidth });
  doc
    .fillColor(COLORS.muted)
    .font('Helvetica')
    .fontSize(10)
    .text(
      'Highest-severity contradictions and knowledge gaps from this audit, ranked for triage.',
      MARGIN,
      doc.y + 4,
      { width: contentWidth },
    );

  const riskColWidth = contentWidth * 0.78;
  const severityColWidth = contentWidth - riskColWidth;
  const rowHeight = 28;
  let y = doc.y + 20;

  doc.rect(MARGIN, y, contentWidth, rowHeight).fillColor(COLORS.text).fill();
  doc.fillColor(COLORS.white).font('Helvetica-Bold').fontSize(9);
  doc.text('RISK', MARGIN + 12, y + 10, {
    width: riskColWidth - 12,
    characterSpacing: 0.5,
  });
  doc.text('SEVERITY', MARGIN + riskColWidth, y + 10, {
    width: severityColWidth - 12,
    align: 'right',
    characterSpacing: 0.5,
  });
  y += rowHeight;

  doc.font('Helvetica').fontSize(10);
  risks.forEach((risk, i) => {
    if (i % 2 === 1)
      doc
        .rect(MARGIN, y, contentWidth, rowHeight)
        .fillColor(COLORS.cardBg)
        .fill();
    doc.font('Helvetica').fontSize(10);
    const fitted = fitToWidth(doc, risk.label, riskColWidth - 24);
    doc.fillColor(COLORS.text).text(fitted, MARGIN + 12, y + 9, {
      width: riskColWidth - 24,
      lineBreak: false,
    });
    doc
      .fillColor(severityColor(risk.severity))
      .font('Helvetica-Bold')
      .fontSize(10)
      .text(severityLabel(risk.severity), MARGIN + riskColWidth, y + 9, {
        width: severityColWidth - 12,
        align: 'right',
      });
    y += rowHeight;
  });

  doc
    .moveTo(MARGIN, y)
    .lineTo(MARGIN + contentWidth, y)
    .strokeColor(COLORS.border)
    .lineWidth(1)
    .stroke();
  doc.y = y + 16;
  doc.x = MARGIN;
}

/** Page 3+: the full technical dump -- every contradiction and gap, in detail. */
function drawDetailedFindings(
  doc: PDFKit.PDFDocument,
  run: AuditRunDetail,
  contentWidth: number,
): void {
  doc
    .fillColor(COLORS.text)
    .font('Helvetica-Bold')
    .fontSize(18)
    .text('Detailed Findings', MARGIN, MARGIN, { width: contentWidth });
  doc.y += 20;
  doc.x = MARGIN;

  doc
    .fillColor(COLORS.text)
    .font('Helvetica-Bold')
    .fontSize(13)
    .text(`Contradictions (${run.contradictions.length})`, MARGIN, doc.y, {
      width: contentWidth,
    });
  doc.y += 18;
  doc.x = MARGIN;

  if (run.contradictions.length === 0) {
    doc
      .fillColor(COLORS.muted)
      .font('Helvetica')
      .fontSize(10)
      .text('None found in this audit.', MARGIN, doc.y, {
        width: contentWidth,
      });
    doc.y += 16;
  }
  for (const c of run.contradictions) {
    const sev = c.severity ?? c.suggestedSeverity;
    doc.x = MARGIN;
    doc
      .fillColor(COLORS.text)
      .font('Helvetica-Bold')
      .fontSize(11)
      .text(
        c.issueTitle ?? c.concept?.name ?? 'Unknown concept',
        MARGIN,
        doc.y,
        { continued: true, width: contentWidth },
      );
    doc
      .fillColor(severityColor(sev))
      .font('Helvetica-Bold')
      .fontSize(9)
      .text(`   ${severityLabel(sev)}`, { continued: false });
    doc.x = MARGIN;
    doc.fillColor(COLORS.muted).font('Helvetica').fontSize(9);
    doc.text(
      `Document A (${c.claimA?.documentTitle ?? 'unknown'}): ${c.claimA?.text ?? '(claim unavailable)'}`,
      MARGIN,
      doc.y + 3,
      { width: contentWidth },
    );
    doc.x = MARGIN;
    doc.text(
      `Document B (${c.claimB?.documentTitle ?? 'unknown'}): ${c.claimB?.text ?? '(claim unavailable)'}`,
      MARGIN,
      doc.y + 2,
      { width: contentWidth },
    );
    if (c.explanation) {
      doc.x = MARGIN;
      doc
        .fillColor(COLORS.text)
        .text(`Explanation: ${c.explanation}`, MARGIN, doc.y + 2, {
          width: contentWidth,
        });
    }
    if (c.businessImpact) {
      doc.x = MARGIN;
      doc
        .fillColor(COLORS.text)
        .text(`Business impact: ${c.businessImpact}`, MARGIN, doc.y + 2, {
          width: contentWidth,
        });
    }
    const owner = ownerLabel(
      c.assignedUser?.email ?? null,
      c.assignedOwner,
      c.suggestedOwner,
    );
    if (owner) {
      doc.x = MARGIN;
      doc
        .fillColor(COLORS.text)
        .text(`Owner: ${owner}`, MARGIN, doc.y + 2, { width: contentWidth });
    }
    if (c.recommendedAction.length > 0) {
      doc.x = MARGIN;
      doc
        .fillColor(COLORS.text)
        .font('Helvetica-Bold')
        .fontSize(9)
        .text('Recommendation:', MARGIN, doc.y + 2, { width: contentWidth });
      doc.font('Helvetica').fontSize(9);
      c.recommendedAction.forEach((step, i) => {
        doc.x = MARGIN;
        doc
          .fillColor(COLORS.text)
          .text(`${i + 1}. ${step}`, MARGIN + 8, doc.y + 2, {
            width: contentWidth - 8,
          });
      });
    }
    doc.y += 12;
  }

  doc.y += 12;
  doc.x = MARGIN;
  doc
    .fillColor(COLORS.text)
    .font('Helvetica-Bold')
    .fontSize(13)
    .text(`Knowledge Gaps (${run.gaps.length})`, MARGIN, doc.y, {
      width: contentWidth,
    });
  doc.y += 18;
  doc.x = MARGIN;

  if (run.gaps.length === 0) {
    doc
      .fillColor(COLORS.muted)
      .font('Helvetica')
      .fontSize(10)
      .text('None found in this audit.', MARGIN, doc.y, {
        width: contentWidth,
      });
    doc.y += 16;
  }
  for (const g of run.gaps) {
    doc.x = MARGIN;
    doc
      .fillColor(COLORS.text)
      .font('Helvetica-Bold')
      .fontSize(11)
      .text(`Finding: ${g.findingTitle}`, MARGIN, doc.y, {
        continued: true,
        width: contentWidth,
      });
    doc
      .fillColor(severityColor(g.severity))
      .font('Helvetica-Bold')
      .fontSize(9)
      .text(`   ${severityLabel(g.severity)}`, { continued: false });
    doc.x = MARGIN;
    const askedLine =
      g.occurrenceCount > 1
        ? `Asked ${g.occurrenceCount} times, e.g. "${g.question}"`
        : `Asked: "${g.question}"`;
    doc
      .fillColor(COLORS.muted)
      .font('Helvetica')
      .fontSize(9)
      .text(askedLine, MARGIN, doc.y + 3, { width: contentWidth });
    doc.x = MARGIN;
    doc
      .fillColor(COLORS.muted)
      .font('Helvetica')
      .fontSize(9)
      .text(g.gaps || '(no gap detail recorded)', MARGIN, doc.y + 2, {
        width: contentWidth,
      });
    if (g.assignedOwner) {
      doc.x = MARGIN;
      doc
        .fillColor(COLORS.text)
        .text(`Owner: ${g.assignedOwner}`, MARGIN, doc.y + 2, {
          width: contentWidth,
        });
    }
    doc.y += 12;
  }

  doc.y += 12;
  doc.x = MARGIN;
  doc
    .fillColor(COLORS.text)
    .font('Helvetica-Bold')
    .fontSize(13)
    .text(
      `Outdated Documents (${run.outdatedDocuments.length})`,
      MARGIN,
      doc.y,
      { width: contentWidth },
    );
  doc.y += 18;
  doc.x = MARGIN;

  if (run.outdatedDocuments.length === 0) {
    doc
      .fillColor(COLORS.muted)
      .font('Helvetica')
      .fontSize(10)
      .text('None found in this audit.', MARGIN, doc.y, {
        width: contentWidth,
      });
    doc.y += 16;
  }
  for (const d of run.outdatedDocuments) {
    doc.x = MARGIN;
    doc
      .fillColor(COLORS.text)
      .font('Helvetica-Bold')
      .fontSize(11)
      .text(d.title, MARGIN, doc.y, { width: contentWidth });
    doc.x = MARGIN;
    doc
      .fillColor(COLORS.muted)
      .font('Helvetica')
      .fontSize(9)
      .text(
        `Effective ${d.effectiveDate} -- ${d.daysSinceEffective} days ago, past the review window. Confirm this policy is still current.`,
        MARGIN,
        doc.y + 3,
        { width: contentWidth },
      );
    doc.y += 12;
  }
}

/** Builds the Audit Center / Reports PDF export in memory and resolves with the finished buffer. */
export function buildAuditRunPdf(
  run: AuditRunDetail,
  format: AuditReportFormat = 'technical',
  organizationName?: string,
  trend: AuditTrendPoint[] = [],
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: MARGIN, size: 'A4' });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const contentWidth = doc.page.width - MARGIN * 2;

    drawBrandHeader(doc, run, organizationName, contentWidth);
    if (format === 'compliance')
      drawComplianceMeta(doc, run, organizationName, contentWidth);
    drawHeroScore(doc, run, contentWidth);
    drawHealthScoreBreakdown(doc, run.healthScoreBreakdown, contentWidth);
    drawKpiCards(doc, run, countCriticalFindings(run), contentWidth);
    drawTrend(doc, trend, contentWidth);

    const topRisks = buildTopRisks(run);
    if (topRisks.length > 0) {
      doc.addPage();
      drawTopRisksTable(doc, topRisks, contentWidth);
    }

    if (format === 'executive') {
      doc.end();
      return;
    }

    doc.addPage();
    drawDetailedFindings(doc, run, contentWidth);
    doc.end();
  });
}
