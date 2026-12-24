import MarkdownIt from 'markdown-it';
import { parseImageAssetReference } from '@cospace/adapter-contract';
type Token = ReturnType<InstanceType<typeof MarkdownIt>['parse']>[number];

interface Run {
  text?: string;
  marker?: 'strong' | 'em' | 'strike' | 'link';
  close?: boolean;
  code?: boolean;
  href?: string | null;
  image?: { src: string; alt: string };
}
interface InlineBlock {
  type: 'heading' | 'paragraph';
  level: number;
  runs: Run[];
}
interface CodeBlock {
  type: 'code';
  text: string;
  language: string;
}
interface ListItem {
  runs: Run[];
  depth: number;
  ordered: boolean;
  number: number;
}
interface TableCell {
  runs: Run[];
  header: boolean;
  align: string;
}
type Block =
  | InlineBlock
  | CodeBlock
  | { type: 'list'; items: ListItem[] }
  | { type: 'quote'; paragraphs: Run[][] }
  | { type: 'table'; rows: TableCell[][]; alignments: string[] };
interface Relationship {
  id: string;
  target: string;
}
export interface ExportImage {
  bytes: Uint8Array;
  mimeType: string;
}
interface DocxMedia {
  fileName: string;
  relationshipId: string;
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
}
interface DocxContext {
  relationships: Relationship[];
  images: ReadonlyMap<string, ExportImage>;
  media: Map<string, DocxMedia>;
  nextDocPrId: number;
}
type DocxParts = {
  '[Content_Types].xml': string;
  '_rels/.rels': string;
  'word/_rels/document.xml.rels': string;
  'word/styles.xml': string;
  'word/document.xml': string;
} & Record<string, string | Uint8Array>;
export interface SpaceExportFile {
  name: string;
  type: string;
  bytes: Uint8Array;
}

const md = new MarkdownIt({ html: false, linkify: false }).enable('table');
const PAGE_WIDTH = 9026;
function requiredAt<T>(items: ArrayLike<T>, index: number): T {
  const item = items[index];
  if (item === undefined) throw new RangeError(`Expected an item at index ${index}.`);
  return item;
}

const xml = (value: unknown) =>
  String(value).replace(
    /[<>&"']/g,
    (char) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[char]!,
  );

export function exportFileName(title: string, extension: string, untitled = 'Untitled document') {
  const clean =
    String(title || '')
      .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '-')
      .replace(/^[. -]+|[. -]+$/g, '')
      .slice(0, 100)
      .replace(/^[. -]+|[. -]+$/g, '') || untitled;
  return `${clean}.${extension}`;
}

function inlineRuns(tokens: Token[] | null = []): Run[] {
  const runs: Run[] = [];
  const markers: Record<string, Run['marker']> = {
    strong_open: 'strong',
    strong_close: 'strong',
    em_open: 'em',
    em_close: 'em',
    s_open: 'strike',
    s_close: 'strike',
  };
  for (const token of tokens ?? []) {
    if (markers[token.type]) {
      runs.push({ marker: markers[token.type], close: token.type.endsWith('_close') });
    } else if (
      token.type === 'text' ||
      token.type === 'code_inline' ||
      token.type === 'html_inline'
    ) {
      runs.push({ text: String(token.content), code: token.type === 'code_inline' });
    } else if (token.type === 'softbreak' || token.type === 'hardbreak') {
      runs.push({ text: '\n' });
    } else if (token.type === 'image') {
      const src = String(token.attrGet('src') ?? '');
      const alt = String(token.content || token.attrGet('alt') || '');
      if (parseImageAssetReference(src)) runs.push({ image: { src, alt } });
      else runs.push({ text: alt });
    } else if (token.type === 'link_open') {
      const href = token.attrGet('href');
      runs.push({ marker: 'link', href: href == null ? null : String(href) });
    } else if (token.type === 'link_close') {
      runs.push({ marker: 'link', close: true });
    }
  }
  return runs;
}

function inlineBlock(token: Token, type: InlineBlock['type'], level = 0): InlineBlock {
  return { type, level, runs: inlineRuns(token.children) };
}

