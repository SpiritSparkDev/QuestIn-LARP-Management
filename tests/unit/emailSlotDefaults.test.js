import { test } from 'node:test';
import assert from 'node:assert/strict';
import Handlebars from 'handlebars';
import { EMAIL_SLOTS, missingRequiredFields, exampleExtraFields } from '../../backend/emailTemplates/slots.js';
import { renderEmailTemplate } from '../../backend/emailTemplates/render.js';

// Every top-level identifier a template uses ({{x}}, {{#if x}}, {{else if x}}).
function usedFields(source) {
  const names = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'PathExpression' && !node.data && node.parts.length > 0) names.add(node.parts[0]);
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(walk);
      else if (value && typeof value === 'object' && value !== node.loc) walk(value);
    }
  };
  walk(Handlebars.parse(source));
  names.delete('if');
  names.delete('unless');
  return names;
}

test('every email slot has a built-in default text', () => {
  for (const slot of EMAIL_SLOTS) {
    assert.ok(slot.defaultText?.subject, `${slot.key}: subject`);
    assert.ok(slot.defaultText?.body, `${slot.key}: body`);
  }
});

test('default texts contain every required placeholder (e.g. the opt-out link)', () => {
  for (const slot of EMAIL_SLOTS) {
    assert.deepEqual(missingRequiredFields(slot.key, slot.defaultText.body), [], slot.key);
  }
  const deadline = EMAIL_SLOTS.find((s) => s.key === 'guest_deadline');
  assert.match(deadline.defaultText.body, /\{\{optoutLink\}\}/);
});

test('default texts only use placeholders the editor offers for that slot', () => {
  for (const slot of EMAIL_SLOTS) {
    const offered = new Set(slot.extraFields.map((f) => f.key));
    for (const part of [slot.defaultText.subject, slot.defaultText.body]) {
      for (const name of usedFields(part)) assert.ok(offered.has(name), `${slot.key} uses {{${name}}} without offering it`);
    }
  }
});

test('default texts render with the example values', () => {
  for (const slot of EMAIL_SLOTS) {
    const rendered = renderEmailTemplate({ ...slot.defaultText, isHtml: false }, { account: {}, character: {}, ...exampleExtraFields(slot.key, 'https://example.org') });
    assert.doesNotMatch(rendered.subject + rendered.body, /\{\{/, slot.key);
  }
});
