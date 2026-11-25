import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const source = readFileSync(
  new URL('../src/components/chat/FloatingInput.tsx', import.meta.url),
  'utf8'
);

/** A `const name = (...) => { ... }` handler, up to the next top-level const. */
function functionBlock(name) {
  const marker = `const ${name} =`;
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `missing ${name}`);
  const next = source.indexOf('\n  const ', start + marker.length);
  return source.slice(start, next === -1 ? source.length : next);
}

test('each waiting row has a compact draggable, keyboard-focusable grip', () => {
  const gripIndex = source.indexOf('cortex-queue-grip mt-0.5');
  assert.notEqual(gripIndex, -1, 'queue grip is missing');

  const grip = source.slice(gripIndex, gripIndex + 1800);
  assert.match(grip, /draggable=\{canReorder\}/);
  assert.match(grip, /aria-label=/);
  assert.match(grip, /aria-describedby=/);
  assert.match(grip, /aria-disabled=/);
  assert.match(grip, /onDragStart=/);
  assert.match(grip, /onDragEnd=/);
  assert.match(grip, /onKeyDown=/);
  assert.match(grip, /方向键/, 'grip label must explain keyboard reordering');
});

test('drag state renders a distinct insertion marker and row feedback', () => {
  assert.match(source, /cortex-queue-insertion-marker/);
  assert.match(source, /gapIndex === index/);
  assert.match(source, /gapIndex === activeQueue\.length/);
  assert.match(source, /queueDrag\?\.itemId === item\.id/);
  assert.match(source, /opacity-60/);
  assert.match(source, /aria-hidden="true"/);
});

test('reorder announcements use a polite live status region', () => {
  assert.match(source, /cortex-queue-reorder-status/);
  assert.match(source, /role="status"/);
  assert.match(source, /aria-live="polite"/);
  assert.match(source, /queueAnnouncement/);
});

test('queue row text is a selectable, non-interactive surface', () => {
  const textSurface = source.match(
    /<div\s+className="[^"]*cortex-queue-text[^"]*"[\s\S]{0,400}?<\/div>/
  );
  assert.ok(textSurface, 'queue text must render in a plain div');
  assert.doesNotMatch(textSurface[0], /<button/);
  assert.doesNotMatch(textSurface[0], /onClick|onKeyDown|jumpQueue/);
  assert.match(textSurface[0], /select-text/);
});

test('only the explicit 插队 button can invoke steering', () => {
  const jumpClicks = [
    ...source.matchAll(/onClick=\{\(\) => jumpQueue\(item\.id\)\}/g),
  ];
  assert.equal(jumpClicks.length, 1, 'row text must not be a second steer surface');

  const around = source.slice(
    Math.max(0, jumpClicks[0].index - 400),
    jumpClicks[0].index + 400
  );
  assert.match(around, /title="插队"/);
  assert.match(around, /aria-label=/);
  assert.doesNotMatch(source, /title="点击插队"/);
});

test('drag and keyboard reorder handlers never send, steer, or touch drafts', () => {
  for (const name of [
    'startQueueDrag',
    'handleQueueRowDragOver',
    'handleQueueDrop',
    'handleQueueGripKeyDown',
    'endQueueDrag',
  ]) {
    const body = functionBlock(name);
    assert.doesNotMatch(
      body,
      /sendQueued|jumpQueue|cortexEngine|steerPrompt|sendPrompt|launchRun|clearDraftAttachments|setInputVal|setMentions/,
      `${name} must only reorder`
    );
  }
});

test('drag drops are validated against the live queue and captured scope', () => {
  assert.match(source, /queueDragRef\.current = \{/);
  assert.match(source, /canApplyQueueDrop\(/);
  assert.match(source, /profileEpochRef\.current/);
  assert.match(source, /scope-changed|item-missing|steering/);
});

test('auto-drain uses queue order and continues past local-only or invalid rows', () => {
  assert.match(source, /drainQueue\(/);
  assert.match(source, /isLocalOnlyQueueText/);
  assert.match(source, /return 'consumed'/);
  assert.match(source, /return 'invalid'/);
  assert.match(source, /return 'dispatched'/);
  assert.match(source, /排队消息为空|已跳过/);
});

test('rapid repeated steering is guarded and keeps unknown-delivery rows', () => {
  // jumpQueue bails on an already-steering row and on another in-flight steer.
  assert.match(source, /if \(!item \|\| item\.steering/);
  assert.match(source, /entry\.steering === 'sending'/);
  // The steer state is written through queueRef synchronously, so a second
  // click in the same tick observes it even before React re-renders.
  assert.match(source, /steering: 'sending'/);
  assert.match(source, /steering: 'unconfirmed'/);
});

test('the explicit stop button keeps its skip-autosend semantics', () => {
  assert.match(source, /skipAutoSendRef\.current = true;\s*stopStreaming\(\);/);
  assert.match(source, /title="停止"/);
});