export function markdownBlocks(source: string): Block[] {
  const tokens = md.parse(String(source ?? ''), {}),
    blocks: Block[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = requiredAt(tokens, i);
    if (token.type === 'heading_open' || token.type === 'paragraph_open') {
      const inline = requiredAt(tokens, ++i);
      blocks.push(
        inlineBlock(
          inline,
          token.type === 'heading_open' ? 'heading' : 'paragraph',
          Number(token.tag.slice(1)) || 0,
        ),
      );
    } else if (token.type === 'fence' || token.type === 'code_block') {
      blocks.push({
        type: 'code',
        text: token.content,
        language: token.info.trim().split(/\s+/)[0] || '',
      });
    } else if (token.type === 'bullet_list_open' || token.type === 'ordered_list_open') {
      const items: ListItem[] = [],
        listStack: { ordered: boolean; start: number; index: number }[] = [
          {
            ordered: token.type === 'ordered_list_open',
            start: Number(token.attrGet('start')) || 1,
            index: 0,
          },
        ];
      let current: ListItem | null = null;
      while (i + 1 < tokens.length) {
        const next = requiredAt(tokens, ++i);
        if (next.type === 'bullet_list_open' || next.type === 'ordered_list_open') {
          if (current) {
            items.push(current);
            current = null;
          }
          listStack.push({
            ordered: next.type === 'ordered_list_open',
            start: Number(next.attrGet('start')) || 1,
            index: 0,
          });
        } else if (next.type === 'bullet_list_close' || next.type === 'ordered_list_close') {
          listStack.pop();
          if (!listStack.length) break;
        } else if (next.type === 'list_item_open') {
          const list = listStack[listStack.length - 1] || { ordered: false, start: 1, index: 0 };
          current = {
            runs: [],
            depth: Math.max(0, listStack.length - 1),
            ordered: list.ordered,
            number: list.start + list.index++,
          };
        } else if (next.type === 'inline' && current) {
          current.runs.push(...inlineRuns(next.children));
        } else if (next.type === 'list_item_close' && current) {
          items.push(current);
          current = null;
        }
      }
      blocks.push({ type: 'list', items });
    } else if (token.type === 'blockquote_open') {
      let depth = 1;
      const paragraphs = [];
      while (++i < tokens.length && depth) {
        const current = requiredAt(tokens, i);
        if (current.type === 'blockquote_open') depth++;
        else if (current.type === 'blockquote_close') depth--;
        else if (current.type === 'paragraph_open' && tokens[i + 1]?.type === 'inline') {
          paragraphs.push(inlineRuns(requiredAt(tokens, ++i).children));
        }
      }
      blocks.push({ type: 'quote', paragraphs });
    } else if (token.type === 'table_open') {
      const rows: TableCell[][] = [];
      let row: TableCell[] | null = null,
        header = false;
      const alignments: string[] = [];
      while (++i < tokens.length && requiredAt(tokens, i).type !== 'table_close') {
        const current = requiredAt(tokens, i);
        if (current.type === 'thead_open') header = true;
        else if (current.type === 'tbody_open') header = false;
        else if (current.type === 'tr_open') row = [];
        else if (current.type === 'th_open' || current.type === 'td_open') {
          const align =
            String(current.attrGet('style') || '').match(
              /text-align:\s*(left|center|right)/,
            )?.[1] || 'left';
          if (header) alignments.push(align);
          if (row) row.push({ runs: [], header, align });
        } else if (current.type === 'inline' && row?.length) {
          requiredAt(row, row.length - 1).runs = inlineRuns(current.children);
        } else if (current.type === 'tr_close' && row) {
          rows.push(row);
          row = null;
        }
      }
      blocks.push({ type: 'table', rows, alignments });
    }
  }
  return blocks;
}

