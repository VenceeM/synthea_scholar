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

const GOOGLE_DOCS_URL_PATTERN =
  /^https:\/\/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/;

// A plain fetch() never executes JS, so JS-rendered pages (Google Docs, SPAs, etc.) come
// back as their static fallback shell instead of real content -- catch that before it
// silently becomes the document's "text" rather than failing loudly.
const MIN_WEB_CONTENT_LENGTH = 100;
const INTERSTITIAL_CONTENT_PATTERNS = [
  /browser (is |version )?(is )?no longer supported/i,
  /update your browser/i,
  /upgrade (your|to a) (supported )?browser/i,
  /enable javascript/i,
  /sign in to continue/i,
  /you need (access|permission) to (view|open) this/i,
];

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
    if (!document.filePath)
      throw new Error(
        `Missing filePath for sourceType "${document.sourceType}"`,
      );
    return document.filePath;
  }

  private requireSourceUrl(document: ParsedDocumentInput): string {
    if (!document.sourceUrl)
      throw new Error('Missing sourceUrl for sourceType "web"');
    return document.sourceUrl;
  }

  private async parsePdf(filePath: string): Promise<ParsedDocument> {
    const buffer = await readFile(filePath);
    const { text, totalPages } = await extractText(new Uint8Array(buffer), {
      mergePages: true,
    });
    if (!text.trim()) throw new Error('PDF contained no extractable text');
    return { text, metadata: { totalPages } };
  }

  private async parseDocx(filePath: string): Promise<ParsedDocument> {
    const buffer = await readFile(filePath);
    const result = await mammoth.extractRawText({ buffer });
    if (!result.value.trim())
      throw new Error('DOCX contained no extractable text');
    return { text: result.value };
  }

  private async parseText(filePath: string): Promise<ParsedDocument> {
    const text = await readFile(filePath, 'utf-8');
    if (!text.trim()) throw new Error('Text file was empty');
    return { text };
  }

  private async parseWeb(url: string): Promise<ParsedDocument> {
    const googleDocsId = GOOGLE_DOCS_URL_PATTERN.exec(url)?.[1];
    if (googleDocsId) return this.parseGoogleDoc(googleDocsId, url);

    const response = await fetch(url);
    if (!response.ok)
      throw new Error(`Failed to fetch URL (HTTP ${response.status}): ${url}`);

    const html = await response.text();
    const dom = new JSDOM(html, { url });
    const article = new Readability(dom.window.document).parse();

    if (!article?.textContent?.trim()) {
      throw new Error(`Could not extract readable content from URL: ${url}`);
    }

    this.assertLooksLikeRealContent(article.textContent, url);
    return { text: article.textContent, metadata: { title: article.title } };
  }

  // Google Docs "edit"/"view" links require JS to render and return a static
  // "unsupported browser" shell to a plain fetch. The export endpoint returns the
  // actual document as plain text for anyone the doc is shared/viewable to.
  private async parseGoogleDoc(
    docId: string,
    originalUrl: string,
  ): Promise<ParsedDocument> {
    const title = await this.fetchGoogleDocTitle(originalUrl);

    const exportUrl = `https://docs.google.com/document/d/${docId}/export?format=txt`;
    const response = await fetch(exportUrl);
    if (!response.ok) {
      throw new Error(
        `Failed to fetch Google Doc export (HTTP ${response.status}) -- ensure link sharing is set to "Anyone with the link can view": ${originalUrl}`,
      );
    }

    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/plain')) {
      throw new Error(
        `Google Doc export did not return plain text (got "${contentType || 'unknown'}") -- the document may require sign-in: ${originalUrl}`,
      );
    }

    const text = await response.text();
    this.assertLooksLikeRealContent(text, originalUrl);

    return { text, metadata: title ? { title } : {} };
  }

  private async fetchGoogleDocTitle(url: string): Promise<string | undefined> {
    try {
      const response = await fetch(url);
      if (!response.ok) return undefined;
      const dom = new JSDOM(await response.text());
      const rawTitle = dom.window.document.title;
      const title = rawTitle.replace(/\s*-\s*Google Docs\s*$/i, '').trim();
      return title || undefined;
    } catch {
      return undefined;
    }
  }

  private assertLooksLikeRealContent(text: string, url: string): void {
    const trimmed = text.trim();
    if (trimmed.length < MIN_WEB_CONTENT_LENGTH) {
      throw new Error(
        `Extracted content from URL is too short to be reliable (${trimmed.length} chars) -- the page may require JavaScript or sign-in: ${url}`,
      );
    }
    if (
      INTERSTITIAL_CONTENT_PATTERNS.some((pattern) => pattern.test(trimmed))
    ) {
      throw new Error(
        `Extracted content from URL looks like a browser/sign-in interstitial rather than real page content: ${url}`,
      );
    }
  }
}
