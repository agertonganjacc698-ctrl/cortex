import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { test } from 'node:test';

import {
  applyModeDraftInput,
  clearModeDraft,
  composeModeDraft,
  MODE_PLACEHOLDERS,
  parseModeDraft,
  selectModeDraft,
} from '../src/lib/modeDraft.ts';

const here = new URL('.', import.meta.url);
const source = await fs.readFile(new URL('../src/components/chat/FloatingInput.tsx', here), 'utf8');
const chipSource = await fs.readFile(new URL('../src/components/chat/PendingModeChip.tsx', here), 'utf8');

// Slice a top-level `const name = ...` block from FloatingInput. The next
// top-level declaration starts at two-space indentation, while locals are
// four-space indented.
function sliceFunction(name) {
  const start = source.indexOf(`const ${name}`);
  assert.notEqual(start, -1, `${name} exists`);
  const next = source.indexOf('\n  const ', start + 1);
  assert.notEqual(next, -1, `${name} has a following declaration`);
  return source.slice(start, next);
}

test('parses canonical drafts and keeps remote/no-space commands reachable', () => {
  assert.deepEqual(parseModeDraft('/目标 ship it'), { mode: 'goal', body: 'ship it' });
  assert.deepEqual(parseModeDraft('/计划 排查回归'), { mode: 'plan', body: '排查回归' });
  assert.deepEqual(parseModeDraft('/goal ship it'), { mode: 'goal', body: 'ship it' });
  assert.deepEqual(parseModeDraft('/PLAN audit'), { mode: 'plan', body: 'audit' });
  // Typed chips wait for the separator; legacy no-space Chinese and remote
  // names are left to the existing submit parser.
  assert.deepEqual(parseModeDraft('/目标任务'), { mode: null, body: '/目标任务' });
  assert.deepEqual(parseModeDraft('/目标'), { mode: null, body: '/目标' });
  assert.deepEqual(parseModeDraft('/goals'), { mode: null, body: '/goals' });
  assert.deepEqual(parseModeDraft('/planning x'), { mode: null, body: '/planning x' });
  assert.deepEqual(parseModeDraft('/goal'), { mode: null, body: '/goal' });
  assert.deepEqual(parseModeDraft('普通草稿'), { mode: null, body: '普通草稿' });
});

test('canonical prefix + body round-trips even when the body starts with whitespace', () => {
  for (const body of ['', 'body', ' body', '\nbody', '/计划 looks like a command']) {
    for (const mode of ['goal', 'plan']) {
      assert.deepEqual(parseModeDraft(composeModeDraft(mode, body)), { mode, body });
    }
  }
});

test('plus-menu selection stages a mode without dropping the draft body', () => {
  const staged = selectModeDraft('existing draft', 'goal', 8, 8, false);
  assert.equal(staged.raw, '/目标 existing draft');
  assert.equal(staged.mode, 'goal');
  assert.equal(staged.body, 'existing draft');
  assert.equal(staged.selectionStart, 8);
  assert.equal(staged.selectionEnd, 8);
});

test('palette selection replaces the slash query and focuses at body start', () => {
  const staged = selectModeDraft('/g', 'goal', 2, 2, true);
  assert.equal(staged.raw, '/目标 ');
  assert.equal(staged.mode, 'goal');
  assert.equal(staged.body, '');
  assert.equal(staged.selectionStart, 0);
  assert.equal(staged.selectionEnd, 0);
});

test('Goal <-> Plan selection swaps one prefix and never stacks', () => {
  const goal = selectModeDraft('ship release', 'goal', 0, 0, false);
  const plan = selectModeDraft(goal.raw, 'plan', 4, 7, false);
  assert.equal(plan.raw, '/计划 ship release');
  assert.equal(plan.mode, 'plan');
  assert.equal(plan.body, 'ship release');
  assert.equal((plan.raw.match(/\/(?:目标|计划)/g) || []).length, 1);
  assert.equal(plan.raw.includes('/目标'), false);
  assert.equal(plan.selectionStart, 4);
  assert.equal(plan.selectionEnd, 7);
});

