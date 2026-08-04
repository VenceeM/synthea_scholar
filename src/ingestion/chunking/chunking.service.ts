import { Injectable } from '@nestjs/common';
import { splitIntoParagraphs, splitIntoSentences } from './text-splitting.util';

// No tokenizer dependency — ~4 chars/token is a standard rough estimate for English text.
// Target 300-500 tokens/chunk (plan doc) -> ~1200-2000 chars; overlap ~50 tokens -> ~200 chars.
const TARGET_CHARS = 1800;
const OVERLAP_CHARS = 200;

interface Atom {
  text: string;
  startsParagraph: boolean;
}

function buildAtoms(text: string): Atom[] {
  const paragraphs = splitIntoParagraphs(text);
  const atoms: Atom[] = [];

  for (const paragraph of paragraphs) {
    if (paragraph.length <= TARGET_CHARS) {
      atoms.push({ text: paragraph, startsParagraph: true });
      continue;
    }
    // paragraph too large to keep whole -- split by sentence so it can be packed across chunks
    const sentences = splitIntoSentences(paragraph);
    sentences.forEach((sentence, i) =>
      atoms.push({ text: sentence, startsParagraph: i === 0 }),
    );
  }

  return atoms;
}

function joinAtoms(atoms: Atom[]): string {
  return atoms
    .map(
      (atom, i) =>
        (i === 0 ? '' : atom.startsParagraph ? '\n\n' : ' ') + atom.text,
    )
    .join('');
}

function takeTrailingOverlap(atoms: Atom[], overlapChars: number): Atom[] {
  const result: Atom[] = [];
  let length = 0;
  for (let i = atoms.length - 1; i >= 0 && length < overlapChars; i--) {
    result.unshift(atoms[i]);
    length += atoms[i].text.length + 1;
  }
  return result;
}

@Injectable()
export class ChunkingService {
  /** Paragraph/sentence-aware chunking: merges small paragraphs up to a target size, never splits mid-sentence. */
  chunkText(
    text: string,
    options?: { targetChars?: number; overlapChars?: number },
  ): string[] {
    const targetChars = options?.targetChars ?? TARGET_CHARS;
    const overlapChars = options?.overlapChars ?? OVERLAP_CHARS;

    const atoms = buildAtoms(text);
    if (atoms.length === 0) return [];

    const chunks: string[] = [];
    let current: Atom[] = [];
    let currentLength = 0;

    const flush = () => {
      if (current.length > 0) chunks.push(joinAtoms(current));
    };

    for (const atom of atoms) {
      const addedLength = atom.text.length + 1;
      if (currentLength > 0 && currentLength + addedLength > targetChars) {
        flush();
        current = takeTrailingOverlap(current, overlapChars);
        currentLength = current.reduce((sum, a) => sum + a.text.length + 1, 0);
      }
      current.push(atom);
      currentLength += addedLength;
    }
    flush();

    return chunks;
  }
}
