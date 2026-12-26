'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { toc_data } = require('../index.11tydata');

const headings = '<h1 id="root">Root</h1><h2 id="section">Section <em>one</em></h2>' +
  '<h3 id="detail">Detail</h3><h4 id="item">Item</h4>';

test('preserves titles and HTML for nested headings', () => {
  const [root] = toc_data(headings, 4);
  const [section] = root.children;
  const [detail] = section.children;
  const [item] = detail.children;

  assert.equal(root.title, 'Root');
  assert.deepEqual(
    [section, detail, item].map(({ id, title, content }) => ({ id, title, content })),
    [
      { id: 'section', title: 'Section one', content: 'Section <em>one</em>' },
      { id: 'detail', title: 'Detail', content: 'Detail' },
      { id: 'item', title: 'Item', content: 'Item' }
    ]
  );
});

test('keeps sibling titles separate and respects the heading level', () => {
  const [root] = toc_data(headings + '<h2 id="other">Other</h2>', 2);
  assert.deepEqual(root.children.map(({ title }) => title), ['Section one', 'Other']);
  assert.deepEqual(root.children.map(({ children }) => children), [[], []]);
});
