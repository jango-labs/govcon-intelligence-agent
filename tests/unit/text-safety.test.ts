import { describe, it, expect } from 'vitest';
import { decodeEntities, stripTags, escapeRegExp } from '../../src/util/text.ts';
import { applyOps, type EditOp } from '../../src/briefing/service.ts';
import type { BriefingContent } from '../../src/briefing/types.ts';

describe('third-party text', () => {
  it('decodes entities once', () => { expect(decodeEntities('A &amp;lt; B &amp; C &#039;d&#039;')).toBe("A &lt; B & C 'd'"); });
  it('leaves no tag behind', () => { expect(stripTags('<<b>script>x', '')).toBe('x'); });
  it('escapes regular expression characters', () => { expect(new RegExp(`^${escapeRegExp('a.b(c)\\d')}$`).test('a.b(c)\\d')).toBe(true); });
});

describe('briefing edit operations', () => {
  const content = { meta: { title: 't' }, sections: [{ id: 's', items: [{ headline: 'h', what: 'w', priority: 1 }], bullets: [{ text: 'b' }] }] } as unknown as BriefingContent;
  it('refuses positions and fields that would reach a prototype', () => {
    for (const op of [{ op: 'headline', section: 's', index: '__proto__', value: 'x' }, { op: 'bullet', section: 's', index: '__proto__', value: 'x' }, { op: 'text', section: 's', index: 0, field: '__proto__', value: 'x' }, { op: 'commentary', section: 's', index: 9, value: 'x' }])
      expect(() => applyOps(content, [op as unknown as EditOp]), JSON.stringify(op)).toThrow();
    expect(([] as unknown as Record<string, unknown>).headline).toBeUndefined();
    expect(applyOps(content, [{ op: 'headline', section: 's', index: 0, value: 'new' }]).sections[0].items![0].headline).toBe('new');
  });
});