test('typed committed prefixes become a chip and caret moves with the body', () => {
  const goalValue = '/目标 hello';
  const goal = applyModeDraftInput('', goalValue, goalValue.length, goalValue.length, false);
  assert.equal(goal.raw, '/目标 hello');
  assert.equal(goal.mode, 'goal');
  assert.equal(goal.body, 'hello');
  assert.equal(goal.converted, true);
  assert.equal(goal.selectionStart, 5);
  assert.equal(goal.selectionEnd, 5);

  const noSpace = applyModeDraftInput('', '/目标任务', 5, 5, false);
  assert.deepEqual(
    {
      raw: noSpace.raw,
      mode: noSpace.mode,
      body: noSpace.body,
      start: noSpace.selectionStart,
      converted: noSpace.converted,
    },
    { raw: '/目标任务', mode: null, body: '/目标任务', start: 5, converted: false }
  );

  const chinaValue = '/目标 任务';
  const chinese = applyModeDraftInput('', chinaValue, chinaValue.length, chinaValue.length, false);
  assert.deepEqual(
    {
      raw: chinese.raw,
      mode: chinese.mode,
      body: chinese.body,
      start: chinese.selectionStart,
      converted: chinese.converted,
    },
    { raw: '/目标 任务', mode: 'goal', body: '任务', start: 2, converted: true }
  );

  const englishValue = '/goal audit';
  const english = applyModeDraftInput('', englishValue, englishValue.length, englishValue.length, false);
  assert.deepEqual(
    {
      raw: english.raw,
      mode: english.mode,
      body: english.body,
      start: english.selectionStart,
      converted: english.converted,
    },
    { raw: '/目标 audit', mode: 'goal', body: 'audit', start: 5, converted: true }
  );

  const remote = applyModeDraftInput('', '/goals', 6, 6, false);
  assert.deepEqual(
    { raw: remote.raw, mode: remote.mode, converted: remote.converted },
    { raw: '/goals', mode: null, converted: false }
  );
});

test('pending-mode body edits keep the prefix and never re-parse slash bodies', () => {
  const edited = applyModeDraftInput('/目标 hello', 'hello there', 4, 4, false);
  assert.equal(edited.raw, '/目标 hello there');
  assert.equal(edited.mode, 'goal');
  assert.equal(edited.body, 'hello there');
  assert.equal(edited.converted, false);
  assert.equal(edited.selectionStart, 4);

  const slashBody = applyModeDraftInput('/目标 ', '/计划 not a new mode', 7, 7, false);
  assert.equal(slashBody.mode, 'goal');
  assert.equal(slashBody.body, '/计划 not a new mode');
  assert.equal(slashBody.raw, '/目标 /计划 not a new mode');
});

test('IME composition is not turned into a chip until committed text arrives', () => {
  const composing = applyModeDraftInput('', '/目标', 3, 3, true);
  assert.equal(composing.mode, null);
  assert.equal(composing.raw, '/目标');
  assert.equal(composing.converted, false);
  // The separator after the composed command commits it.
  const committed = applyModeDraftInput(composing.raw, '/目标 ', 4, 4, false);
  assert.equal(committed.mode, 'goal');
  assert.equal(committed.body, '');
  assert.equal(committed.converted, true);
});

test('a delayed input event carrying the raw draft never duplicates the body', () => {
  const stale = applyModeDraftInput('/目标 ', '/目标 ', 4, 4, false);
  assert.equal(stale.raw, '/目标 ');
  assert.equal(stale.mode, 'goal');
  assert.equal(stale.body, '');
});

test('clearing the chip removes only the pending mode and preserves the body', () => {
  const cleared = clearModeDraft('/目标 draft body', 6, 10);
  assert.equal(cleared.raw, 'draft body');
  assert.equal(cleared.mode, null);
  assert.equal(cleared.body, 'draft body');
  assert.equal(cleared.selectionStart, 6);
  assert.equal(cleared.selectionEnd, 10);

  // Body offsets clamp to the remaining text after the prefix disappears.
  const clamped = clearModeDraft('/计划 short', 99, 120);
  assert.equal(clamped.raw, 'short');
  assert.equal(clamped.selectionStart, 5);
  assert.equal(clamped.selectionEnd, 5);

  // A plain draft is never touched.
  assert.equal(clearModeDraft('plain', 2, 2).raw, 'plain');
});

