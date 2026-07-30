import PDFDocument from 'pdfkit';
import type { AuditRunDetail } from './audit-runs.service';

export type AuditReportFormat = 'executive' | 'technical' | 'compliance';

function scopeDescription(run: AuditRunDetail): string {
  return run.scope === 'all' ? 'Entire Knowledge Base' : `${run.documentIds.length} selected document(s)`;
}

function writeKpis(doc: PDFKit.PDFDocument, run: AuditRunDetail): void {
  doc.fontSize(11);
  doc.text(`Documents: ${run.documentCount}`);
  doc.text(`Claims: ${run.claimCount}`);
  doc.text(`Contradictions: ${run.contradictionCount}`);
  doc.text(`Knowledge Gaps: ${run.gapCount}`);
  if (run.healthScore !== null) doc.text(`Knowledge Health Score: ${run.healthScore}%`);
  doc.moveDown(1.5);
}

function writeFindings(doc: PDFKit.PDFDocument, run: AuditRunDetail): void {
  doc.fontSize(14).text(`Contradictions (${run.contradictions.length})`);
  doc.moveDown(0.5);
  if (run.contradictions.length === 0) {
    doc.fontSize(11).fillColor('#666').text('None found in this audit.').fillColor('#000');
  }
  for (const c of run.contradictions) {
    doc.fontSize(12).text(c.concept?.name ?? 'Unknown concept', { continued: false });
    doc.fontSize(10).fillColor('#333');
    doc.text(`Document A (${c.claimA?.documentTitle ?? 'unknown'}): ${c.claimA?.text ?? '(claim unavailable)'}`);
    doc.text(`Document B (${c.claimB?.documentTitle ?? 'unknown'}): ${c.claimB?.text ?? '(claim unavailable)'}`);
    if (c.explanation) doc.text(`Explanation: ${c.explanation}`);
    doc.fillColor('#000').moveDown(0.75);
  }
  doc.moveDown(1);

  doc.fontSize(14).text(`Knowledge Gaps (${run.gaps.length})`);
  doc.moveDown(0.5);
  if (run.gaps.length === 0) {
    doc.fontSize(11).fillColor('#666').text('None found in this audit.').fillColor('#000');
  }
  for (const g of run.gaps) {
    doc.fontSize(12).text(g.question);
    doc.fontSize(10).fillColor('#333').text(g.gaps || '(no gap detail recorded)');
    doc.fillColor('#000').moveDown(0.75);
  }
}

/** Builds the Audit Center / Reports PDF export in memory and resolves with the finished buffer. */
export function buildAuditRunPdf(
  run: AuditRunDetail,
  format: AuditReportFormat = 'technical',
  organizationName?: string,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 50 });
    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(20).text(`Audit #${run.number}`);
    doc.fontSize(10).fillColor('#666').text(`Generated ${run.createdAt.toLocaleString()}`);
    doc.moveDown(1.5);

    if (format === 'compliance') {
      doc.fillColor('#000').fontSize(14).text('Audit Metadata');
      doc.fontSize(10).fillColor('#333');
      if (organizationName) doc.text(`Organization: ${organizationName}`);
      doc.text(`Audit run: #${run.number} (${run.id})`);
      doc.text(`Scope: ${scopeDescription(run)}`);
      doc.text(`Run by: ${run.createdByEmail ?? 'unknown'}`);
      doc.text(`Generated: ${run.createdAt.toLocaleString()}`);
      doc.fillColor('#000').moveDown(1.5);
    }

    doc.fontSize(14).text('Executive Summary');
    doc.fontSize(11).text(run.executiveSummary ?? '(no summary available)');
    doc.moveDown(1);

    writeKpis(doc, run);

    if (format === 'executive') {
      doc.end();
      return;
    }

    writeFindings(doc, run);
    doc.end();
  });
}
