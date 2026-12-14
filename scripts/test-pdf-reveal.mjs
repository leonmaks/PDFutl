import assert from 'node:assert/strict';
import { test } from 'node:test';
import { overlap, placeFragment, placeWindow } from '../workbench/pdfRevealLayout.ts';

const view = { x: 100, y: 80, width: 900, height: 650 };
const range = { x: -250, y: -300, width: 600, height: 1200 };
const match = { x: 400, y: 330, width: 100, height: 25 };
const panel = { x: 380, y: 300, width: 340, height: 240 };

test('visible text stays put and a clipped axis moves only as far as necessary', () => {
  assert.deepEqual(placeFragment(match, view, range, [], []), match);
  assert.deepEqual(placeFragment({ ...match, x: -15 }, view, range, [], []), { ...match, x: view.x + 2 });
  assert.deepEqual(placeFragment({ ...match, y: 1100 }, view, range, [], []), { ...match, y: 703 });
});

test('a vertical scroll clears both floating panels without moving either', () => {
  const second = { ...panel, y: 100, height: 200 };
  const target = placeFragment(match, view, range, [panel], [second]);
  assert.deepEqual(target, { ...match, y: 542 });
  assert.equal(overlap(target, panel) + overlap(target, second), 0);
});

test('at the top of a page, horizontal pan is the next choice', () => {
  const top = { ...panel, y: 80, height: 420 };
  const target = placeFragment(match, view, { ...range, y: 0 }, [], [top]);
  assert.deepEqual(target, { ...match, x: 278 });
});

test('at a scroll limit only movable windows can be displaced', () => {
  const limit = { x: 0, y: 0, width: 0, height: 0 };
  assert.deepEqual(placeFragment(match, view, limit, [panel], []), match);
  assert.deepEqual(placeFragment(match, view, limit, [], [panel]), match);
  assert.deepEqual(placeWindow(panel, [view], match, []), { ...panel, y: 359 });
});

test('the comment dialog fits beside the list and selected text on a left-hand display', () => {
  const left = { ...view, x: -1000 };
  const dialog = { x: -730, y: 280, width: 350, height: 220 };
  const list = { x: -620, y: 250, width: 400, height: 300 };
  const text = { ...match, x: -790, y: 150 };
  const placed = placeWindow(dialog, [left, view], text, [list]);
  assert.equal(overlap(placed, left), placed.width * placed.height);
  assert.equal(overlap(placed, text) + overlap(placed, list), 0);
  assert.deepEqual(placeWindow(placed, [left, view], text, [list]), placed);
});

test('a different display is available if the dialog cannot fit on the first', () => {
  const second = { ...view, x: -1000 };
  assert.equal(placeWindow(panel, [view, second], match, [view]).x, -440);
});
