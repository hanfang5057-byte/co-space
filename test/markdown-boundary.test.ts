import { test } from 'node:test';
import assert from 'node:assert/strict';
import { boundarySourceOffset, sourceRangeToDom } from '../packages/review-ui/src/markdown-dom.ts';

/**
 * Minimal DOM doubles: the mapping only compares node identity and asks whether
 * an element contains a candidate, so plain objects model both without jsdom.
 */
type Span = Parameters<typeof boundarySourceOffset>[2][number];
type FakeElement = Element & { childNodes: Node[] };
const text = (value: string): Text =>
  ({ nodeType: 3, nodeValue: value, parentElement: { closest: () => null } }) as unknown as Text;
const element = (children: Node[]): FakeElement => {
  const node = {
    nodeType: 1,
    childNodes: children,
    contains(candidate: Node) {
      return (
        candidate === node ||
        children.some(
          (child) =>
            child === candidate ||
            ('contains' in child &&
              typeof child.contains === 'function' &&
              child.contains(candidate)),
        )
      );
    },
  } as unknown as FakeElement;
  return node;
};

// "plain **bold** tail" with the spans a synthesized mapping produces.
const plainNode = text('plain ');
const boldNode = text('bold');
const tailNode = text(' tail');
const strong = element([boldNode]);
const paragraph = element([plainNode, strong, tailNode]);
const spans: Span[] = [
  { element: paragraph, textNode: plainNode, from: 11, to: 17, order: 0, textLength: 6 },
  { element: strong, textNode: boldNode, from: 19, to: 23, order: 1, textLength: 4 },
  { element: paragraph, textNode: tailNode, from: 25, to: 30, order: 2, textLength: 5 },
];

test('an element boundary at the paragraph end resolves past the first inline run', () => {
  // The paragraph's first mapped run is "plain " (ends at 17); a selection that
  // runs to the paragraph end must end at the trailing run's end (30), and one
  // that stops after the bold child must end at the bold run's end (23).
  assert.equal(boundarySourceOffset(paragraph, 3, spans, 'end'), 30);
  assert.equal(boundarySourceOffset(paragraph, 2, spans, 'end'), 23);
  assert.equal(boundarySourceOffset(paragraph, 1, spans, 'end'), 17);
});

test('an element boundary at a child start resolves to that child first run', () => {
  assert.equal(boundarySourceOffset(paragraph, 0, spans, 'start'), 11);
  assert.equal(boundarySourceOffset(paragraph, 1, spans, 'start'), 19);
  assert.equal(boundarySourceOffset(paragraph, 2, spans, 'start'), 25);
});

test('a boundary with nothing mapped on one side collapses instead of inventing a range', () => {
  assert.equal(boundarySourceOffset(paragraph, 0, spans, 'end'), 11);
  assert.equal(boundarySourceOffset(paragraph, 3, spans, 'start'), 30);
});

test('a text boundary still maps inside its own run', () => {
  assert.equal(boundarySourceOffset(plainNode, 0, spans, 'start'), 11);
  assert.equal(boundarySourceOffset(plainNode, 6, spans, 'end'), 17);
  assert.equal(boundarySourceOffset(boldNode, 0, spans, 'start'), 19);
  assert.equal(boundarySourceOffset(boldNode, 4, spans, 'end'), 23);
});

test('a nested inline element boundary uses the runs inside it', () => {
  assert.equal(boundarySourceOffset(strong, 1, spans, 'end'), 23);
  assert.equal(boundarySourceOffset(strong, 0, spans, 'start'), 19);
});

test('source segments sharing one text node retain their actual DOM offsets', () => {
  const node = text('first second');
  const segments: Span[] = [
    { element: paragraph, textNode: node, from: 0, to: 5, order: 0, textStart: 0, textLength: 5 },
    { element: paragraph, textNode: node, from: 8, to: 14, order: 1, textStart: 6, textLength: 6 },
  ];
  const previous = globalThis.document;
  type TrackedRange = Range & { start?: [Node, number]; end?: [Node, number] };
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createRange: () =>
        ({
          setStart(node: Node, offset: number) {
            this.start = [node, offset];
          },
          setEnd(node: Node, offset: number) {
            this.end = [node, offset];
          },
        }) as TrackedRange,
    },
  });
  try {
    const result = sourceRangeToDom(segments, 8, 14);
    assert.ok(result);
    const { range } = result;
    assert.deepEqual((range as TrackedRange).start, [node, 6]);
    assert.deepEqual((range as TrackedRange).end, [node, 12]);
    assert.equal(boundarySourceOffset(node, 8, segments, 'start'), 10);
  } finally {
    if (previous === undefined) Reflect.deleteProperty(globalThis, 'document');
    else Object.defineProperty(globalThis, 'document', { configurable: true, value: previous });
  }
});
