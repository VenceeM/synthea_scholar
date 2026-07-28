import { Injectable } from '@nestjs/common';
import { readFile } from 'node:fs/promises';
import { extractText } from 'unpdf';
import * as mammoth from 'mammoth';
import { JSDOM } from 'jsdom';
import { Readability } from '@mozilla/readability';

export interface ParsedDocumentInput {
  sourceType: string;
  filePath: string | null;
  sourceUrl: string | null;
}

export interface ParsedDocument {
  text: string;
  metadata?: Record<string, unknown>;
}

@Injectable()
export class DocumentParserService {
  async parse(document: ParsedDocumentInput): Promise<ParsedDocument> {
    switch (document.sourceType) {
      case 'pdf':
        return this.parsePdf(this.requireFilePath(document));
      case 'docx':
        return this.parseDocx(this.requireFilePath(document));
      case 'txt':
        return this.parseText(this.requireFilePath(document));
      case 'web':
        return this.parseWeb(this.requireSourceUrl(document));
      default:
        throw new Error(`Unsupported sourceType: ${document.sourceType}`);
    }
  }

  private requireFilePath(document: ParsedDocumentInput): string {
    if (!document.filePath) throw new Error(`Missing filePath for sourceType "${document.sourceType}"`);
    return document.filePath;
  }

  private requireSourceUrl(document: ParsedDocumentInput): string {
    if (!document.sourceUrl) throw new Error('Missing sourceUrl for sourceType "web"');
    return document.sourceUrl;
  }

  private async parsePdf(filePath: string): Promise<ParsedDocument> {
    const buffer = await readFile(filePath);
    const { text, totalPages } = await extractText(new Uint8Array(buffer), { mergePages: true });
    if (!text.trim()) throw new Error('PDF contained no extractable text');
    return { text, metadata: { totalPages } };
  }

  private async parseDocx(filePath: string): Promise<ParsedDocument> {
    const buffer = await readFile(filePath);
    const result = await mammoth.extractRawText({ buffer });
    if (!result.value.trim()) throw new Error('DOCX contained no extractable text');
    return { text: result.value };
  }

  private async parseText(filePath: string): Promise<ParsedDocument> {
    const text = await readFile(filePath, 'utf-8');
    if (!text.trim()) throw new Error('Text file was empty');
    return { text };
  }

  private async parseWeb(url: string): Promise<ParsedDocument> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Failed to fetch URL (HTTP ${response.status}): ${url}`);

    const html = await response.text();
    const dom = new JSDOM(html, { url });
    const article = new Readability(dom.window.document).parse();

    if (!article?.textContent?.trim()) {
      throw new Error(`Could not extract readable content from URL: ${url}`);
    }

    return { text: article.textContent, metadata: { title: article.title } };
  }
}