test('mode placeholders are distinct and mode-specific', () => {
  assert.notEqual(MODE_PLACEHOLDERS.goal, MODE_PLACEHOLDERS.plan);
  assert.match(MODE_PLACEHOLDERS.goal, /验收/);
  assert.match(MODE_PLACEHOLDERS.plan, /规划/);
});

test('selection and chip clearing issue no run, plan/goal or attachment work', () => {
  for (const name of ['selectPendingMode', 'clearPendingMode']) {
    const body = sliceFunction(name);
    assert.doesNotMatch(
      body,
      /launchRun|startRun|sendPrompt|setSessionPlanning|setSessionGoal|togglePlanMode|fetch\(|cortexEngine|clearDraftAttachments|setMentions|draftAttachments/
    );
    assert.match(body, /setInputVal\(/);
  }
});

test('chip is one native clear button with a noninteractive tooltip', () => {
  // A single native button, not a nested group+button pair.
  assert.equal((chipSource.match(/<button/g) || []).length, 1);
  assert.match(chipSource, /type="button"/);
  assert.doesNotMatch(chipSource, /role="group"/);
  assert.match(chipSource, /aria-label=\{meta\.clearLabel\}/);
  // Exactly one interaction path: the explicit clear handler, no network work.
  assert.match(chipSource, /onClick=\{onClear\}/);
  assert.equal((chipSource.match(/onClick=/g) || []).length, 1);
  assert.doesNotMatch(chipSource, /fetch\(|cortexEngine|startRun|sendPrompt/);
  // Hover/focus swaps the icon for an X.
  assert.match(chipSource, /group-hover:opacity-0/);
  assert.match(chipSource, /group-focus-visible:opacity-0/);
  assert.match(chipSource, /group-hover:opacity-100/);
  assert.match(chipSource, /group-focus-visible:opacity-100/);
  assert.match(chipSource, />\s*close\s*</);
  // The visible tooltip is described by the button and stays noninteractive.
  assert.match(chipSource, /const tooltipId = useId\(\)/);
  assert.match(chipSource, /aria-describedby=\{tooltipId\}/);
  assert.match(chipSource, /role="tooltip"/);
  assert.match(chipSource, /\{meta\.tooltip\}/);
  assert.match(chipSource, /pointer-events-none/);
  assert.doesNotMatch(chipSource, /role="tooltip"[\s\S]{0,400}onClick=/);
});

test('field renders the derived body while the canonical draft keeps the mode', () => {
  assert.match(source, /const parsedModeDraft = parseModeDraft\(inputVal\)/);
  assert.match(source, /value=\{visibleInput\}/);
  assert.doesNotMatch(source, /value=\{inputVal\}/);
  assert.match(source, /onCompositionStart=\{\(\) => setIsComposingInput\(true\)\}/);
  assert.match(source, /onCompositionEnd=\{\(\) => setIsComposingInput\(false\)\}/);
  assert.match(source, /modeDraft\.mode\s*\?\s*MODE_PLACEHOLDERS\[modeDraft\.mode\]/);
  assert.match(source, /<PendingModeChip mode=\{modeDraft\.mode\} onClear=\{clearPendingMode\}/);
  // Queued and launched commands still carry the raw mode prefix.
  assert.match(source, /const submittedText = inputVal\.trim\(\)/);
  assert.match(source, /text: userText/);
  assert.match(source, /applyModeCommand\(item\.text\)/);
});

test('legacy no-space and remote submit parsing is left intact', () => {
  assert.match(source, /const MODE_COMMAND_RE =/);
  assert.match(source, /const GOAL_COMMAND_RE =/);
  assert.match(source, /const PLAN_COMMAND_RE =/);
  assert.match(source, /const mode = applyModeCommand\(userText\)/);
});