function imageSize(bytes: Uint8Array, mimeType: string): { width: number; height: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  try {
    if (mimeType === 'image/png' && bytes.length >= 24)
      return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
    if (mimeType === 'image/gif' && bytes.length >= 10)
      return { width: view.getUint16(6, true), height: view.getUint16(8, true) };
    if (mimeType === 'image/jpeg') {
      let offset = 2;
      while (offset + 8 < bytes.length) {
        if (bytes[offset] !== 0xff) {
          offset += 1;
          continue;
        }
        while (bytes[offset] === 0xff) offset += 1;
        const marker = bytes[offset++] ?? 0;
        if (marker === 0xd8 || marker === 0xd9) continue;
        const length = view.getUint16(offset, false);
        if (
          [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(
            marker,
          ) &&
          length >= 7
        )
          return {
            width: view.getUint16(offset + 5, false),
            height: view.getUint16(offset + 3, false),
          };
        if (length < 2) break;
        offset += length;
      }
    }
    if (mimeType === 'image/webp' && bytes.length >= 30) {
      const chunk = String.fromCharCode(...bytes.subarray(12, 16));
      const u24 = (offset: number) =>
        (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
      if (chunk === 'VP8X') return { width: 1 + u24(24), height: 1 + u24(27) };
      if (chunk === 'VP8L' && bytes[20] === 0x2f) {
        const bits = view.getUint32(21, true);
        return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
      }
      if (chunk === 'VP8 ' && bytes[23] === 0x9d && bytes[24] === 0x01 && bytes[25] === 0x2a)
        return {
          width: view.getUint16(26, true) & 0x3fff,
          height: view.getUint16(28, true) & 0x3fff,
        };
    }
  } catch {
    /* fall through to a usable default */
  }
  return { width: 640, height: 360 };
}

const docxImageFormats: Record<string, { extension: string; contentType: string }> = {
  'image/png': { extension: 'png', contentType: 'image/png' },
  'image/jpeg': { extension: 'jpg', contentType: 'image/jpeg' },
  'image/gif': { extension: 'gif', contentType: 'image/gif' },
  'image/webp': { extension: 'webp', contentType: 'image/webp' },
};

function imageDrawingXml(
  context: DocxContext,
  source: string,
  alt: string,
  bytes: Uint8Array,
  mimeType: string,
): string {
  const format = docxImageFormats[mimeType];
  if (!format)
    throw Object.assign(new Error('Unsupported export image format'), {
      code: 'IMAGE_UNSUPPORTED',
      faultDomain: 'core',
    });
  let media = context.media.get(source);
  if (!media) {
    const number = context.media.size + 1;
    media = {
      fileName: `image${number}.${format.extension}`,
      relationshipId: `rIdImage${number}`,
      bytes,
      mimeType,
      ...imageSize(bytes, mimeType),
    };
    context.media.set(source, media);
  }
  const docPrId = context.nextDocPrId++;
  const maxWidth = PAGE_WIDTH * 635;
  const naturalWidth = Math.max(1, media.width) * 9525;
  const naturalHeight = Math.max(1, media.height) * 9525;
  const ratio = Math.min(1, maxWidth / naturalWidth);
  const width = Math.max(1, Math.round(naturalWidth * ratio));
  const height = Math.max(1, Math.round(naturalHeight * ratio));
  return `<w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing"><wp:extent cx="${width}" cy="${height}"/><wp:docPr id="${docPrId}" name="Picture ${docPrId}" descr="${xml(alt)}"/><wp:cNvGraphicFramePr><a:graphicFrameLocks xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" noChangeAspect="1"/></wp:cNvGraphicFramePr><a:graphic xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:nvPicPr><pic:cNvPr id="${docPrId}" name="image${docPrId}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${media.relationshipId}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${width}" cy="${height}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
}

function runXml(runs: Run[] = [], context: DocxContext) {
  const stack: NonNullable<Run['marker']>[] = [];
  let link: string | null | undefined = null;
  return runs
    .map((run) => {
      if (run.marker === 'link') {
        link = run.close ? null : run.href;
        return '';
      }
      if (run.marker) {
        if (run.close) {
          const index = stack.lastIndexOf(run.marker);
          if (index >= 0) stack.splice(index, 1);
        } else stack.push(run.marker);
        return '';
      }
      if (run.image) {
        const image = context.images.get(run.image.src);
        if (!image)
          throw Object.assign(new Error('A referenced image is unavailable'), {
            code: 'IMAGE_MISSING',
            faultDomain: 'core',
          });
        return imageDrawingXml(context, run.image.src, run.image.alt, image.bytes, image.mimeType);
      }
      const properties = [
        stack.includes('strong') ? '<w:b/>' : '',
        stack.includes('em') ? '<w:i/>' : '',
        stack.includes('strike') ? '<w:strike/>' : '',
        run.code ? '<w:rStyle w:val="InlineCode"/>' : '',
        link ? '<w:color w:val="0563C1"/><w:u w:val="single"/>' : '',
      ]
        .filter(Boolean)
        .join('');
      const content = String(run.text || '')
        .split('\n')
        .map(
          (line, index) =>
            `${index ? '<w:r><w:br/></w:r>' : ''}<w:r>${properties ? `<w:rPr>${properties}</w:rPr>` : ''}<w:t xml:space="preserve">${xml(line)}</w:t></w:r>`,
        )
        .join('');
      if (link && /^(https?:|mailto:)/i.test(link)) {
        let id = context.relationships.find((item) => item.target === link)?.id;
        if (!id) {
          id = `rId${context.relationships.length + 1}`;
          context.relationships.push({ id, target: link });
        }
        return `<w:hyperlink r:id="${id}">${content}</w:hyperlink>`;
      }
      return content;
    })
    .join('');
}

function paragraphXml(
  runs: Run[],
  style = 'Normal',
  context: DocxContext = {
    relationships: [],
    images: new Map(),
    media: new Map(),
    nextDocPrId: 1,
  },
  options: {
    left?: number;
    hanging?: number;
    align?: string;
    shading?: string;
    borderLeft?: string;
  } = {},
) {
  const pProperties = [
    `<w:pStyle w:val="${style}"/>`,
    options.left ? `<w:ind w:left="${options.left}"/>` : '',
    options.hanging
      ? `<w:ind w:left="${options.left || 720}" w:hanging="${options.hanging}"/>`
      : '',
    options.align ? `<w:jc w:val="${options.align}"/>` : '',
    options.shading ? `<w:shd w:val="clear" w:color="auto" w:fill="${options.shading}"/>` : '',
    options.borderLeft
      ? `<w:pBdr><w:left w:val="single" w:sz="16" w:space="8" w:color="${options.borderLeft}"/></w:pBdr>`
      : '',
  ]
    .filter(Boolean)
    .join('');
  return `<w:p><w:pPr>${pProperties}</w:pPr>${runXml(runs, context)}</w:p>`;
}

function weightedColumnWidths(rows: TableCell[][], columnCount: number) {
  const weights = Array.from({ length: columnCount }, (_, column) =>
    Math.max(
      1,
      ...rows.map((row) =>
        Array.from(row[column]?.runs || []).reduce(
          (size, run) => size + String(run.text || '').length,
          0,
        ),
      ),
    ),
  );
  const minimum = Math.min(1080, Math.floor(PAGE_WIDTH / columnCount));
  const remaining = PAGE_WIDTH - minimum * columnCount;
  const weightTotal = weights.reduce((sum, weight) => sum + weight, 0);
  const widths = weights.map((weight) => minimum + Math.floor((remaining * weight) / weightTotal));
  const lastWidthIndex = widths.length - 1;
  widths[lastWidthIndex] =
    requiredAt(widths, lastWidthIndex) + PAGE_WIDTH - widths.reduce((sum, width) => sum + width, 0);
  return widths;
}

function tableXml(block: Extract<Block, { type: 'table' }>, context: DocxContext) {
  const columnCount = Math.max(1, ...block.rows.map((row) => row.length));
  const widths = weightedColumnWidths(block.rows, columnCount);
  const grid = widths.map((width) => `<w:gridCol w:w="${width}"/>`).join('');
  const borders =
    '<w:tblBorders><w:top w:val="single" w:sz="4" w:color="C8D2DC"/><w:left w:val="single" w:sz="4" w:color="C8D2DC"/><w:bottom w:val="single" w:sz="4" w:color="C8D2DC"/><w:right w:val="single" w:sz="4" w:color="C8D2DC"/><w:insideH w:val="single" w:sz="4" w:color="C8D2DC"/><w:insideV w:val="single" w:sz="4" w:color="C8D2DC"/></w:tblBorders>';
  const rows = block.rows
    .map((row, rowIndex) => {
      const isHeader = rowIndex === 0;
      const cells = Array.from({ length: columnCount }, (_, column) => {
        const cell = row[column] || { runs: [], header: isHeader, align: 'left' };
        const properties = `<w:tcW w:w="${requiredAt(widths, column)}" w:type="dxa"/><w:vAlign w:val="center"/>${cell.header ? '<w:shd w:val="clear" w:color="auto" w:fill="EAF1F8"/>' : ''}`;
        const runs: Run[] = cell.header
          ? [{ marker: 'strong' }, ...cell.runs, { marker: 'strong', close: true }]
          : cell.runs;
        const cellParagraph = paragraphXml(
          runs,
          cell.header ? 'TableHeader' : 'TableCell',
          context,
          { align: cell.align },
        );
        return `<w:tc><w:tcPr>${properties}</w:tcPr>${cellParagraph}</w:tc>`;
      }).join('');
      return `<w:tr>${isHeader ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${cells}</w:tr>`;
    })
    .join('');
  return `<w:tbl><w:tblPr><w:tblW w:w="${PAGE_WIDTH}" w:type="dxa"/><w:tblLayout w:type="fixed"/>${borders}<w:tblCellMar><w:top w:w="90" w:type="dxa"/><w:left w:w="110" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:right w:w="110" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${grid}</w:tblGrid>${rows}</w:tbl>`;
}

function stylesXml() {
  const headings = [1, 2, 3, 4, 5, 6]
    .map((level) => {
      const size = [36, 30, 26, 24, 22, 22][level - 1];
      return `<w:style w:type="paragraph" w:styleId="Heading${level}"><w:name w:val="heading ${level}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:spacing w:before="${level === 1 ? 300 : 220}" w:after="120"/></w:pPr><w:rPr><w:b/><w:color w:val="${level < 3 ? '1F2937' : '374151'}"/><w:sz w:val="${size}"/></w:rPr></w:style>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Aptos" w:hAnsi="Aptos" w:eastAsia="Microsoft YaHei"/><w:sz w:val="22"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="140" w:line="300" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>${headings}<w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="360"/><w:spacing w:before="80" w:after="160"/></w:pPr><w:rPr><w:color w:val="5B6470"/><w:i/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="Code"><w:name w:val="Code"/><w:basedOn w:val="Normal"/><w:pPr><w:ind w:left="180" w:right="180"/><w:spacing w:before="60" w:after="60"/><w:shd w:val="clear" w:color="auto" w:fill="F1F3F5"/></w:pPr><w:rPr><w:rFonts w:ascii="Menlo" w:hAnsi="Menlo" w:eastAsia="Microsoft YaHei"/><w:sz w:val="19"/><w:color w:val="24292F"/></w:rPr></w:style><w:style w:type="character" w:styleId="InlineCode"><w:name w:val="Inline Code"/><w:rPr><w:rFonts w:ascii="Menlo" w:hAnsi="Menlo"/><w:shd w:val="clear" w:color="auto" w:fill="F1F3F5"/><w:color w:val="24292F"/><w:sz w:val="19"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="60"/></w:pPr></w:style><w:style w:type="paragraph" w:styleId="TableHeader"><w:name w:val="Table Header"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="260" w:lineRule="auto"/></w:pPr><w:rPr><w:b/><w:color w:val="243447"/></w:rPr></w:style><w:style w:type="paragraph" w:styleId="TableCell"><w:name w:val="Table Cell"/><w:basedOn w:val="Normal"/><w:pPr><w:spacing w:after="0" w:line="260" w:lineRule="auto"/></w:pPr></w:style></w:styles>`;
}

export function docxParts(
  source: string,
  images: ReadonlyMap<string, ExportImage> = new Map(),
): DocxParts {
  const context: DocxContext = {
    relationships: [],
    images,
    media: new Map(),
    nextDocPrId: 1,
  };
  const body = markdownBlocks(source)
    .map((block) => {
      if (block.type === 'heading')
        return paragraphXml(block.runs, `Heading${block.level}`, context);
      if (block.type === 'code')
        return block.text
          .replace(/\n$/, '')
          .split('\n')
          .map((line) => paragraphXml([{ text: line }], 'Code', context))
          .join('');
      if (block.type === 'quote')
        return block.paragraphs
          .map((runs) => paragraphXml(runs, 'Quote', context, { borderLeft: 'C8D2DC' }))
          .join('');
      if (block.type === 'list')
        return block.items
          .map((item) => {
            const indent = 720 * (item.depth + 1);
            const marker = item.ordered ? `${item.number}. ` : '• ';
            return paragraphXml([{ text: marker }, ...item.runs], 'ListParagraph', context, {
              left: indent,
            });
          })
          .join('');
      if (block.type === 'table') return tableXml(block, context);
      return paragraphXml(block.runs, 'Normal', context);
    })
    .join('');
  const usedImages = [...context.media.values()];
  const imageDefaults = new Map<string, string>();
  const mediaFiles: Record<string, Uint8Array> = {};
  for (const media of usedImages) {
    const format = docxImageFormats[media.mimeType]!;
    imageDefaults.set(format.extension, format.contentType);
    mediaFiles[`word/media/${media.fileName}`] = media.bytes;
  }
  return {
    '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>${[...imageDefaults].map(([extension, contentType]) => `<Default Extension="${extension}" ContentType="${contentType}"/>`).join('')}<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
    '_rels/.rels':
      '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>${context.relationships.map((relationship) => `<Relationship Id="${relationship.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${xml(relationship.target)}" TargetMode="External"/>`).join('')}${usedImages.map((media) => `<Relationship Id="${media.relationshipId}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${xml(media.fileName)}"/>`).join('')}</Relationships>`,
    'word/styles.xml': stylesXml(),
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440"/></w:sectPr></w:body></w:document>`,
    ...mediaFiles,
  };
}

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let value = 0; value < 256; value++) {
    let crc = value;
    for (let bit = 0; bit < 8; bit++) crc = crc & 1 ? 0xedb88320 ^ (crc >>> 1) : crc >>> 1;
    table[value] = crc >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array) {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = requiredAt(crcTable, (crc ^ byte) & 255) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

export function zipStore(
  files: Record<string, string | Uint8Array>,
  type = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
) {
  const encoder = new TextEncoder(),
    locals = [],
    centrals = [];
  let offset = 0;
  for (const [name, value] of Object.entries(files)) {
    const fileName = encoder.encode(name),
      data = typeof value === 'string' ? encoder.encode(value) : value;
    const checksum = crc32(data),
      local = new Uint8Array(30 + fileName.length),
      localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, 0x0800, true);
    localView.setUint32(14, checksum, true);
    localView.setUint32(18, data.length, true);
    localView.setUint32(22, data.length, true);
    localView.setUint16(26, fileName.length, true);
    local.set(fileName, 30);
    locals.push(local, data);
    const central = new Uint8Array(46 + fileName.length),
      centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, 0x0800, true);
    centralView.setUint32(16, checksum, true);
    centralView.setUint32(20, data.length, true);
    centralView.setUint32(24, data.length, true);
    centralView.setUint16(28, fileName.length, true);
    centralView.setUint32(42, offset, true);
    central.set(fileName, 46);
    centrals.push(central);
    offset += local.length + data.length;
  }
  const centralLength = centrals.reduce((sum, entry) => sum + entry.length, 0),
    end = new Uint8Array(22),
    endView = new DataView(end.buffer);
  endView.setUint32(0, 0x06054b50, true);
  endView.setUint16(8, centrals.length, true);
  endView.setUint16(10, centrals.length, true);
  endView.setUint32(12, centralLength, true);
  endView.setUint32(16, offset, true);
  const parts = [...locals, ...centrals, end].map((bytes) => bytes.slice().buffer as ArrayBuffer);
  return new Blob(parts, { type });
}

export function createDocx(source: string, images?: ReadonlyMap<string, ExportImage>) {
  return zipStore(docxParts(source, images));
}
